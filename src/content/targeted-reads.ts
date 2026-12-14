/**
 * D1 rows_read (Dec 14, 2026): pure helpers for targeted public reads (sitemaps, feed)
 * and catalog link lookups. Kept free of path aliases so node tests can import them.
 */
import type { Sql } from "../lib/db";
import { scrubCitations } from "../lib/citation-scrub.ts";

/**
 * Link/media lookups for a whole catalog used to go out as 50-id IN (...) chunks. D1
 * bills each chunk for its IN list plus the index rows (measured on production: 7 topic
 * chunks ~1,750 rows vs one table scan 1,067; 7 tag chunks ~350 rows on an empty table
 * vs 1; 7 media chunks ~700 vs 359). From this many ids one scan of the small table,
 * filtered here, is cheaper; fewer ids keep the batched IN lookups. Same rows, same
 * per-article order.
 */
export const FULL_SCAN_MIN_IDS = 100;

export async function linkRows<T extends Record<string, unknown>>(
  sql: Sql,
  ids: string[],
  key: keyof T & string,
  inQuery: (placeholders: string) => string,
  scanQuery: string,
): Promise<T[]> {
  if (ids.length === 0) return [];
  if (ids.length >= FULL_SCAN_MIN_IDS) {
    const wanted = new Set(ids);
    return (await sql.query<T>(scanQuery)).filter((row) => wanted.has(String(row[key])));
  }
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += 50) chunks.push(ids.slice(start, start + 50));
  const perChunk = await Promise.all(
    chunks.map((chunk) => sql.query<T>(inQuery(chunk.map((_, index) => `$${index + 1}`).join(", ")), chunk)),
  );
  return perChunk.flat();
}

export type SitemapRow = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  status?: string;
  published_at: string | null;
  updated_at: string;
  category_id?: string;
  cover_media_id: string | null;
  article_type?: string | null;
  author_name?: string | null;
};

export type SitemapArticle = {
  id: string;
  slug: string;
  articleType?: "special";
  title: string;
  excerpt: string;
  publishedAt: string | null;
  updatedAt: string;
  topicIds: string[];
  coverMediaId: string | null;
  authorName: string | null;
};

/** Same as repository iso(): ISO string, or the raw text when unparsable. */
function isoDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function newestFirst(a: { publishedAt: string | null }, b: { publishedAt: string | null }): number {
  return Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? "");
}

/** Catalog row order: updated_at desc, as `order by updated_at desc` returns it. */
export function byUpdatedDesc(a: SitemapRow, b: SitemapRow): number {
  return a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0;
}

/**
 * Rows (already in updated_at desc order) -> published articles in published() order:
 * status published with a publish date, stable sort newest first. `topics` (article id ->
 * linked topic ids in insertion order) or null to leave topics empty; the primary topic
 * always leads, as in the catalog.
 */
export function sitemapArticlesFrom(rows: SitemapRow[], topics: Map<string, string[]> | null): SitemapArticle[] {
  return rows
    .map((row) => ({ row, publishedAt: isoDate(row.published_at) }))
    .filter(({ row, publishedAt }) => (row.status ?? "published") === "published" && publishedAt)
    .sort(newestFirst)
    .map(({ row, publishedAt }) => {
      let topicIds: string[] = [];
      if (topics) {
        topicIds = topics.get(row.id) ?? [];
        if (row.category_id) {
          if (!topicIds.length) topicIds = [row.category_id];
          if (topicIds[0] !== row.category_id) topicIds = [row.category_id, ...topicIds.filter((id) => id !== row.category_id)];
        }
      }
      return {
        id: row.id,
        slug: row.slug,
        ...(row.article_type === "special" ? { articleType: "special" as const } : {}),
        title: scrubCitations(row.title),
        excerpt: scrubCitations(row.excerpt),
        publishedAt,
        updatedAt: isoDate(row.updated_at) ?? new Date(0).toISOString(),
        topicIds,
        coverMediaId: row.cover_media_id,
        authorName: row.author_name?.trim() || null,
      };
    });
}

/**
 * D1 rows_read (Dec 14, 2026): public pages no longer read the whole media table per
 * cold catalog load. Cover facts are fetched for the covers a payload actually shows
 * and written onto exactly the fields the full catalog used to fill:
 * - Article objects: `coverAlt` (alt or null); `coverImage` added only when present;
 * - cards (own `coverImage` key, see toCard): `coverImage` = image or null.
 * Holders are objects with own `coverMediaId` and `coverAlt` keys. Article bodies
 * (`blocks`) and site config (`site`) are not walked.
 */
export type CoverMeta = { alt: string | null; image: import("./types.ts").CoverImage | null };

const SKIP_KEYS = new Set(["blocks", "site"]);

function walk(value: unknown, visit: (holder: Record<string, unknown>) => void, seen: Set<object>): void {
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit, seen);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, "coverMediaId") && Object.prototype.hasOwnProperty.call(obj, "coverAlt")) visit(obj);
  for (const [key, child] of Object.entries(obj)) {
    if (!SKIP_KEYS.has(key) && child && typeof child === "object") walk(child, visit, seen);
  }
}

/** Distinct cover media ids shown anywhere in a payload. */
export function coverIdsIn(value: unknown): string[] {
  const ids = new Set<string>();
  walk(value, (h) => {
    if (typeof h.coverMediaId === "string" && h.coverMediaId) ids.add(h.coverMediaId);
  }, new Set());
  return [...ids];
}

/** Fills cover fields in place (idempotent; values depend only on the media row). */
export function applyCovers<T>(value: T, covers: Map<string, CoverMeta | null>): T {
  walk(value, (h) => {
    const id = typeof h.coverMediaId === "string" && h.coverMediaId ? h.coverMediaId : null;
    if (!id) return;
    const meta = covers.get(id) ?? null;
    h.coverAlt = meta?.alt ?? null;
    if (Object.prototype.hasOwnProperty.call(h, "coverImage")) h.coverImage = meta?.image ?? null;
    else if (meta?.image) h.coverImage = meta.image;
  }, new Set());
  return value;
}
