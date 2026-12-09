/**
 * sites.list / sites.get platformProperty, and the rule that platform
 * properties cannot be added or deleted.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/server';
import { GOOGLE_SCOPE_FULL, parseConfig } from '../src/lib/config.js';
import { TokenProvider } from '../src/lib/auth.js';
import { GscClient } from '../src/lib/gsc-client.js';
import { mapPlatformProperty } from '../src/lib/account-router.js';
import type { ServerServices } from '../src/mcp/context.js';
import { registerPropertiesTools } from '../src/tools/properties.js';

interface ToolResult {
  content: { text: string }[];
  isError?: boolean;
}

function toolsOf(server: McpServer) {
  return (server as unknown as {
    _registeredTools: Record<string, { executor: (args: unknown, ctx: unknown) => Promise<ToolResult> }>;
  })._registeredTools;
}

function harness(payload: unknown, calls: { method: string; url: string }[] = []): ServerServices {
  const tokenProvider = new TokenProvider(
    { clientId: 'i', clientSecret: 's', refreshToken: 'r', scopes: [] },
    (async () => new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }))) as typeof fetch,
  );
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as typeof fetch;
  return { config: parseConfig(), tokenProvider, gsc: new GscClient({ tokenProvider, fetchImpl }) };
}

function destructive(svc: ServerServices): ServerServices {
  return {
    ...svc,
    config: {
      ...svc.config,
      scopeTier: 'destructive',
      google: { ...svc.config.google, scopes: [GOOGLE_SCOPE_FULL] },
    },
  };
}

test('mapPlatformProperty keeps the strings Google sent and drops empty values', () => {
  assert.deepEqual(mapPlatformProperty({ platform: 'tiktok', handle: '@xyz' }), {
    platform: 'tiktok',
    handle: '@xyz',
  });
  assert.deepEqual(mapPlatformProperty({ platform: 'YOUTUBE' }), { platform: 'YOUTUBE' });
  assert.deepEqual(mapPlatformProperty({ handle: 'creator' }), { handle: 'creator' });
  assert.equal(mapPlatformProperty({ platform: '', handle: '' }), undefined);
  assert.equal(mapPlatformProperty(undefined), undefined);
});

test('list_properties and get_site_details surface platformProperty and leave other sites unchanged', async () => {
  const profile = 'sc-creator-profile:tiktok.com/user/xyz';
  const svc = harness({
    siteEntry: [
      { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
      {
        siteUrl: profile,
        permissionLevel: 'siteFullUser',
        platformProperty: { platform: 'tiktok', handle: '@xyz' },
      },
      {
        siteUrl: 'sc-creator-profile:x.com/i/user/1',
        permissionLevel: 'siteOwner',
        platformProperty: { platform: 'x' },
      },
    ],
  });
  const server = new McpServer({ name: 't', version: '0' });
  registerPropertiesTools(server, svc);
  const listed = JSON.parse((await toolsOf(server).list_properties!.executor({}, {})).content[0]!.text) as {
    properties: { site_url: string; permission_level: string; platform_property?: { platform?: string; handle?: string } }[];
  };
  const domain = listed.properties.find((p) => p.site_url === 'sc-domain:example.com')!;
  assert.equal(domain.permission_level, 'siteOwner');
  assert.equal(domain.platform_property, undefined);
  assert.deepEqual(listed.properties.find((p) => p.site_url === profile)!.platform_property, {
    platform: 'tiktok',
    handle: '@xyz',
  });
  assert.deepEqual(
    listed.properties.find((p) => p.site_url === 'sc-creator-profile:x.com/i/user/1')!.platform_property,
    { platform: 'x' },
  );

  const detailsSvc = harness({
    permissionLevel: 'siteOwner',
    platformProperty: { platform: 'instagram', handle: 'shop' },
  });
  const detailsServer = new McpServer({ name: 't', version: '0' });
  registerPropertiesTools(detailsServer, detailsSvc);
  const details = JSON.parse((await toolsOf(detailsServer).get_site_details!.executor({
    site_url: 'sc-creator-profile:instagram.com/shop',
  }, {})).content[0]!.text) as {
    site_url: string;
    permission_level: string;
    platform_property?: { platform: string; handle: string };
  };
  assert.equal(details.site_url, 'sc-creator-profile:instagram.com/shop');
  assert.equal(details.permission_level, 'siteOwner');
  assert.deepEqual(details.platform_property, { platform: 'instagram', handle: 'shop' });
});

test('add_site and delete_site refuse platform properties without calling the API', async () => {
  const calls: { method: string; url: string }[] = [];
  const svc = destructive(harness({}, calls));
  const server = new McpServer({ name: 't', version: '0' });
  registerPropertiesTools(server, svc);
  const tools = toolsOf(server);
  const site = 'SC-CREATOR-PROFILE:youtube.com/channel/abc';

  const added = await tools.add_site!.executor({ site_url: site }, {});
  assert.equal(added.isError, true);
  assert.match(added.content[0]!.text, /cannot be added/);
  assert.match(added.content[0]!.text, /sc-creator-profile:/);

  const removed = await tools.delete_site!.executor({ site_url: site }, {});
  assert.equal(removed.isError, true);
  assert.match(removed.content[0]!.text, /cannot be removed/);
  assert.equal(calls.length, 0);
});
