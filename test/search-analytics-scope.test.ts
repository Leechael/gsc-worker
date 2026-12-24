/**
 * searchanalytics.query scope: passthrough, the documented type limit,
 * local rejection of query grouping/filters with generativeAi,
 * and omitted position for generativeAi / discover / googleNews.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/server';
import { parseConfig } from '../src/lib/config.js';
import { TokenProvider } from '../src/lib/auth.js';
import { GscClient } from '../src/lib/gsc-client.js';
import type { ServerServices } from '../src/mcp/context.js';
import { registerAdvancedAnalyticsTools } from '../src/tools/analytics-advanced.js';
import { registerAnalyticsTools } from '../src/tools/analytics.js';
import { POSITION_OMITTED_NOTE } from '../src/lib/search-analytics-constraints.js';

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

interface Call {
  url: string;
  body?: Record<string, unknown>;
}

function toolsOf(server: McpServer) {
  return (server as unknown as {
    _registeredTools: Record<string, { executor: (args: unknown, ctx: unknown) => Promise<ToolResult> }>;
  })._registeredTools;
}

function harness(respond: (call: Call) => unknown, calls: Call[]): ServerServices {
  const tokenProvider = new TokenProvider(
    { clientId: 'i', clientSecret: 's', refreshToken: 'r', scopes: [] },
    (async () => new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }))) as typeof fetch,
  );
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    const call = { url, ...(body ? { body } : {}) };
    calls.push(call);
    return new Response(JSON.stringify(respond(call)), { status: 200 });
  }) as typeof fetch;
  return { config: parseConfig(), tokenProvider, gsc: new GscClient({ tokenProvider, fetchImpl }) };
}

function parseJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const PROFILE = 'sc-creator-profile:tiktok.com/user/xyz';

test('scope generativeAi is sent as JSON and does not invent position', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({
    rows: [{ keys: ['https://example.com/guide'], clicks: 420, impressions: 12500, ctr: 0.0336 }],
    responseAggregationType: 'byPage',
  }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_search_analytics!.executor({
    site_url: PROFILE,
    days: 28,
    dimensions: 'page',
    search_type: 'web',
    scope: 'GENERATIVE_AI',
    row_limit: 10,
  }, {});
  assert.notEqual(result.isError, true, result.content[0]!.text);
  const body = parseJson(result);
  assert.equal(body.scope, 'generativeAi');
  assert.equal(body.search_type, 'web');
  assert.equal(body.position_note, POSITION_OMITTED_NOTE);
  const row = (body.rows as Record<string, unknown>[])[0]!;
  assert.equal(row.clicks, 420);
  assert.equal(row.impressions, 12500);
  assert.equal(row.ctr, 0.0336);
  assert.equal(row.page, 'https://example.com/guide');
  assert.equal('position' in row, false);
  assert.equal(calls[0]!.body!.scope, 'generativeAi');
  assert.equal(calls[0]!.body!.type, 'web');
  assert.deepEqual(calls[0]!.body!.dimensions, ['page']);
  assert.ok(calls[0]!.url.includes(encodeURIComponent(PROFILE)));
});

test('omitted scope is not sent; explicit overall is sent', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const tools = toolsOf(server);
  await tools.get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'page',
    search_type: 'web',
    row_limit: 5,
  }, {});
  assert.equal(calls[0]!.body!.scope, undefined);

  await tools.get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'page',
    search_type: 'web',
    scope: 'overall',
    row_limit: 5,
  }, {});
  assert.equal(calls[1]!.body!.scope, 'overall');
});

test('generativeAi with an unsupported type is rejected before the API call', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'page',
    search_type: 'googleNews',
    scope: 'generativeAi',
    row_limit: 5,
  }, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /web, webMultimodal, or discover/);
  assert.equal(calls.length, 0);
});

test('query grouping with generativeAi is rejected before the API call', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_advanced_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    start_date: '2026-06-01',
    end_date: '2026-06-07',
    dimensions: 'query',
    search_type: 'discover',
    scope: 'generativeAi',
    row_limit: 10,
    start_row: 0,
    sort_by: 'clicks',
    sort_direction: 'descending',
    filter_operator: 'contains',
  }, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /cannot group by the query dimension/);
  assert.match(result.content[0]!.text, /page, date, country, or device/);
  assert.equal(calls.length, 0);
});

test('omitted or default query dimensions with generativeAi are rejected with guidance', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const analytics = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(analytics, svc);
  const omitted = await toolsOf(analytics).get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'query',
    search_type: 'web',
    scope: 'generativeAi',
    row_limit: 10,
  }, {});
  assert.equal(omitted.isError, true);
  assert.match(omitted.content[0]!.text, /dimensions defaults to query when omitted/);
  assert.equal(calls.length, 0);

  const compared = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(compared, svc);
  const compareResult = await toolsOf(compared).compare_search_periods!.executor({
    site_url: 'sc-domain:example.com',
    period1_start: '2026-06-01',
    period1_end: '2026-06-07',
    period2_start: '2026-05-01',
    period2_end: '2026-05-07',
    dimensions: 'query',
    search_type: 'web',
    scope: 'generativeAi',
    limit: 5,
  }, {});
  assert.equal(compareResult.isError, true);
  assert.match(compareResult.content[0]!.text, /cannot group by the query dimension/);
  assert.equal(calls.length, 0);
});

test('query filters with generativeAi are rejected before the API call', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_advanced_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    start_date: '2026-06-01',
    end_date: '2026-06-07',
    dimensions: 'page',
    search_type: 'web',
    scope: 'generativeAi',
    row_limit: 10,
    start_row: 0,
    sort_by: 'clicks',
    sort_direction: 'descending',
    filter_operator: 'contains',
    filter_dimension: 'query',
    filter_expression: 'shoes',
  }, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /cannot filter by query/);
  assert.equal(calls.length, 0);
});

test('non-query grouping with generativeAi and empty result still includes GENERATIVE_AI_EMPTY_NOTE', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 28,
    dimensions: 'page',
    search_type: 'web',
    scope: 'generativeAi',
    row_limit: 10,
  }, {});
  assert.notEqual(result.isError, true, result.content[0]!.text);
  const body = parseJson(result);
  assert.equal(body.row_count, 0);
  assert.match(String(body.note), /no generative AI impressions/);
});

test('discover and googleNews omit position; sort_by position is rejected', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({
    rows: [{ keys: ['2026-06-01'], clicks: 2, impressions: 8, ctr: 0.25 }],
  }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const tools = toolsOf(server);

  const discover = parseJson(await tools.get_advanced_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    start_date: '2026-06-01',
    end_date: '2026-06-02',
    dimensions: 'date',
    search_type: 'discover',
    row_limit: 10,
    start_row: 0,
    sort_by: 'clicks',
    sort_direction: 'descending',
    filter_operator: 'contains',
  }, {}));
  assert.equal(discover.position_note, POSITION_OMITTED_NOTE);
  const row = (discover.rows as Record<string, unknown>[])[0]!;
  assert.equal('position' in row, false);
  assert.equal(row.clicks, 2);
  assert.equal(calls[0]!.body!.scope, undefined);

  const rejected = await tools.get_advanced_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    start_date: '2026-06-01',
    end_date: '2026-06-02',
    dimensions: 'page',
    search_type: 'googleNews',
    row_limit: 10,
    start_row: 0,
    sort_by: 'position',
    sort_direction: 'ascending',
    filter_operator: 'contains',
  }, {});
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0]!.text, /sort_by \\"position\\" is not available/);
  assert.equal(calls.length, 1);
});

test('overview and compare pass scope and do not fill missing position', async () => {
  const calls: Call[] = [];
  const svc = harness((call) => {
    const dimensions = call.body?.dimensions as string[] | undefined;
    if (dimensions?.includes('date') || dimensions?.includes('page')) {
      return { rows: [{ keys: ['2026-11-01'], clicks: 3, impressions: 9, ctr: 0.3333 }] };
    }
    return { rows: [{ clicks: 3, impressions: 9, ctr: 0.3333 }] };
  }, calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const tools = toolsOf(server);

  const overview = parseJson(await tools.get_performance_overview!.executor({
    site_url: 'https://example.com/',
    days: 7,
    search_type: 'webMultimodal',
    scope: 'generativeAi',
  }, {}));
  assert.equal(overview.scope, 'generativeAi');
  assert.equal(overview.position_note, POSITION_OMITTED_NOTE);
  const totals = overview.totals as Record<string, unknown>;
  assert.equal('position' in totals, false);
  assert.equal(totals.clicks, 3);
  const trend = (overview.daily_trend as Record<string, unknown>[])[0]!;
  assert.equal('position' in trend, false);
  assert.ok(calls.filter((c) => c.body?.scope === 'generativeAi').length >= 2);
  assert.ok(calls.every((c) => c.body?.type === 'webMultimodal'));

  const before = calls.length;
  const compared = parseJson(await tools.compare_search_periods!.executor({
    site_url: 'https://example.com/',
    period1_start: '2026-11-01',
    period1_end: '2026-11-07',
    period2_start: '2026-10-01',
    period2_end: '2026-10-07',
    dimensions: 'page',
    search_type: 'web',
    scope: 'generativeAi',
    limit: 5,
  }, {}));
  const item = (compared.comparison as Record<string, unknown>[])[0]!;
  assert.equal('p1_position' in item, false);
  assert.equal('p2_position' in item, false);
  assert.equal('position_diff' in item, false);
  assert.equal(item.p1_clicks, 3);
  assert.equal(compared.position_note, POSITION_OMITTED_NOTE);
  const compareCalls = calls.slice(before);
  assert.equal(compareCalls.length, 2);
  assert.ok(compareCalls.every((c) => c.body?.scope === 'generativeAi'));
});

test('page-query does not forward a sneaked scope argument', async () => {
  const calls: Call[] = [];
  const svc = harness(() => ({
    rows: [{ keys: ['shoes'], clicks: 1, impressions: 2, ctr: 0.5, position: 4 }],
  }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const result = await toolsOf(server).get_search_by_page_query!.executor({
    site_url: 'sc-domain:example.com',
    page_url: 'https://example.com/a',
    days: 7,
    row_limit: 5,
    scope: 'generativeAi',
  }, {});
  assert.notEqual(result.isError, true, result.content[0]!.text);
  assert.equal(calls[0]!.body!.scope, undefined);
  assert.deepEqual(calls[0]!.body!.dimensions, ['query']);
  assert.equal(calls[0]!.body!.type, undefined);
  const row = (parseJson(result).rows as Record<string, unknown>[])[0]!;
  assert.equal(row.position, 4);
});
