import type { McpServer } from '@modelcontextprotocol/server';
import type { ServerServices } from '../mcp/context.js';
import { hasAnalyticsReadScope, scopesCover } from '../lib/google-oauth/google.js';
import { textResult } from './helpers.js';
import { engineCapabilityLines } from '../engines/index.js';
import type { AccountStatus } from '../lib/auth.js';
import { GOOGLE_SCOPE_FULL } from '../lib/config.js';
import { toolAnnotations } from '../mcp/tool-annotations.js';
import { GSC_TOOLS } from './tool-tiers.js';

const GENERATIVE_AI_BOUNDARY = `
GENERATIVE AI AND PLATFORM PROPERTIES:
- scope=generativeAi on the Search Analytics tools returns aggregate generative AI
  clicks, impressions, and CTR. Supported search_type values: web, webMultimodal,
  discover. Data starts 2026-05-18. Omit scope, or pass overall, for overall
  performance including generative AI.
- Average position is not returned when scope is generativeAi, or when search_type
  is discover or googleNews. Query grouping and query filters are rejected for
  generative AI; dimensions defaults to query, so pass page, date, country, or
  device. AI Overviews and AI Mode are not separate API fields.
- search_type=webMultimodal is Google Lens, Circle to Search on Android, and
  image uploads in Google Search. It is not AI Overview or AI Mode.
- Do NOT infer AI Overview versus AI Mode from searchAppearance or position.
- Platform properties (YouTube, Instagram, TikTok, and X) appear in list_properties
  and get_site_details. site_url uses the sc-creator-profile: prefix (for example
  sc-creator-profile:tiktok.com/user/xyz) and may include platform_property.platform
  plus an optional handle. Use that exact site_url for Search Analytics. The API
  does not support adding or deleting platform properties.
`.trim();

/** Tools available at each scope tier (plan §6.1). */
const TIER_TOOLS: Record<string, string[]> = {
  read: [
    'get_capabilities', 'get_creator_info', 'reauthenticate',
    'list_properties', 'get_site_details',
    'get_search_analytics', 'get_performance_overview', 'get_advanced_search_analytics',
    'compare_search_periods', 'get_search_by_page_query',
    'inspect_url_enhanced', 'batch_url_inspection', 'check_indexing_issues',
    'get_sitemaps', 'list_sitemaps_enhanced', 'get_sitemap_details',
  ],
  write: ['submit_sitemap', 'manage_sitemaps (action=submit)'],
  destructive: ['add_site', 'delete_site', 'delete_sitemap', 'manage_sitemaps (action=delete)'],
};

/** One line per connected Google account; never prints tokens. */
function googleAccountLines(accounts: AccountStatus[]): string[] {
  if (accounts.length === 0) return [];
  const lines = [`GOOGLE ACCOUNTS (${accounts.length}; tools pick the account with the highest permission on each property):`];
  for (const a of accounts) {
    const name = a.source === 'env' ? 'GOOGLE_REFRESH_TOKEN (env)' : a.email ?? `${a.id} (stored before account emails were recorded)`;
    const granted = a.stored?.grantedScope;
    let scope =
      granted == null
        ? 'granted scope unknown'
        : granted.split(/\s+/).includes(GOOGLE_SCOPE_FULL)
          ? 'granted scope full'
          : 'granted scope readonly';
    if (granted != null) {
      scope += hasAnalyticsReadScope(granted) ? ', analytics' : ', no analytics';
    }
    const details = [a.source, scope, a.stored ? `added ${a.stored.storedAt}` : null].filter(Boolean).join(', ');
    lines.push(`  - ${name} [${details}]: ${a.available ? 'available' : `unavailable: ${a.error ?? 'client not configured'}`}`);
  }
  return lines;
}

export function registerCapabilitiesTools(server: McpServer, svc: ServerServices): void {
  server.registerTool(
    'get_capabilities',
    {
      annotations: toolAnnotations(GSC_TOOLS, 'get_capabilities'),
      title: 'Capabilities & auth status',
      description:
        'Get a full list of available tools, current auth status, scope tier, and how to get started. ' +
        'ALWAYS call this first when asked what tools are available or how to get started. ' +
        'Also documents the generative AI boundary: scope=generativeAi returns aggregate clicks, impressions, and CTR; AI Overviews and AI Mode are not separate API fields.',
    },
    async () => {
      const status = await svc.tokenProvider.status();
      const notAuthenticated =
        '❌ Not authenticated — on Cloudflare Workers with the GSC_TOKENS KV binding, open https://<worker-host>/auth/google in a browser. ' +
        'Otherwise run: npm run auth -- --scopes readonly --client-secrets <downloaded.json> --out gsc-credentials.json, ' +
        'then set GSC_CREDENTIALS_FILE (Node/Docker) or the three GOOGLE_* env vars / wrangler secrets.';
      let authStatus: string;
      if (!status.clientConfigured) {
        authStatus =
          status.source === 'none'
            ? `❌ GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not both set.\n${notAuthenticated}`
            : `❌ A refresh token is present (source: ${status.source}), but GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not both set, ` +
              'so it cannot be used. Set them (wrangler secret put on Workers).';
      } else if (status.source === 'none') {
        authStatus = notAuthenticated;
      } else if (status.error) {
        authStatus = `⚠️ Credentials configured, but the Google token cannot be used:\n${status.error}`;
      } else {
        authStatus = '✅ Credentials configured — ready to use all tools in the current scope tier.';
      }
      if (status.source === 'kv' && status.stored) {
        const granted = status.stored.grantedScope;
        const gscScopes = svc.config.google.scopes.filter((s) => s.includes('/auth/webmasters'));
        if (granted !== null && !scopesCover(granted, gscScopes)) {
          authStatus +=
            `\n⚠️ The granted scope (${granted}) does not cover the scope TOOL_TIER=${svc.config.scopeTier} needs; ` +
            'tools needing the missing scope will fail. Re-authorize at https://<worker-host>/auth/google.';
        }
      }
      const tokenSource = {
        kv: `kv (authorized in-Worker via /auth/google${status.stored ? `, stored ${status.stored.storedAt}` : ''}${status.stored?.email ? `, account ${status.stored.email}` : ''})`,
        env: 'env (GOOGLE_REFRESH_TOKEN)',
        none: 'none',
      }[status.source];

      const tier = svc.config.scopeTier;
      const lines: string[] = [
        'Google Search Console MCP Server (TypeScript)',
        '',
        `TOOL TIER: ${tier} (TOOL_TIER)`,
        '',
        'AUTH STATUS:',
        authStatus,
        `TOKEN SOURCE: ${tokenSource}`,
        ...googleAccountLines(status.accounts),
        '',
        'GETTING STARTED:',
        '1. Fix auth if needed (see AUTH STATUS).',
        '2. Call list_properties to see all your GSC sites and get the exact site_url for other tools.',
        '3. Use any tool below with the site_url from step 2.',
        '',
        'AVAILABLE TOOLS:',
        '',
        'Analytics & Reporting:',
        ...TIER_TOOLS.read!.filter((t) => !['get_capabilities', 'get_creator_info', 'reauthenticate', 'list_properties', 'get_site_details'].includes(t)).map((t) => `  - ${t}`),
        '',
        'Properties:',
        '  - list_properties: List all GSC sites/properties (start here)',
        '  - get_site_details: Verification and ownership details for a site',
        '',
        'URL Inspection & Indexing:',
        '  - inspect_url_enhanced: Detailed crawl/index status for a specific URL',
        '  - batch_url_inspection: Inspect multiple URLs at once',
        '  - check_indexing_issues: Check multiple URLs for indexing problems',
        '',
        'Sitemaps:',
        '  - get_sitemaps: List all sitemaps for a site',
        '  - list_sitemaps_enhanced: Detailed sitemap info including errors and warnings',
        '  - get_sitemap_details: Details for one sitemap',
      ];
      if (tier !== 'read') {
        lines.push('', 'Write (scope tier write):', ...TIER_TOOLS.write!.map((t) => `  - ${t}`));
      }
      if (tier === 'destructive') {
        lines.push('', 'Destructive (TOOL_TIER=destructive):', ...TIER_TOOLS.destructive!.map((t) => `  - ${t}`));
      } else {
        const notEnabled: string[] = [];
        if (tier === 'read') notEnabled.push('  - write tools: set TOOL_TIER=write');
        notEnabled.push('  - destructive tools (add_site/delete_site/delete_sitemap): set TOOL_TIER=destructive');
        lines.push('', 'Not enabled at the current tier:', ...notEnabled);
      }
      lines.push(...engineCapabilityLines(svc.config), '', GENERATIVE_AI_BOUNDARY, '');
      return textResult(lines.join('\n'));
    },
  );
}
