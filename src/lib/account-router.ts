/**
 * Picks which connected Google account serves a request for a property.
 *
 * Each account's sites.list is fetched once and kept for ROUTING_TTL_MS (or
 * until the set of accounts changes, or invalidate() is called after an
 * authorization change or a 403). The caller-supplied site URL is resolved
 * to one listed property (exact identity, then bare-domain fallback) before
 * accounts are ranked; see resolveSiteUrl. For that property, accounts are
 * tried from the highest permission level down.
 */

import { AmbiguousPropertyError, resolveSiteUrl, sameProperty, type ResolveSiteUrlResult } from './site-url.js';

/** Optional sites.list / sites.get platformProperty. Strings are passed through. */
export interface PlatformPropertyFields {
  platform?: string;
  handle?: string;
}

export interface SiteEntry {
  siteUrl?: string;
  permissionLevel?: string;
  platformProperty?: PlatformPropertyFields;
}

export interface ListedSite {
  siteUrl: string;
  permissionLevel: string;
  platformProperty?: PlatformPropertyFields;
}

export interface AccountSites {
  account: string;
  /** null when sites.list failed for this account. */
  sites: ListedSite[] | null;
  error: string | null;
}

/** Keep platform and handle only when Google sent a non-empty string. */
export function mapPlatformProperty(raw: PlatformPropertyFields | null | undefined): PlatformPropertyFields | undefined {
  if (raw == null || typeof raw !== 'object') return undefined;
  const platform = typeof raw.platform === 'string' && raw.platform !== '' ? raw.platform : undefined;
  const handle = typeof raw.handle === 'string' && raw.handle !== '' ? raw.handle : undefined;
  if (platform === undefined && handle === undefined) return undefined;
  const out: PlatformPropertyFields = {};
  if (platform !== undefined) out.platform = platform;
  if (handle !== undefined) out.handle = handle;
  return out;
}

/** Higher is better. Unknown levels rank lowest. */
export const PERMISSION_RANK: Readonly<Record<string, number>> = {
  siteOwner: 4,
  siteFullUser: 3,
  siteRestrictedUser: 2,
  siteUnverifiedUser: 1,
};

export const ROUTING_TTL_MS = 5 * 60_000;

export interface PropertyRouterDeps {
  /** Account ids in default-first order. */
  accountIds: () => Promise<string[]>;
  /** sites.list for one account. */
  listSites: (account: string) => Promise<SiteEntry[]>;
  ttlMs?: number;
  now?: () => number;
}

interface RoutingMap {
  signature: string;
  atMs: number;
  byAccount: AccountSites[];
}

export class PropertyRouter {
  private map: RoutingMap | null = null;
  private building: Promise<RoutingMap> | null = null;
  private generation = 0;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly deps: PropertyRouterDeps) {
    this.ttlMs = deps.ttlMs ?? ROUTING_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  /** Forget the cached map (after an authorization change or a 403). */
  invalidate(): void {
    this.map = null;
    this.building = null;
    this.generation++;
  }

  /** Every account's properties. `fresh` rebuilds the map. */
  async sitesByAccount(opts: { fresh?: boolean } = {}): Promise<AccountSites[]> {
    if (opts.fresh) this.invalidate();
    const ids = await this.deps.accountIds();
    const signature = ids.join('\n');
    const map = this.map;
    if (map && map.signature === signature && this.now() - map.atMs < this.ttlMs) return map.byAccount;
    this.building ??= this.build(ids, signature);
    return (await this.building).byAccount;
  }

  /**
   * Resolve a caller-supplied site URL against every account's listed
   * properties, then rank accounts on that exact property.
   */
  async resolve(siteUrl: string): Promise<ResolvedProperty> {
    const byAccount = await this.sitesByAccount();
    const listed: string[] = [];
    for (const a of byAccount) {
      for (const s of a.sites ?? []) listed.push(s.siteUrl);
    }
    const match = resolveSiteUrl(siteUrl, listed);
    if (match.status !== 'resolved') return match;
    return { status: 'resolved', siteUrl: match.siteUrl, accounts: rankAccounts(byAccount, match.siteUrl) };
  }

  /**
   * Accounts that list the resolved property, best permission first (ties
   * keep account order). Empty when the input matches no property. Throws
   * AmbiguousPropertyError when several properties could apply.
   */
  async candidates(siteUrl: string): Promise<string[]> {
    const result = await this.resolve(siteUrl);
    if (result.status === 'ambiguous') throw new AmbiguousPropertyError(siteUrl, result.candidates);
    return result.status === 'resolved' ? result.accounts : [];
  }

  private async build(ids: string[], signature: string): Promise<RoutingMap> {
    const generation = this.generation;
    try {
      const byAccount = await Promise.all(
        ids.map(async (account): Promise<AccountSites> => {
          try {
            const entries = await this.deps.listSites(account);
            return {
              account,
              sites: entries
                .filter((e): e is SiteEntry & { siteUrl: string } => typeof e.siteUrl === 'string')
                .map((e) => {
                  const platformProperty = mapPlatformProperty(e.platformProperty);
                  return {
                    siteUrl: e.siteUrl,
                    permissionLevel: e.permissionLevel ?? 'unknown',
                    ...(platformProperty ? { platformProperty } : {}),
                  };
                }),
              error: null,
            };
          } catch (e) {
            return { account, sites: null, error: e instanceof Error ? e.message : String(e) };
          }
        }),
      );
      const map: RoutingMap = { signature, atMs: this.now(), byAccount };
      // A map built across an invalidate() may already be stale; use it once, do not keep it.
      if (generation === this.generation) this.map = map;
      return map;
    } finally {
      if (generation === this.generation) this.building = null;
    }
  }
}

/** The property a GSC request is about: from a /webmasters/v3/sites/{site} path, or a body siteUrl. */
export function siteUrlOfRequest(path: string, body: unknown): string | null {
  const m = /^\/webmasters\/v3\/sites\/([^/?]+)/.exec(path);
  if (m) {
    try {
      return decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
  }
  if (typeof body === 'object' && body !== null) {
    const site = (body as { siteUrl?: unknown }).siteUrl;
    if (typeof site === 'string' && site !== '') return site;
  }
  return null;
}

export type ResolvedProperty =
  | { status: 'resolved'; siteUrl: string; accounts: string[] }
  | Exclude<ResolveSiteUrlResult, { status: 'resolved' }>;

function rankAccounts(byAccount: AccountSites[], siteUrl: string): string[] {
  const ranked: { account: string; rank: number; order: number }[] = [];
  byAccount.forEach((a, order) => {
    const entry = a.sites?.find((s) => sameProperty(s.siteUrl, siteUrl));
    if (entry) ranked.push({ account: a.account, rank: PERMISSION_RANK[entry.permissionLevel] ?? 0, order });
  });
  ranked.sort((x, y) => y.rank - x.rank || x.order - y.order);
  return ranked.map((r) => r.account);
}

export { AmbiguousPropertyError, sameProperty };
