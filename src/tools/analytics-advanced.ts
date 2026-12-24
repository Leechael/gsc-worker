import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ServerServices } from '../mcp/context.js';
import {
  FILTER_DIMENSIONS,
  FILTER_LIST_DIMENSIONS,
  FILTER_LIST_MAX_EXPRESSIONS,
  FILTER_OPERATORS,
  dataStateToWire,
  type DataStateParam,
} from '../lib/enums.js';
import { isValidISODate, lastNDays } from '../lib/dates.js';
import {
  AGGREGATION_TYPE_DESCRIPTION,
  SEARCH_SCOPE_DESCRIPTION,
  analyticsResultNotes,
  crossFieldError,
  dimensionFilterGroupsPayload,
  parseDimensionList,
  parseFilterLists,
  positionAnnotation,
  positionOmitted,
  resolveAggregationType,
  resolveSearchScope,
  resolveSearchType,
  scopeAnnotation,
  searchAnalyticsRequestFields,
  searchMetricFields,
  usesBrandedClassification,
  validateOrdinaryFilter,
  type DimensionFilter,
  type FilterList,
} from '../lib/search-analytics-constraints.js';
import { LISTED_SITE_URL_HINT } from '../lib/site-url.js';
import type { AggregationType, SearchScope } from '../lib/enums.js';
import { errorText, errorResult, jsonError, jsonResult } from './helpers.js';
import { toolAnnotations } from '../mcp/tool-annotations.js';
import { GSC_TOOLS } from './tool-tiers.js';

/**
 * Advanced analytics tools, ported from the Python版 gsc_server.py
 * (get_performance_overview / get_advanced_search_analytics /
 * compare_search_periods / get_search_by_page_query) with the agreed
 * enhancements (plan §9): `type` wire field, hour/hourly_all support,
 * firstIncompleteDate/Hour metadata passthrough, multi-filter groups,
 * and automatic pagination.
 */

const API_PAGE_MAX = 25000; // hard cap per Search Analytics query request
const FILTER_EXPRESSION_MAX = 4096;
const HOUR_MAX_DAYS = 10; // hour dimension requires a date range of at most 10 days
const PAGINATION_NOTE = 'The API returns top rows only; totals are not guaranteed.';
const INCOMPLETE_NOTE = 'first_incomplete_date and first_incomplete_hour are in Pacific Time.';
const SORT_METRICS = ['clicks', 'impressions', 'ctr', 'position'] as const;
type SortMetric = (typeof SORT_METRICS)[number];

/**
 * `.default()` rejects JSON null. Null and omission both resolve to `fallback`.
 */
function nullMeansDefault<T>(schema: z.ZodType<T>, fallback: T) {
  return z.union([schema, z.null()]).optional().transform((value): T => (value == null ? fallback : value));
}

interface SearchAnalyticsRow {
  keys?: string[];
  clicks?: number;
  impressions?: number;
  ctr?: number;
  position?: number;
}

interface SearchAnalyticsMetadata {
  firstIncompleteDate?: string;
  firstIncompleteHour?: string;
}

interface SearchAnalyticsResponse {
  rows?: SearchAnalyticsRow[];
  metadata?: SearchAnalyticsMetadata;
  responseAggregationType?: string;
}

type ActiveFilter = DimensionFilter;

/** Shared row mapping: keys → dimension fields + rounded metrics (matches analytics.ts). */
function mapRows(
  rows: SearchAnalyticsRow[],
  dimensionList: readonly string[],
  positionReturned: boolean,
): Record<string, unknown>[] {
  return rows.map((row) => {
    const entry: Record<string, unknown> = {};
    dimensionList.forEach((dim, i) => {
      entry[dim] = row.keys?.[i] ?? null;
    });
    Object.assign(entry, searchMetricFields(row, { positionReturned }));
    return entry;
  });
}

/** Period comparison position fields. Omitted requests do not invent a position of 0. */
function comparisonPosition(
  p1: SearchAnalyticsRow,
  p2: SearchAnalyticsRow,
  positionReturned: boolean,
): Record<string, number> {
  if (positionReturned) {
    return {
      p1_position: Number((p1.position ?? 0).toFixed(1)),
      p2_position: Number((p2.position ?? 0).toFixed(1)),
      position_diff: Number(((p2.position ?? 0) - (p1.position ?? 0)).toFixed(1)),
    };
  }
  const out: Record<string, number> = {};
  const p1Has = typeof p1.position === 'number' && Number.isFinite(p1.position);
  const p2Has = typeof p2.position === 'number' && Number.isFinite(p2.position);
  if (p1Has) out.p1_position = Number(p1.position!.toFixed(1));
  if (p2Has) out.p2_position = Number(p2.position!.toFixed(1));
  if (p1Has && p2Has) out.position_diff = Number((p2.position! - p1.position!).toFixed(1));
  return out;
}

function queryBody(
  body: Record<string, unknown>,
  scope: SearchScope | undefined,
  aggregationType?: AggregationType,
): Record<string, unknown> {
  return searchAnalyticsRequestFields(body, { scope, aggregationType });
}

/** Inclusive day count between two YYYY-MM-DD dates (UTC math, DST-safe). */
function inclusiveDays(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
}

/** Passthrough of firstIncompleteDate/Hour metadata, only when present. */
function buildMetadata(metadata: SearchAnalyticsMetadata | undefined): Record<string, unknown> | null {
  if (!metadata) return null;
  const out: Record<string, unknown> = {};
  if (metadata.firstIncompleteDate !== undefined) out.first_incomplete_date = metadata.firstIncompleteDate;
  if (metadata.firstIncompleteHour !== undefined) out.first_incomplete_hour = metadata.firstIncompleteHour;
  if (Object.keys(out).length === 0) return null;
  out.note = INCOMPLETE_NOTE;
  return out;
}

/** Copy completeness fields from an API response; omit keys the API did not send. */
function applyAnalyticsExtras(
  result: Record<string, unknown>,
  resp: SearchAnalyticsResponse | undefined,
  keys: { metadata?: string; aggregation?: string } = {},
): void {
  if (!resp) return;
  const metadata = buildMetadata(resp.metadata);
  if (metadata) result[keys.metadata ?? 'metadata'] = metadata;
  const aggregation = resp.responseAggregationType;
  if (typeof aggregation === 'string' && aggregation !== '') {
    result[keys.aggregation ?? 'response_aggregation_type'] = aggregation;
  }
}

/** Parse + validate a filters JSON array; `filters` takes priority over the single-filter triple. */
function validateFilterList(list: unknown): { ok: true; filters: ActiveFilter[] } | { ok: false; error: string } {
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, error: 'Invalid filters value. Expected a non-empty JSON array of filter objects.' };
  }
  const out: ActiveFilter[] = [];
  for (const f of list) {
    if (typeof f !== 'object' || f === null || !('dimension' in f) || !('operator' in f) || !('expression' in f)) {
      return {
        ok: false,
        error: `Each filter object must have 'dimension', 'operator', and 'expression' keys. Invalid filter: ${JSON.stringify(f)}`,
      };
    }
    const { dimension, operator, expression } = f as Record<string, unknown>;
    const validated = validateOrdinaryFilter(dimension, operator, expression);
    if (!validated.ok) return { ok: false, error: validated.error };
    if (validated.filter.expression.length > FILTER_EXPRESSION_MAX) {
      return { ok: false, error: `Filter expression exceeds the maximum length of ${FILTER_EXPRESSION_MAX} characters.` };
    }
    out.push(validated.filter);
  }
  return { ok: true, filters: out };
}

/** Client-side sort within the returned page (the API only sorts by clicks descending). */
function sortRows(rows: Record<string, unknown>[], sortBy: SortMetric, sortDirection: string): void {
  const reverse = sortDirection.toLowerCase() !== 'ascending';
  rows.sort((a, b) => {
    const av = typeof a[sortBy] === 'number' ? (a[sortBy] as number) : 0;
    const bv = typeof b[sortBy] === 'number' ? (b[sortBy] as number) : 0;
    return reverse ? bv - av : av - bv;
  });
}

/**
 * The API has no orderBy and always ranks by clicks descending. A different
 * sort only reorders the rows already returned, so say so.
 */
function sortLimitationNote(sortBy: SortMetric, sortDirection: string): string | null {
  if (sortBy === 'clicks' && sortDirection.toLowerCase() !== 'ascending') return null;
  return (
    'Sorted client-side within the rows Google returned. The Search Analytics API has no orderBy ' +
    'field and always ranks by clicks descending, so this is not a global sort — rows outside this window are omitted.'
  );
}

async function querySearchAnalytics(
  svc: ServerServices,
  siteUrl: string,
  body: Record<string, unknown>,
): Promise<SearchAnalyticsResponse> {
  return svc.gsc.request<SearchAnalyticsResponse>(
    `/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    { method: 'POST', body },
  );
}

export function registerAdvancedAnalyticsTools(server: McpServer, svc: ServerServices): void {
  server.registerTool(
    'get_performance_overview',
    {
      annotations: toolAnnotations(GSC_TOOLS, 'get_performance_overview'),
      title: 'Performance overview',
      description:
        'Get a performance overview for a specific property: total clicks, impressions, CTR, and position when the API returns it, ' +
        'plus a daily trend. Dates are computed in Pacific Time. Optional scope is overall (default when omitted) or generativeAi. ' +
        'generativeAi returns aggregate generative AI clicks, impressions, and CTR for search_type web, webMultimodal, or discover (data from 2026-05-18). ' +
        'Average position is omitted for generativeAi, discover, and googleNews. Optional aggregation_type is auto, byProperty, byPage, or byNewsShowcasePanel. ' +
        'AI Overviews and AI Mode are not separate API fields. ' +
        'search_type webMultimodal is Lens / Circle to Search / image uploads, not AI Overview or AI Mode.',
      inputSchema: z.object({
        site_url: z.string().describe(LISTED_SITE_URL_HINT),
        days: z.number().int().min(1).max(5000).default(28)
          .describe('Number of days to look back (default 28, covering exactly 28 days inclusive).'),
        search_type: z.string().default('web').describe(
          'Search type: web, image, video, news, discover, googleNews, or webMultimodal (case-insensitive, default web). ' +
          'scope generativeAi is supported for web, webMultimodal, and discover only.',
        ),
        scope: z.string().nullish().describe(SEARCH_SCOPE_DESCRIPTION),
        aggregation_type: z.string().nullish().describe(AGGREGATION_TYPE_DESCRIPTION),
      }),
    },
    async ({ site_url, days, search_type = 'web', scope, aggregation_type }) => {
      try {
        const parsedType = resolveSearchType(search_type);
        if (!parsedType.ok) return jsonError({ error: parsedType.error });
        const parsedScope = resolveSearchScope(scope, parsedType.type);
        if (!parsedScope.ok) return jsonError({ error: parsedScope.error });
        const parsedAggregation = resolveAggregationType(aggregation_type);
        if (!parsedAggregation.ok) return jsonError({ error: parsedAggregation.error });
        const combo = crossFieldError({
          searchType: parsedType.type,
          scope: parsedScope.scope,
          aggregationType: parsedAggregation.aggregationType,
          dimensions: ['date'],
          filters: [],
        });
        if (combo) return jsonError({ error: combo });
        const { start, end } = lastNDays(days);
        const dataState = dataStateToWire(svc.config.dataState);
        const positionReturned = !positionOmitted(parsedType.type, parsedScope.scope);
        const shared = {
          startDate: start,
          endDate: end,
          type: parsedType.type,
          dataState,
        };

        const totalResp = await querySearchAnalytics(svc, site_url, queryBody({
          ...shared,
          dimensions: [],
          rowLimit: 1,
        }, parsedScope.scope, parsedAggregation.aggregationType));

        const trendResp = await querySearchAnalytics(svc, site_url, queryBody({
          ...shared,
          dimensions: ['date'],
          rowLimit: days,
        }, parsedScope.scope, parsedAggregation.aggregationType));

        const totalsRow = totalResp.rows?.[0];
        const trendRows = [...(trendResp.rows ?? [])].sort((a, b) => (a.keys?.[0] ?? '').localeCompare(b.keys?.[0] ?? ''));
        const dailyTrend = trendRows.map((row) => ({
          date: row.keys?.[0] ?? null,
          ...searchMetricFields(row, { positionReturned }),
        }));

        const result: Record<string, unknown> = {
          site_url,
          date_range: { start, end, days },
          search_type: parsedType.type,
          ...scopeAnnotation(parsedScope.scope),
          ...positionAnnotation(parsedType.type, parsedScope.scope),
          totals: totalsRow ? searchMetricFields(totalsRow, { positionReturned }) : null,
          daily_trend: dailyTrend,
        };
        if (!totalsRow) {
          result.note = analyticsResultNotes({
            base: `No performance data available for ${site_url} in the last ${days} days.`,
            scope: parsedScope.scope,
          });
        }
        // Completeness markers come from the date-grouped trend query.
        applyAnalyticsExtras(result, trendResp);
        return jsonResult(result);
      } catch (e) {
        return errorResult(errorText('retrieving performance overview', e, site_url));
      }
    },
  );

  server.registerTool(
    'get_advanced_search_analytics',
    {
      annotations: toolAnnotations(GSC_TOOLS, 'get_advanced_search_analytics'),
      title: 'Advanced search analytics',
      description:
        'Get advanced search analytics data with sorting, filtering, hourly dataState, and automatic pagination. ' +
        `Each API request returns at most ${API_PAGE_MAX} rows (row_limit, default 1000). ` +
        `Use max_rows to collect more across pages (default: same as row_limit; max 100000). ` +
        'pagination.has_more is true when the last fetched page was full, meaning more rows may exist — it is not a guarantee. ' +
        'When grouping by the "hour" dimension, pass data_state="hourly_all" and keep the date range within 10 days. ' +
        `Filter operators include includingRegex and excludingRegex (RE2); each filter expression is at most ${FILTER_EXPRESSION_MAX} characters. ` +
        'search_type webMultimodal is Google Lens, Circle to Search on Android, and image uploads — not AI Overview or AI Mode — and cannot group or filter by query. ' +
        'Optional scope=generativeAi returns aggregate generative AI clicks, impressions, and CTR when search_type is web, webMultimodal, or discover (data from 2026-05-18). ' +
        'Average position is omitted for generativeAi, discover, and googleNews, so sort_by position is rejected in those cases. ' +
        'scope=generativeAi cannot group or filter by query; dimensions defaults to query, so pass page, date, country, or device. ' +
        'Optional aggregation_type is auto, byProperty, byPage, or byNewsShowcasePanel; byProperty cannot group or filter by page. ' +
        'AI Overviews and AI Mode are not separate fields. ' +
        'brandedClassification groups or filters BRANDED vs NON_BRANDED (equals only); it cannot be combined with a query filter, data starts 2026-02-21, and empty rows do not mean zero traffic. ' +
        `filter_lists matches country or device against up to ${FILTER_LIST_MAX_EXPRESSIONS} exact values (implicit OR); that dimension cannot also appear in filters.`,
      inputSchema: z.object({
        site_url: z.string().describe(LISTED_SITE_URL_HINT),
        // Explicit JSON null is omitted, including on defaulted fields.
        start_date: z.string().nullish()
          .describe('Start date in YYYY-MM-DD format (defaults to 28 days ago, Pacific Time).'),
        end_date: z.string().nullish()
          .describe('End date in YYYY-MM-DD format (defaults to today, Pacific Time).'),
        dimensions: nullMeansDefault(z.string(), 'query')
          .describe(
            'Dimensions to group by, comma-separated: date, query, page, country, device, searchAppearance, hour, brandedClassification. ' +
              'hour requires data_state="hourly_all" and a date range of at most 10 days. ' +
              'webMultimodal cannot group by query. brandedClassification cannot be combined with a query filter. ' +
              'scope generativeAi cannot group by query. dimensions defaults to query, so with generativeAi pass page, date, country, or device.',
          ),
        search_type: nullMeansDefault(z.string(), 'web').describe(
          'Type of search results: web, image, video, news, discover, googleNews, or webMultimodal (case-insensitive, default web). ' +
            'webMultimodal is Lens, Circle to Search, and image uploads; it cannot group or filter by query. ' +
            'scope generativeAi is supported for web, webMultimodal, and discover only.',
        ),
        scope: z.string().nullish().describe(SEARCH_SCOPE_DESCRIPTION),
        aggregation_type: z.string().nullish().describe(AGGREGATION_TYPE_DESCRIPTION),
        row_limit: nullMeansDefault(z.number().int().min(1).max(API_PAGE_MAX), 1000).describe(
          `Rows per API page (default 1000, max ${API_PAGE_MAX} per request).`,
        ),
        max_rows: z.number().int().min(1).max(100000).nullish().describe(
          'Total row budget across all automatically-fetched pages (default: same as row_limit, i.e. ' +
          'single-page behavior). Set higher than row_limit to page through more data; each API page ' +
          `still carries at most ${API_PAGE_MAX} rows.`,
        ),
        start_row: nullMeansDefault(z.number().int().min(0), 0).describe('Starting row for pagination (default 0).'),
        sort_by: nullMeansDefault(z.enum(SORT_METRICS), 'clicks').describe(
          'Metric to sort by (clicks, impressions, ctr, position). Applied client-side to the returned rows, ' +
          'since Google only sorts by clicks.',
        ),
        sort_direction: nullMeansDefault(z.enum(['ascending', 'descending']), 'descending').describe(
          'Sort direction. For position, ascending puts the best (lowest) average position first.',
        ),
        filter_dimension: z.string().nullish()
          .describe(
            `Single filter dimension (${FILTER_DIMENSIONS.join(', ')}). Use "filters" instead for multiple filters.`,
          ),
        filter_operator: nullMeansDefault(z.string(), 'contains').describe(
          `Filter operator: ${FILTER_OPERATORS.join(', ')} (default contains). ` +
            `Regex operators use RE2. Each expression is at most ${FILTER_EXPRESSION_MAX} characters.`,
        ),
        filter_expression: z.string().nullish().describe(
          `Single filter expression value (max ${FILTER_EXPRESSION_MAX} characters).`,
        ),
        filters: z.string().nullish().describe(
          'JSON array of filter objects with dimension/operator/expression keys, ANDed together. ' +
          `Operators: ${FILTER_OPERATORS.join(', ')}. Regex operators use RE2. ` +
          `Each expression is at most ${FILTER_EXPRESSION_MAX} characters. ` +
          'brandedClassification supports equals only (BRANDED or NON_BRANDED) and cannot share a request with a query filter. ' +
          'Overrides filter_dimension/filter_operator/filter_expression when provided.',
        ),
        filter_lists: z.string().nullish().describe(
          'JSON array of multi-value filters: [{dimension, expressions}]. ' +
          `Dimensions: ${FILTER_LIST_DIMENSIONS.join(', ')}. Each expressions array is an implicit OR of exact equals, ` +
          `at most ${FILTER_LIST_MAX_EXPRESSIONS} strings, and is sent as dimensionFilterGroups.filterLists. ` +
          'A dimension cannot appear in both filters and filter_lists in the same request. Empty or omitted means no lists.',
        ),
        data_state: z.string().nullish().describe(
          'Data freshness: "all" (default, matches GSC dashboard), "final" (confirmed data only, 2-3 day lag), ' +
          'or "hourly_all" (required when grouping by the hour dimension).',
        ),
      }),
    },
    async ({
      site_url,
      start_date,
      end_date,
      dimensions,
      search_type = 'web',
      scope,
      aggregation_type,
      row_limit,
      max_rows,
      start_row,
      sort_by,
      sort_direction,
      filter_dimension,
      filter_operator,
      filter_expression,
      filters,
      filter_lists,
      data_state,
    }) => {
      try {
        // Date range: explicit params, else the last 28 days in PT (exactly 28 days).
        const fallback = lastNDays(28);
        const start = start_date ?? fallback.start;
        const end = end_date ?? fallback.end;
        if (!isValidISODate(start) || !isValidISODate(end)) {
          return jsonError({ error: `Invalid date range: start_date="${start}", end_date="${end}". Expected YYYY-MM-DD.` });
        }
        if (start > end) {
          return jsonError({ error: `Invalid date range: start_date (${start}) is after end_date (${end}).` });
        }

        // Dimensions
        const parsedDims = parseDimensionList(dimensions);
        if (!parsedDims.ok) return jsonError({ error: parsedDims.error });
        const dimensionList = parsedDims.dimensions;

        // search_type (compat param name) → wire field `type`. Match
        // case-insensitively but map back to the canonical wire value
        // (`googleNews` is camelCase — sending `googlenews` would be
        // rejected by the API; review P2-4).
        const parsedType = resolveSearchType(search_type);
        if (!parsedType.ok) return jsonError({ error: parsedType.error });
        const resolvedType = parsedType.type;
        const parsedScope = resolveSearchScope(scope, resolvedType);
        if (!parsedScope.ok) return jsonError({ error: parsedScope.error });
        const parsedAggregation = resolveAggregationType(aggregation_type);
        if (!parsedAggregation.ok) return jsonError({ error: parsedAggregation.error });
        const positionReturned = !positionOmitted(resolvedType, parsedScope.scope);
        if (!positionReturned && sort_by === 'position') {
          return jsonError({
            error: 'sort_by "position" is not available because average position is not returned ' +
              'when search_type is discover or googleNews, or when scope is generativeAi.',
          });
        }

        // data_state: per-call override (all/final/hourly_all) or fall back to the global setting.
        const resolvedDataState = (data_state ?? svc.config.dataState).toLowerCase().trim();
        if (!['all', 'final', 'hourly_all'].includes(resolvedDataState)) {
          return jsonError({
            error: `Invalid data_state value '${data_state}'. Accepted values are 'all' (matches GSC dashboard), ` +
              "'final' (confirmed data only, 2-3 day lag), or 'hourly_all' (required for the hour dimension).",
          });
        }

        // hour dimension ⇔ hourly_all dataState, both directions, plus the
        // ≤10-day window (review P2-5).
        if (dimensionList.includes('hour')) {
          if (resolvedDataState !== 'hourly_all') {
            return jsonError({
              error: 'When grouping by the "hour" dimension, data_state must be "hourly_all" ' +
                `(hourly data is only available before Google aggregates it). Got "${resolvedDataState}".`,
            });
          }
          if (inclusiveDays(start, end) > HOUR_MAX_DAYS) {
            return jsonError({
              error: `The "hour" dimension supports a date range of at most ${HOUR_MAX_DAYS} days. ` +
                `${start} to ${end} spans ${inclusiveDays(start, end)} days.`,
            });
          }
        } else if (resolvedDataState === 'hourly_all') {
          return jsonError({
            error: 'data_state "hourly_all" is only valid when grouping by the "hour" dimension.',
          });
        }

        // Filters: multi-filter JSON array takes priority over the single-filter triple.
        let activeFilters: ActiveFilter[] = [];
        // null means omitted; only a non-empty string is a filter.
        if (filters != null && filters.trim() !== '') {
          let parsed: unknown;
          try {
            parsed = JSON.parse(filters);
          } catch {
            return jsonError({ error: 'Invalid filters JSON. Please provide a valid JSON array of filter objects.' });
          }
          const validated = validateFilterList(parsed);
          if (!validated.ok) return jsonError({ error: validated.error });
          activeFilters = validated.filters;
        } else if (filter_dimension != null || filter_expression != null) {
          if (filter_dimension == null || filter_expression == null) {
            return jsonError({ error: 'filter_dimension and filter_expression must be provided together.' });
          }
          const validated = validateFilterList([{
            dimension: filter_dimension,
            operator: filter_operator,
            expression: filter_expression,
          }]);
          if (!validated.ok) return jsonError({ error: validated.error });
          activeFilters = validated.filters;
        }

        let activeFilterLists: FilterList[] = [];
        if (filter_lists != null && filter_lists.trim() !== '') {
          let parsedLists: unknown;
          try {
            parsedLists = JSON.parse(filter_lists);
          } catch {
            return jsonError({ error: 'Invalid filter_lists JSON. Please provide a valid JSON array of {dimension, expressions} objects.' });
          }
          const validatedLists = parseFilterLists(parsedLists);
          if (!validatedLists.ok) return jsonError({ error: validatedLists.error });
          activeFilterLists = validatedLists.lists;
        }

        const combo = crossFieldError({
          searchType: resolvedType,
          scope: parsedScope.scope,
          aggregationType: parsedAggregation.aggregationType,
          dimensions: dimensionList,
          filters: activeFilters,
          filterLists: activeFilterLists,
        });
        if (combo) return jsonError({ error: combo });

        const filterGroups = dimensionFilterGroupsPayload(activeFilters, activeFilterLists);

        const baseBody = queryBody({
          startDate: start,
          endDate: end,
          dimensions: dimensionList,
          type: resolvedType,
          dataState: dataStateToWire(resolvedDataState as DataStateParam),
          ...(filterGroups ? { dimensionFilterGroups: filterGroups } : {}),
        }, parsedScope.scope, parsedAggregation.aggregationType);

        // Automatic pagination (plan §7-5): row_limit caps each API page,
        // max_rows caps the total collected. The cursor advances by actual
        // rows returned; the loop stops when the budget is spent or a page
        // comes back short/empty (review P2-7).
        const budget = Math.min(max_rows ?? row_limit, 100000);
        const collected: SearchAnalyticsRow[] = [];
        let pagesFetched = 0;
        let lastPageFull = false;
        let cursor = start_row;
        let remaining = budget;
        let lastResp: SearchAnalyticsResponse | undefined;

        while (remaining > 0) {
          const pageSize = Math.min(row_limit, remaining, API_PAGE_MAX);
          const resp = await querySearchAnalytics(svc, site_url, { ...baseBody, startRow: cursor, rowLimit: pageSize });
          pagesFetched += 1;
          lastResp = resp;
          const rows = resp.rows ?? [];
          collected.push(...rows);
          remaining -= rows.length;
          if (rows.length < pageSize) {
            lastPageFull = false;
            break;
          }
          lastPageFull = true;
          if (remaining <= 0) break;
          cursor += rows.length;
        }

        const hasMore = lastPageFull;

        const annotations = {
          ...scopeAnnotation(parsedScope.scope),
          ...positionAnnotation(resolvedType, parsedScope.scope),
        };
        if (collected.length === 0) {
          const noData: Record<string, unknown> = {
            site_url,
            date_range: { start, end },
            search_type: resolvedType,
            dimensions: dimensionList,
            filters_applied: activeFilters,
            filter_lists_applied: activeFilterLists,
            row_count: 0,
            rows: [],
            ...annotations,
            note: analyticsResultNotes({
              base: `No search analytics data found for ${site_url} with the specified parameters.`,
              branded: usesBrandedClassification(dimensionList, activeFilters),
              scope: parsedScope.scope,
            }),
          };
          const sortNote = sortLimitationNote(sort_by, sort_direction);
          if (sortNote) noData.sort_note = sortNote;
          applyAnalyticsExtras(noData, lastResp);
          return jsonResult(noData);
        }

        const mapped = mapRows(collected, dimensionList, positionReturned);
        sortRows(mapped, sort_by, sort_direction);

        const result: Record<string, unknown> = {
          site_url,
          date_range: { start, end },
          search_type: resolvedType,
          dimensions: dimensionList,
          filters_applied: activeFilters,
          filter_lists_applied: activeFilterLists,
          ...annotations,
          pagination: {
            start_row: start_row,
            row_count: mapped.length,
            has_more: hasMore,
            next_start_row: hasMore ? start_row + mapped.length : null,
            pages_fetched: pagesFetched,
            ...(max_rows != null ? { max_rows } : {}),
          },
          rows: mapped,
          note: PAGINATION_NOTE,
        };
        const sortNote = sortLimitationNote(sort_by, sort_direction);
        if (sortNote) result.sort_note = sortNote;
        applyAnalyticsExtras(result, lastResp);
        return jsonResult(result);
      } catch (e) {
        return errorResult(errorText('retrieving advanced search analytics', e, site_url));
      }
    },
  );

  server.registerTool(
    'compare_search_periods',
    {
      annotations: toolAnnotations(GSC_TOOLS, 'compare_search_periods'),
      title: 'Compare search periods',
      description:
        'Compare search analytics data between two time periods. Period 1 is the analyzed period and ' +
        'Period 2 is the baseline; deltas are Period 1 relative to Period 2, percentages use Period 2 as ' +
        'the baseline (null when the baseline is zero). For a current-vs-previous comparison, pass the ' +
        'current period as Period 1 and the previous period as Period 2. ' +
        'search_type webMultimodal cannot group by query; brandedClassification cannot be combined with a query filter. ' +
        'Optional scope=generativeAi returns aggregate generative AI clicks, impressions, and CTR for web, webMultimodal, or discover. ' +
        'scope=generativeAi cannot group by query; dimensions defaults to query, so pass page, date, country, or device. ' +
        'Optional aggregation_type is auto, byProperty, byPage, or byNewsShowcasePanel. ' +
        'Average position is omitted for generativeAi, discover, and googleNews. AI Overviews and AI Mode are not separate fields.',
      inputSchema: z.object({
        site_url: z.string().describe(LISTED_SITE_URL_HINT),
        period1_start: z.string().describe('Start date for period 1 / the analyzed period (YYYY-MM-DD).'),
        period1_end: z.string().describe('End date for period 1 / the analyzed period (YYYY-MM-DD).'),
        period2_start: z.string().describe('Start date for period 2 / the baseline period (YYYY-MM-DD).'),
        period2_end: z.string().describe('End date for period 2 / the baseline period (YYYY-MM-DD).'),
        dimensions: z.string().default('query').describe(
          'Dimensions to group by, comma-separated (default: query). Includes brandedClassification. ' +
          'webMultimodal cannot group by query. ' +
          'scope generativeAi cannot group by query. dimensions defaults to query, so with generativeAi pass page, date, country, or device.',
        ),
        search_type: z.string().default('web').describe(
          'Search type: web, image, video, news, discover, googleNews, or webMultimodal (case-insensitive, default web). ' +
          'scope generativeAi is supported for web, webMultimodal, and discover only.',
        ),
        scope: z.string().nullish().describe(SEARCH_SCOPE_DESCRIPTION),
        aggregation_type: z.string().nullish().describe(AGGREGATION_TYPE_DESCRIPTION),
        limit: z.number().int().min(1).max(1000).default(10).describe('Number of top results to compare (default 10).'),
      }),
    },
    async ({ site_url, period1_start, period1_end, period2_start, period2_end, dimensions, search_type = 'web', scope, aggregation_type, limit }) => {
      try {
        for (const [label, d] of [
          ['period1_start', period1_start],
          ['period1_end', period1_end],
          ['period2_start', period2_start],
          ['period2_end', period2_end],
        ] as const) {
          if (!isValidISODate(d)) {
            return jsonError({ error: `Invalid ${label} "${d}". Expected YYYY-MM-DD.` });
          }
        }
        if (period1_start > period1_end || period2_start > period2_end) {
          return jsonError({ error: 'Invalid period range: start date is after end date.' });
        }

        const parsedDims = parseDimensionList(dimensions);
        if (!parsedDims.ok) return jsonError({ error: parsedDims.error });
        const dimensionList = parsedDims.dimensions;
        // This tool only queries with the global all/final dataState; the hour
        // dimension would be an invalid request (review P2-5).
        if (dimensionList.includes('hour')) {
          return jsonError({
            error: 'The "hour" dimension is only supported by get_advanced_search_analytics with ' +
              'data_state="hourly_all" and a date range of at most 10 days.',
          });
        }
        const parsedType = resolveSearchType(search_type);
        if (!parsedType.ok) return jsonError({ error: parsedType.error });
        const parsedScope = resolveSearchScope(scope, parsedType.type);
        if (!parsedScope.ok) return jsonError({ error: parsedScope.error });
        const parsedAggregation = resolveAggregationType(aggregation_type);
        if (!parsedAggregation.ok) return jsonError({ error: parsedAggregation.error });
        const combo = crossFieldError({
          searchType: parsedType.type,
          scope: parsedScope.scope,
          aggregationType: parsedAggregation.aggregationType,
          dimensions: dimensionList,
          filters: [],
        });
        if (combo) return jsonError({ error: combo });

        const dataState = dataStateToWire(svc.config.dataState);
        const positionReturned = !positionOmitted(parsedType.type, parsedScope.scope);
        const [period1Resp, period2Resp] = await Promise.all([
          querySearchAnalytics(svc, site_url, queryBody({
            startDate: period1_start,
            endDate: period1_end,
            dimensions: dimensionList,
            type: parsedType.type,
            rowLimit: 1000, // fetch generously so items can be matched across periods
            dataState,
          }, parsedScope.scope, parsedAggregation.aggregationType)),
          querySearchAnalytics(svc, site_url, queryBody({
            startDate: period2_start,
            endDate: period2_end,
            dimensions: dimensionList,
            type: parsedType.type,
            rowLimit: 1000,
            dataState,
          }, parsedScope.scope, parsedAggregation.aggregationType)),
        ]);

        const period1Rows = period1Resp.rows ?? [];
        const period2Rows = period2Resp.rows ?? [];
        const annotations = {
          ...scopeAnnotation(parsedScope.scope),
          ...positionAnnotation(parsedType.type, parsedScope.scope),
        };
        if (period1Rows.length === 0 && period2Rows.length === 0) {
          const empty: Record<string, unknown> = {
            site_url,
            period1: { start: period1_start, end: period1_end },
            period2: { start: period2_start, end: period2_end },
            search_type: parsedType.type,
            dimensions: dimensionList,
            total_items: 0,
            showing: 0,
            comparison: [],
            ...annotations,
            note: analyticsResultNotes({
              base: `No data found for either period for ${site_url}.`,
              branded: usesBrandedClassification(dimensionList, []),
              scope: parsedScope.scope,
            }),
          };
          applyAnalyticsExtras(empty, period1Resp, {
            metadata: 'metadata_period1',
            aggregation: 'response_aggregation_type_period1',
          });
          applyAnalyticsExtras(empty, period2Resp, {
            metadata: 'metadata_period2',
            aggregation: 'response_aggregation_type_period2',
          });
          return jsonResult(empty);
        }

        // keys are matched across periods as tuples (JSON-serialised to avoid collisions).
        const keyOf = (row: SearchAnalyticsRow): string => JSON.stringify(row.keys ?? []);
        const period1Data = new Map(period1Rows.map((r) => [keyOf(r), r]));
        const period2Data = new Map(period2Rows.map((r) => [keyOf(r), r]));

        interface ComparisonEntry {
          keys: string[];
          p1: SearchAnalyticsRow;
          p2: SearchAnalyticsRow;
          clickDiff: number;
          impDiff: number;
        }
        const allKeys = new Set<string>([...period1Data.keys(), ...period2Data.keys()]);
        const emptyRow: SearchAnalyticsRow = positionReturned
          ? { clicks: 0, impressions: 0, ctr: 0, position: 0 }
          : { clicks: 0, impressions: 0, ctr: 0 };
        const comparison: ComparisonEntry[] = [];
        for (const key of allKeys) {
          const p1 = period1Data.get(key) ?? emptyRow;
          const p2 = period2Data.get(key) ?? emptyRow;
          comparison.push({
            keys: (p1.keys ?? p2.keys ?? []).slice(),
            p1,
            p2,
            clickDiff: (p1.clicks ?? 0) - (p2.clicks ?? 0),
            impDiff: (p1.impressions ?? 0) - (p2.impressions ?? 0),
          });
        }
        comparison.sort((a, b) => Math.abs(b.clickDiff) - Math.abs(a.clickDiff));

        const serialisable = comparison.slice(0, limit).map((item) => {
          const p1 = item.p1;
          const p2 = item.p2;
          const p1Clicks = p1.clicks ?? 0;
          const p2Clicks = p2.clicks ?? 0;
          const p1Impressions = p1.impressions ?? 0;
          const p2Impressions = p2.impressions ?? 0;
          const clickDiff = p1Clicks - p2Clicks;
          const impDiff = p1Impressions - p2Impressions;
          // Deltas are Period 1 relative to Period 2; percentages use Period 2 as
          // the baseline and are null when that baseline is zero. For position,
          // positive means Period 1 improved (lower position is better).
          return {
            key: item.keys,
            p1_clicks: p1Clicks,
            p2_clicks: p2Clicks,
            click_diff: clickDiff,
            click_pct: p2Clicks > 0 ? Number(((clickDiff / p2Clicks) * 100).toFixed(1)) : null,
            p1_impressions: p1Impressions,
            p2_impressions: p2Impressions,
            imp_diff: impDiff,
            imp_pct: p2Impressions > 0 ? Number(((impDiff / p2Impressions) * 100).toFixed(1)) : null,
            p1_ctr: Number((p1.ctr ?? 0).toFixed(4)),
            p2_ctr: Number((p2.ctr ?? 0).toFixed(4)),
            ctr_diff: Number(((p1.ctr ?? 0) - (p2.ctr ?? 0)).toFixed(4)),
            ...comparisonPosition(p1, p2, positionReturned),
          };
        });

        const result: Record<string, unknown> = {
          site_url,
          period1: { start: period1_start, end: period1_end },
          period2: { start: period2_start, end: period2_end },
          search_type: parsedType.type,
          dimensions: dimensionList,
          total_items: comparison.length,
          showing: serialisable.length,
          comparison: serialisable,
          ...annotations,
        };
        // Per-period incompleteness markers are kept separate (review P2-6).
        applyAnalyticsExtras(result, period1Resp, {
          metadata: 'metadata_period1',
          aggregation: 'response_aggregation_type_period1',
        });
        applyAnalyticsExtras(result, period2Resp, {
          metadata: 'metadata_period2',
          aggregation: 'response_aggregation_type_period2',
        });
        return jsonResult(result);
      } catch (e) {
        return errorResult(errorText('comparing search periods', e, site_url));
      }
    },
  );

  server.registerTool(
    'get_search_by_page_query',
    {
      annotations: toolAnnotations(GSC_TOOLS, 'get_search_by_page_query'),
      title: 'Search queries for a page',
      description:
        'Get search analytics data for a specific page, broken down by query. ' +
        'Dates are computed in Pacific Time. This tool always uses the web search type and the query ' +
        'dimension, so it cannot return webMultimodal (Lens / Circle to Search / image-upload) rows. ' +
        'It does not accept scope: query-level generative AI breakdowns are not included in the API. ' +
        'Optional aggregation_type is auto, byPage, or byNewsShowcasePanel; byProperty is invalid because this tool filters by page. ' +
        'Use get_search_analytics or get_advanced_search_analytics with scope=generativeAi and a non-query dimension for aggregate generative AI clicks, impressions, and CTR.',
      inputSchema: z.object({
        site_url: z.string().describe(LISTED_SITE_URL_HINT),
        page_url: z.string().describe('The specific page URL to analyze.'),
        days: z.number().int().min(1).max(5000).default(28)
          .describe('Number of days to look back (default 28, covering exactly 28 days inclusive).'),
        row_limit: z.number().int().min(1).max(500).default(20).describe(
          'Number of rows to return (default 20, max 500). For bulk exports beyond 500 rows, ' +
          'use get_advanced_search_analytics which supports pagination.',
        ),
        aggregation_type: z.string().nullish().describe(AGGREGATION_TYPE_DESCRIPTION),
      }),
    },
    async ({ site_url, page_url, days, row_limit, aggregation_type }) => {
      try {
        const parsedAggregation = resolveAggregationType(aggregation_type);
        if (!parsedAggregation.ok) return jsonError({ error: parsedAggregation.error });
        const pageFilter = { dimension: 'page', operator: 'equals', expression: page_url };
        const combo = crossFieldError({
          aggregationType: parsedAggregation.aggregationType,
          dimensions: ['query'],
          filters: [pageFilter],
        });
        if (combo) return jsonError({ error: combo });
        const { start, end } = lastNDays(days);

        const resp = await querySearchAnalytics(svc, site_url, queryBody({
          startDate: start,
          endDate: end,
          dimensions: ['query'],
          dimensionFilterGroups: [{
            groupType: 'AND',
            filters: [pageFilter],
          }],
          rowLimit: Math.min(Math.max(1, row_limit), 500),
          // The API has no orderBy field — it always returns rows sorted by clicks descending.
          dataState: dataStateToWire(svc.config.dataState),
        }, undefined, parsedAggregation.aggregationType));

        const rows = resp.rows ?? [];
        const mapped = mapRows(rows, ['query'], true);
        const totalClicks = mapped.reduce((sum, r) => sum + (r.clicks as number), 0);
        const totalImpressions = mapped.reduce((sum, r) => sum + (r.impressions as number), 0);

        const result: Record<string, unknown> = {
          site_url,
          page_url,
          date_range: { start, end, days },
          totals: {
            clicks: totalClicks,
            impressions: totalImpressions,
            avg_ctr: totalImpressions > 0 ? Number((totalClicks / totalImpressions).toFixed(4)) : 0,
          },
          row_count: mapped.length,
          rows: mapped,
        };
        if (rows.length === 0) {
          result.note = `No search data found for page ${page_url} in the last ${days} days.`;
        }
        applyAnalyticsExtras(result, resp);
        return jsonResult(result);
      } catch (e) {
        return errorResult(errorText('retrieving page query data', e, site_url));
      }
    },
  );
}
