/**
 * Optional aggregation_type on Search Analytics query tools:
 * camelCase wire values, discovery aliases, omitted means do not send,
 * byProperty + page is refused locally, and response_aggregation_type stays.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/server';
import type { ZodType } from 'zod';
import { parseConfig } from '../src/lib/config.js';
import { TokenProvider } from '../src/lib/auth.js';
import { GscClient } from '../src/lib/gsc-client.js';
import type { ServerServices } from '../src/mcp/context.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { registerAdvancedAnalyticsTools } from '../src/tools/analytics-advanced.js';
import { registerAnalyticsTools } from '../src/tools/analytics.js';

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

interface RegisteredTool {
  inputSchema: ZodType;
  executor: (args: unknown, ctx: unknown) => Promise<ToolResult>;
}

function toolsOf(server: McpServer): Record<string, RegisteredTool> {
  return (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
}

function harness(
  respond: (body: Record<string, unknown> | undefined) => unknown,
  calls: Record<string, unknown>[],
): ServerServices {
  const tokenProvider = new TokenProvider(
    { clientId: 'i', clientSecret: 's', refreshToken: 'r', scopes: [] },
    (async () => new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }))) as typeof fetch,
  );
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    if (body) calls.push(body);
    return new Response(JSON.stringify(respond(body)), { status: 200 });
  }) as typeof fetch;
  return { config: parseConfig(), tokenProvider, gsc: new GscClient({ tokenProvider, fetchImpl }) };
}

function parseJson(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

const ADVANCED = {
  site_url: 'sc-domain:example.com',
  start_date: '2026-03-01',
  end_date: '2026-03-07',
  dimensions: 'query',
  search_type: 'web',
  row_limit: 20,
  start_row: 0,
  sort_by: 'clicks',
  sort_direction: 'descending',
  filter_operator: 'contains',
};

test('omitted aggregation_type is not sent; aliases map to camelCase JSON', async () => {
  const calls: Record<string, unknown>[] = [];
  const svc = harness(() => ({
    rows: [{ keys: ['shoes'], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }],
    responseAggregationType: 'byProperty',
  }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const tools = toolsOf(server);

  const omitted = parseJson(await tools.get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'query',
    row_limit: 10,
  }, {}));
  assert.equal('aggregationType' in calls[0]!, false);
  assert.equal(omitted.response_aggregation_type, 'byProperty');

  await tools.get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'query',
    aggregation_type: 'BY_PROPERTY',
    row_limit: 10,
  }, {});
  assert.equal(calls[1]!.aggregationType, 'byProperty');

  await tools.get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'date',
    aggregation_type: 'by_page',
    row_limit: 10,
  }, {});
  assert.equal(calls[2]!.aggregationType, 'byPage');
});

test('byProperty with a page dimension or page filter is refused before the API call', async () => {
  const calls: Record<string, unknown>[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const analytics = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(analytics, svc);
  const grouped = await toolsOf(analytics).get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'page',
    aggregation_type: 'byProperty',
    row_limit: 10,
  }, {});
  assert.equal(grouped.isError, true);
  assert.match(grouped.content[0]!.text, /cannot be combined with grouping or filtering by page/);
  assert.equal(calls.length, 0);

  const advanced = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(advanced, svc);
  const filtered = await toolsOf(advanced).get_advanced_search_analytics!.executor({
    ...ADVANCED,
    aggregation_type: 'BY_PROPERTY',
    filter_dimension: 'page',
    filter_expression: 'https://example.com/',
  }, {});
  assert.equal(filtered.isError, true);
  assert.match(filtered.content[0]!.text, /cannot be combined with grouping or filtering by page/);
  assert.equal(calls.length, 0);

  const pageQuery = await toolsOf(advanced).get_search_by_page_query!.executor({
    site_url: 'sc-domain:example.com',
    page_url: 'https://example.com/a',
    days: 7,
    row_limit: 10,
    aggregation_type: 'byProperty',
  }, {});
  assert.equal(pageQuery.isError, true);
  assert.match(pageQuery.content[0]!.text, /cannot be combined with grouping or filtering by page/);
  assert.equal(calls.length, 0);
});

test('overview, compare, and page-query send aggregationType and keep response_aggregation_type', async () => {
  const calls: Record<string, unknown>[] = [];
  const svc = harness(() => ({
    rows: [{ keys: ['2026-03-01'], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }],
    responseAggregationType: 'byPage',
  }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAdvancedAnalyticsTools(server, svc);
  const tools = toolsOf(server);

  const overview = parseJson(await tools.get_performance_overview!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    aggregation_type: 'byPage',
  }, {}));
  assert.equal(overview.response_aggregation_type, 'byPage');
  assert.ok(calls.every((c) => c.aggregationType === 'byPage'));

  const beforeCompare = calls.length;
  const compared = parseJson(await tools.compare_search_periods!.executor({
    site_url: 'sc-domain:example.com',
    period1_start: '2026-03-01',
    period1_end: '2026-03-07',
    period2_start: '2026-02-01',
    period2_end: '2026-02-07',
    dimensions: 'date',
    aggregation_type: 'AUTO',
    limit: 5,
  }, {}));
  assert.equal(compared.response_aggregation_type_period1, 'byPage');
  assert.ok(calls.slice(beforeCompare).every((c) => c.aggregationType === 'auto'));

  const beforePage = calls.length;
  const page = parseJson(await tools.get_search_by_page_query!.executor({
    site_url: 'sc-domain:example.com',
    page_url: 'https://example.com/a',
    days: 7,
    row_limit: 10,
    aggregation_type: 'byPage',
  }, {}));
  assert.equal(page.response_aggregation_type, 'byPage');
  assert.equal(calls[beforePage]!.aggregationType, 'byPage');
});

test('invalid aggregation_type is refused and Search Analytics schemas advertise the field', async () => {
  const calls: Record<string, unknown>[] = [];
  const svc = harness(() => ({ rows: [] }), calls);
  const server = new McpServer({ name: 't', version: '0' });
  registerAnalyticsTools(server, svc);
  const bad = await toolsOf(server).get_search_analytics!.executor({
    site_url: 'sc-domain:example.com',
    days: 7,
    dimensions: 'query',
    aggregation_type: 'bySite',
    row_limit: 10,
  }, {});
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]!.text, /Invalid aggregation_type/);
  assert.equal(calls.length, 0);

  const tools = toolsOf(buildMcpServer());
  for (const name of [
    'get_search_analytics',
    'get_advanced_search_analytics',
    'get_performance_overview',
    'compare_search_periods',
    'get_search_by_page_query',
  ]) {
    const json = tools[name]!.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as {
      properties: Record<string, { description?: string }>;
    };
    assert.ok(json.properties.aggregation_type, `${name} advertises aggregation_type`);
    assert.match(json.properties.aggregation_type?.description ?? '', /byProperty/);
  }

  const parsed = tools.get_search_analytics!.inputSchema.safeParse({
    site_url: 'sc-domain:example.com',
    scope: 'generativeAi',
  });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal((parsed.data as { dimensions: string }).dimensions, 'query');
  }
});
