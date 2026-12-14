/**
 * t147: in-isolate cache for the public read model (catalog, pages, view counts).
 *
 * Every public page used to re-read the whole catalog from D1 (27 queries for the
 * home page, several of them twice). Now a warm isolate keeps the last result and
 * only checks one tiny row, `content_version.v`, which every content write bumps
 * (see db.ts and the media store). So a publish/update from any isolate shows up on
 * the next request, while unchanged content costs a single cheap query.
 *
 * Safety nets:
 * - entries never outlive CACHE_MAX_MS (covers writes made outside the app, e.g. SQL
 *   run by hand), or 30 s when the version row is unavailable (pre-0024 database);
 * - an entry can carry its own expiry (next scheduled publish time);
 * - writes in this isolate drop everything at once (localGeneration).
 *
 * Plain values only, never shared promises: workerd hangs a request that awaits a
 * promise created by another request.
 */
import type { Sql } from "./db";

const CONTENT_TABLES = "articles|article_tags|article_topics|categories|tags|site_settings|pages|media|redirects|ads_settings|automation_profiles|special_article_state|special_article_versions|automation_submissions";
const CONTENT_WRITE = new RegExp(
  `^\\s*(?:insert|update|delete|replace)\\b(?:\\s+or\\s+\\w+)?(?:\\s+into|\\s+from)?\\s+["\`]?(?:${CONTENT_TABLES})["\`]?(?=[\\s(]|$)`,
  "i",
);

export const BUMP_CONTENT_VERSION_SQL =
  "insert into content_version (id, v) values (1, 1) on conflict (id) do update set v = v + 1";

export const CACHE_MAX_MS = 5 * 60_000;
export const UNVERIFIED_MS = 30_000;
const TOKEN_MEMO_MS = 1_000;

/**
 * t189: the admin-only head-code names row (`site_settings` id 'head_code_names') is never
 * read by public pages, so writing it must not bump content_version. Only this exact
 * statement shape (literal id) is exempt; any other site_settings write still bumps.
 */
const ADMIN_ONLY_WRITE = /^\s*insert\s+into\s+site_settings\s*\(\s*id\s*,\s*data\s*\)\s*values\s*\(\s*'head_code_names'\s*,/i;

/** True for statements that change what readers see (not analytics or view counters). */
export function isContentWrite(text: string): boolean {
  return CONTENT_WRITE.test(text) && !ADMIN_ONLY_WRITE.test(text);
}

let localGeneration = 0;
let tokenMemo: { at: number; v: string | null } | null = null;

type Entry = { value: unknown; gen: number; token: string | null; expiresAt: number };
const entries = new Map<string, Entry>();

/** Drop this isolate's cache and bump the shared version row (best-effort). */
export async function noteContentWrite(bump?: () => Promise<unknown>): Promise<void> {
  localGeneration += 1;
  entries.clear();
  tokenMemo = null;
  if (!bump) return;
  try {
    await bump();
  } catch {
    /* pre-0024 database: the 30 s unverified TTL applies instead */
  }
}

async function remoteToken(sql: Sql, fresh = false): Promise<string | null> {
  const now = Date.now();
  if (!fresh && tokenMemo && now - tokenMemo.at < TOKEN_MEMO_MS) return tokenMemo.v;
  let v: string | null;
  try {
    const rows = await sql.query<{ v: number }>("select v from content_version where id = 1");
    v = String(rows[0]?.v ?? 0);
  } catch {
    v = null;
  }
  tokenMemo = { at: Date.now(), v };
  return v;
}

export type CachedReadOptions<T> = {
  /** Check content_version before reusing (default true). */
  verify?: boolean;
  /** Max age in ms (default CACHE_MAX_MS when verified, UNVERIFIED_MS otherwise). */
  ttlMs?: number;
  /** Absolute expiry derived from the value (e.g. next scheduled publish), or null. */
  expiresAt?: (value: T) => number | null;
  /** Always re-read content_version (skip the 1 s memo) — for admin/MCP read-after-write. */
  freshToken?: boolean;
  /**
   * Also keep the value in the colo-wide Cache API (shared by every isolate in the data
   * centre). Verified entries are keyed by the content_version token, so any content write
   * makes a new key; unverified entries are keyed by a ttl-sized time bucket.
   */
  shared?: boolean;
};

/**
 * D1 rows_read: at this site's traffic (~1-2 requests a minute spread over many colos)
 * almost every request lands on a fresh isolate, so the in-isolate cache alone missed on
 * nearly every request and each one reloaded the whole catalog (~3,300 rows). The colo
 * Cache API tier lets isolates share one load per content version.
 * Bump SHARED_SCHEMA whenever the shape of a shared cached value changes.
 */
const SHARED_SCHEMA = "1";
const SHARED_ORIGIN = "https://d1-read-cache.dypol.internal";

type SharedCache = { match(key: string): Promise<Response | undefined>; put(key: string, res: Response): Promise<void> };

function sharedCache(): SharedCache | null {
  const c = (globalThis as { caches?: { default?: SharedCache } }).caches?.default;
  return c && typeof c.match === "function" && typeof c.put === "function" ? c : null;
}

let scopeMemo: string | null = null;
async function sharedScope(): Promise<string> {
  if (scopeMemo !== null) return scopeMemo;
  let scope = "unknown";
  try {
    const { workerEnv } = await import("./cf-env.server");
    const env = (await workerEnv()) as Record<string, unknown>;
    if (typeof env.DYPOL_ENV === "string" && env.DYPOL_ENV) scope = env.DYPOL_ENV;
  } catch {
    /* outside the Worker */
  }
  scopeMemo = scope;
  return scope;
}

async function sharedKey(key: string, token: string | null, ttl: number, now: number): Promise<string> {
  const part = token !== null ? `v${token}` : `t${Math.floor(now / ttl)}`;
  return `${SHARED_ORIGIN}/${SHARED_SCHEMA}/${encodeURIComponent(await sharedScope())}/${encodeURIComponent(key)}/${part}`;
}

async function sharedGet<T>(url: string): Promise<{ value: T; expiresAt: number } | null> {
  const cache = sharedCache();
  if (!cache) return null;
  try {
    const res = await cache.match(url);
    if (!res) return null;
    const body = (await res.json()) as { e: number; v: T };
    if (!body || typeof body.e !== "number" || Date.now() >= body.e) return null;
    return { value: body.v, expiresAt: body.e };
  } catch {
    return null;
  }
}

async function sharedPut(url: string, value: unknown, expiresAt: number): Promise<void> {
  const cache = sharedCache();
  if (!cache) return;
  const seconds = Math.floor((expiresAt - Date.now()) / 1000);
  if (seconds < 5) return;
  try {
    await cache.put(
      url,
      new Response(JSON.stringify({ e: expiresAt, v: value }), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${seconds}` },
      }),
    );
  } catch {
    /* best effort: a failed put only costs the next request a D1 load */
  }
}

export async function cachedRead<T>(key: string, sql: Sql, load: () => Promise<T>, options: CachedReadOptions<T> = {}): Promise<T> {
  const verify = options.verify ?? true;
  const gen = localGeneration;
  const token = verify ? await remoteToken(sql, options.freshToken === true) : null;
  const now = Date.now();
  const hit = entries.get(key);
  if (hit && hit.gen === gen && hit.token === token && now < hit.expiresAt) return hit.value as T;
  const ttl = options.ttlMs ?? (verify && token !== null ? CACHE_MAX_MS : UNVERIFIED_MS);
  // Shared tier: verified values only when the version row is readable (a null token
  // could hide writes); unverified values (verify: false) by time bucket.
  const useShared = options.shared === true && (verify ? token !== null : true);
  const url = useShared ? await sharedKey(key, verify ? token : null, ttl, now) : null;
  if (url) {
    const shared = await sharedGet<T>(url);
    console.log(`[d1-cache] ${key} shared ${shared ? "hit" : "miss"}`);
    if (shared && gen === localGeneration) {
      entries.set(key, { value: shared.value, gen, token, expiresAt: Math.min(shared.expiresAt, now + ttl) });
      return shared.value;
    }
  }
  const value = await load();
  if (value === null || value === undefined) return value;
  const own = options.expiresAt?.(value) ?? null;
  const expiresAt = Math.min(now + ttl, own ?? Infinity);
  // A write in this isolate during the load makes the value suspect: don't keep it.
  if (gen === localGeneration && expiresAt > now) {
    entries.set(key, { value, gen, token, expiresAt });
    if (url) await sharedPut(url, value, expiresAt);
  }
  return value;
}

/** Test hook. */
export function resetContentCache(): void {
  entries.clear();
  scopeMemo = null;
  tokenMemo = null;
  localGeneration = 0;
}
