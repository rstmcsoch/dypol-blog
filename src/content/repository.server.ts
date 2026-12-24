const randomUUID = () => crypto.randomUUID();
import { articles as seedArticles } from "./articles";
import { readingMinutes, type ArticleMeta } from "./present";
import { MediaBindingError, mediaVersion, openMediaStore } from "./media-store.server";
import { site } from "./site";
import { categories as seedCategories, tags as seedTags } from "./taxonomy";
import { tickerEntries } from "./ticker";
import { STANDARD_PAGES, standardPage } from "./pages-seed";
import { related as relatedArticles, resolveBlocks } from "./blocks";
import type { Article, ArticleBlock, Category, CoverImage, PublicationStatus, SiteConfig, Tag } from "./types";
import { articlePath } from "./types";
import { applyCovers, byUpdatedDesc, coverIdsIn, linkRows, sitemapArticlesFrom, type CoverMeta, type SitemapArticle, type SitemapRow } from "./targeted-reads.ts";
import { blockPlainText, blocksPlainText } from "./block-text.ts";
import { stripCreditsAndSources } from "../lib/automation/body.ts";
import { inlinePlain } from "../lib/inline-markdown.ts";
import { scrubCitations, scrubCitationsDeep } from "../lib/citation-scrub.ts";
import {
  articleWriteSchema,
  categoryWriteSchema,
  decodeImage,
  mediaWriteSchema,
  normalizeSite,
  parseSite,
  publishProblems,
  slugify,
  tagWriteSchema,
  type ArticleWrite,
} from "./validate";
import { getSql, withTransaction, type Sql } from "@/lib/db";
import { cachedRead } from "@/lib/content-cache.server";
import { safeColor } from "@/lib/dominant-color";
import { REVISION_KEEP, buildRestoreInput, mergeActivityFeed, sanitizeNotFoundPath, type RevisionSnapshot } from "../lib/admin-followup.ts";
import { MANUAL_ADMIN, sourceColumns, sourceFromRow, type ArticleProvenance, type PublishSource } from "@/lib/publish-source";
import { assertAiCanAccess, assertAiPatchAllowed, type AiActor, type AiEditAction } from "@/lib/automation/ai-edit";
import { cutoffFor, filterOldArticles, type OldArticleQuery } from "@/lib/old-articles";

export class ContentError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "ContentError";
    this.status = status;
  }
}

type ArticleRow = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  status: PublicationStatus;
  published_at: string | Date | null;
  updated_at: string | Date;
  category_id: string;
  motif: Article["motif"];
  featured: boolean | number;
  seo_title: string | null;
  seo_description: string | null;
  cover_media_id: string | null;
  scheduled_at?: string | null;
  corrections?: string | null;
  author_name?: string | null;
  blocks: ArticleBlock[] | string;
};

// A plain flag, not a shared promise: workerd hangs requests that await a
// promise created by another request. Seeding is idempotent (insert or ignore).
let seeded = false;

export async function ensureContent(): Promise<void> {
  if (seeded) return;
  const { writesAllowed } = await import("@/lib/write-guard.server");
  if (!(await writesAllowed())) return;
  await seedIfEmpty();
  seeded = true;
}

async function seedIfEmpty(): Promise<void> {
  await withTransaction(async (sql) => {
    // Existence only: `limit 1` reads 1 row instead of counting every article (D1 rows_read).
    const existing = await sql<{ n: number }>`select 1 as n from articles limit 1`;
    if (existing.length > 0) {
      const settings = await sql`select id from site_settings where id = 'site'`;
      if (settings.length === 0) {
        await sql`insert or ignore into site_settings (id, data) values ('site', ${JSON.stringify(site)}::jsonb)`;
      }
      return;
    }
    for (const category of seedCategories) {
      await sql`insert or ignore into categories (id, slug, label, description) values (${category.id}, ${category.slug}, ${category.label}, ${category.description})`;
    }
    for (const tag of seedTags) {
      await sql`insert or ignore into tags (id, slug, label) values (${tag.id}, ${tag.slug}, ${tag.label})`;
    }
    for (const article of seedArticles) {
      await sql`insert or ignore into articles (
        id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
        seo_title, seo_description, cover_media_id, blocks
      ) values (
        ${article.id}, ${article.slug}, ${article.title}, ${article.excerpt}, ${article.status},
        ${article.publishedAt}, ${article.updatedAt}, ${article.categoryId}, ${article.motif},
        ${article.featured}, ${article.seoTitle ?? null}, ${article.seoDescription ?? null},
        ${article.coverMediaId ?? null}, ${JSON.stringify(article.blocks)}::jsonb
      )`;
      for (const tagId of article.tagIds) {
        await sql`insert or ignore into article_tags (article_id, tag_id) values (${article.id}, ${tagId})`;
      }
      for (const topicId of article.topicIds) {
        await sql`insert or ignore into article_topics (article_id, category_id) values (${article.id}, ${topicId})`.catch(() => undefined);
      }
    }
    await sql`insert or ignore into site_settings (id, data) values ('site', ${JSON.stringify(site)}::jsonb)`;
  });
}

function iso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function mapArticle(row: ArticleRow, tagIds: string[], topicIds: string[], coverAlt: string | null = null): Article {
  const blocks = scrubCitationsDeep(typeof row.blocks === "string" ? (JSON.parse(row.blocks) as ArticleBlock[]) : row.blocks);
  return {
    id: row.id,
    slug: row.slug,
    title: scrubCitations(row.title),
    excerpt: scrubCitations(row.excerpt),
    status: row.status,
    publishedAt: iso(row.published_at),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    categoryId: row.category_id,
    topicIds: topicIds.length ? topicIds : [row.category_id],
    tagIds,
    motif: row.motif,
    featured: Boolean(row.featured),
    seoTitle: row.seo_title ?? undefined,
    seoDescription: row.seo_description ?? undefined,
    coverMediaId: row.cover_media_id,
    scheduledAt: iso(row.scheduled_at ?? null),
    corrections: row.corrections ?? null,
    authorName: row.author_name?.trim() || null,
    coverAlt,
    blocks,
  };
}

async function tagMap(sql: Sql, ids: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  // D1/SQLite accepts at most 100 bound variables per statement, so a
  // growing archive must be read in chunks (this broke get_blog_settings
  // and article lists once the article count passed 100).
  // Scan order matches the IN lookups (primary-key index: article_id, tag_id).
  const links = await linkRows<{ article_id: string; tag_id: string }>(
    sql,
    ids,
    "article_id",
    (placeholders) => `select article_id, tag_id from article_tags where article_id in (${placeholders})`,
    "select article_id, tag_id from article_tags order by article_id, tag_id",
  );
  for (const link of links) {
    const list = map.get(link.article_id) ?? [];
    list.push(link.tag_id);
    map.set(link.article_id, list);
  }
  return map;
}

async function topicMap(sql: Sql, ids: string[]): Promise<Map<string, string[]>> {
  // article_topics arrives with migration 0007. Until a database has it,
  // articles simply have their primary topic only.
  const map = new Map<string, string[]>();
  if (ids.length === 0) return map;
  try {
    // D1 rows_read: `order by rowid` added a temp B-tree sort that D1 bills as extra
    // rows read (measured 428 vs 264 rows for 50 ids). Fetch rowid and sort here
    // instead: same insertion order per article, index-only read.
    const links = (
      await linkRows<{ article_id: string; category_id: string; r: number }>(
        sql,
        ids,
        "article_id",
        (placeholders) => `select article_id, category_id, rowid as r from article_topics where article_id in (${placeholders})`,
        "select article_id, category_id, rowid as r from article_topics",
      )
    ).sort((a, b) => Number(a.r) - Number(b.r));
    for (const link of links) {
      const list = map.get(link.article_id) ?? [];
      list.push(link.category_id);
      map.set(link.article_id, list);
    }
  } catch {
    return map;
  }
  return map;
}

export async function sweepDueScheduled(sql: Sql): Promise<number> {
  // t68: Workers have no cron here, so due drafts are published by a
  // request-time sweep (throttled per isolate). Documented in the editor:
  // an article goes live on the first site/admin request after its time.
  const nowMs = Date.now();
  if (nowMs - lastScheduleSweep < 30_000) return 0;
  lastScheduleSweep = nowMs;
  try {
    const due = await sql<{ id: string; published_at: string | null }>`select id, published_at from articles where status = 'draft' and scheduled_at is not null and scheduled_at <= ${new Date(nowMs).toISOString()} limit 20`;
    // t173: a scheduled special only goes live when its body pointer exists (pre-0027 dbs: query fails, nothing filtered).
    const unready = new Set<string>();
    if (due.length) {
      const rows = await sql<{ id: string }>`select a.id from articles a left join special_article_state s on s.article_id = a.id where a.article_type = 'special' and s.article_id is null`.catch(() => [] as { id: string }[]);
      for (const r of rows) unready.add(r.id);
    }
    for (const row of due) {
      if (unready.has(row.id)) continue;
      const flipped = await sql<{ id: string }>`update articles set status = 'published', published_at = scheduled_at, scheduled_at = null, updated_at = ${new Date(nowMs).toISOString()} where id = ${row.id} and status = 'draft' returning id`;
      // t169: a scheduled AI draft takes its author turn when it goes live.
      if (flipped[0] && !row.published_at) await assignRotatingAuthor(row.id);
      // Only the desk can set scheduled_at, so a scheduled go-live is Manual (admin).
      if (flipped[0]) await stampArticleSource(row.id, "published", MANUAL_ADMIN);
    }
    return due.length;
  } catch {
    return 0; // pre-0010 database: scheduling simply inactive
  }
}

let lastScheduleSweep = 0;

/** t150: stored byline, else the creating automation profile's author name (null = publisher). */
export const RESOLVED_AUTHOR_SQL = `coalesce(nullif(trim(author_name), ''), (
  select case when coalesce(s.profile_id, 'default') = 'default'
    then (select nullif(trim(json_extract(d.data, '$')), '') from site_settings d where d.id = 'automation_default_author')
    else (select nullif(trim(p.author_name), '') from automation_profiles p where p.id = s.profile_id) end
  from automation_submissions s where s.article_id = articles.id order by s.created_at limit 1))`;

async function loadArticles(sql: Sql, where = "", params: unknown[] = [], options: { covers?: boolean } = {}): Promise<Article[]> {
  await sweepDueScheduled(sql);
  let rows: ArticleRow[];
  try {
    try {
      // t150: an AI article without a stored byline shows its automation profile's
      // current author name (resolved at read time, so renaming a profile updates them).
      rows = await sql.query<ArticleRow>(
        `select id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
                seo_title, seo_description, cover_media_id, scheduled_at, corrections, ${RESOLVED_AUTHOR_SQL} as author_name, blocks
         from articles ${where}`,
        params,
      );
    } catch {
     try {
      rows = await sql.query<ArticleRow>(
        `select id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
                seo_title, seo_description, cover_media_id, scheduled_at, corrections, author_name, blocks
         from articles ${where}`,
        params,
      );
     } catch {
      rows = await sql.query<ArticleRow>(
        `select id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
                seo_title, seo_description, cover_media_id, scheduled_at, corrections, blocks
         from articles ${where}`,
        params,
      );
     }
    }
  } catch {
    rows = await sql.query<ArticleRow>(
      `select id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
              seo_title, seo_description, cover_media_id, blocks
       from articles ${where}`,
      params,
    );
  }
  const ids = rows.map((row) => row.id);
  // Independent lookups run together: each D1 round-trip is a network hop,
  // so serial awaits were the article page's main server-side cost (t56).
  // Public pages skip covers here (options.covers === false) and fill only the covers a
  // payload shows (withCovers), instead of reading the whole media table per cold load.
  const [tags, topics, covers, specials] = await Promise.all([
    tagMap(sql, ids),
    topicMap(sql, ids),
    options.covers === false ? Promise.resolve(new Map<string, CoverMeta>()) : coverMetaMap(sql, rows),
    specialMap(sql, ids.length),
  ]);
  return rows.map((row) => {
    const cover = row.cover_media_id ? covers.get(row.cover_media_id) : undefined;
    const article = mapArticle(row, tags.get(row.id) ?? [], topics.get(row.id) ?? [], cover?.alt ?? null);
    if (cover?.image) article.coverImage = cover.image;
    const special = specials.get(row.id);
    if (special) {
      article.articleType = "special";
      article.wordCount = special.words;
      article.specialVersion = special.version;
    }
    // The primary topic always leads, even if the join table is stale.
    if (article.topicIds[0] !== article.categoryId) {
      article.topicIds = [article.categoryId, ...article.topicIds.filter((id) => id !== article.categoryId)];
    }
    return article;
  });
}

/**
 * t173: article id -> special-article facts. A separate, guarded query so the
 * main article SELECT (and every regular article) is untouched; a database
 * without migration 0027 simply has no special articles.
 */
async function specialMap(sql: Sql, count: number): Promise<Map<string, { words: number; version: number }>> {
  const map = new Map<string, { words: number; version: number }>();
  if (count === 0) return map;
  try {
    const rows = await sql.query<{ id: string; words: number | null; version: number | null }>(
      `select a.id, s.word_count as words, s.current_version as version
         from articles a left join special_article_state s on s.article_id = a.id
        where a.article_type = 'special'`,
      [],
    );
    for (const r of rows) map.set(r.id, { words: Number(r.words ?? 0), version: Number(r.version ?? 0) });
  } catch {
    /* pre-0027 database */
  }
  return map;
}

/**
 * media id -> stored alt text and served-image facts (t147: version token for
 * immutable URLs, real dimensions). Never throws (older DBs fall back to titles).
 */
async function coverMetaMap(sql: Sql, rows: ArticleRow[]): Promise<Map<string, CoverMeta>> {
  return coverMetaFor(sql, [...new Set(rows.map((r) => r.cover_media_id).filter((v): v is string => Boolean(v)))]);
}
async function coverMetaFor(sql: Sql, mediaIds: string[]): Promise<Map<string, CoverMeta>> {
  const map = new Map<string, CoverMeta>();
  if (mediaIds.length === 0) return map;
  try {
    const base = "id, alt, object_key, hero_key, thumb_key, byte_size, hero_byte_size, thumb_byte_size, width, height";
    const read = (columns: string) =>
      linkRows<MediaMetaRow>(sql, mediaIds, "id", (placeholders) => `select ${columns} from media where id in (${placeholders})`, `select ${columns} from media`);
    let found: MediaMetaRow[];
    try {
      found = await read(`${base}, dominant_color`);
    } catch {
      try {
        found = await read(base);
      } catch {
        found = await read("id, alt");
      }
    }
    for (const m of found) {
      const width = Number(m.width ?? 0);
      const height = Number(m.height ?? 0);
      map.set(m.id, {
        alt: m.alt?.trim() || null,
        image: m.object_key || m.hero_key ? { v: mediaVersion(m), w: width, h: height, c: safeColor(m.dominant_color) } : null,
      });
    }
  } catch {
    return map;
  }
  return map;
}
type MediaMetaRow = {
  id: string;
  alt: string;
  object_key?: string | null;
  hero_key?: string | null;
  thumb_key?: string | null;
  byte_size?: number | null;
  hero_byte_size?: number | null;
  thumb_byte_size?: number | null;
  width?: number | null;
  height?: number | null;
  dominant_color?: string | null;
};

function byNewest(a: Article, b: Article): number {
  return Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? "");
}

type Catalog = { articles: Article[]; categories: Category[]; tags: Tag[]; site: SiteConfig };

/**
 * Admin, preview and MCP reads. D1 rows_read: these used to reload the whole catalog
 * (every article + topic/tag/media chunk) on every call — several times per MCP tool
 * call. They now share the in-isolate catalog entry with public pages, revalidated
 * against content_version on every call with no memo (freshToken), so any content
 * write from any isolate is seen immediately; unchanged content costs one 1-row read.
 * Callers must treat the result as read-only (copy an article before changing it).
 */
async function catalog(): Promise<Catalog> {
  const sql = await getSql();
  return cachedRead("catalog", sql, loadCatalog, { expiresAt: (d) => nextScheduledMs(d.articles), freshToken: true });
}

async function loadCatalog(): Promise<Catalog> {
  await ensureContent();
  const sql = await getSql();
  // Run the independent catalog reads concurrently (see loadArticles note).
  const [articles, categories, tags, settings] = await Promise.all([
    loadArticles(sql, "order by updated_at desc"),
    sql<Category>`select id, slug, label, description from categories order by label asc`,
    sql<Tag>`select id, slug, label from tags order by label asc`,
    sql<{ data: SiteConfig | string }>`select data from site_settings where id = 'site'`,
  ]);
  const raw = settings[0]?.data;
  const normalizedSite = normalizeSite(typeof raw === "string" ? JSON.parse(raw) : raw);
  const siteConfig = normalizedSite;
  return { articles, categories, tags, site: siteConfig };
}

/**
 * D1 rows_read (Dec 14, 2026): the public read model. Same articles, topics, tags,
 * categories and site as catalog(), minus the media-table read: covers are filled per
 * payload by withCovers() for the covers actually shown, cached per catalog object
 * (a new catalog object exists after every content_version bump).
 */
async function loadPublicCatalog(): Promise<Catalog> {
  await ensureContent();
  const sql = await getSql();
  const [articles, categories, tags, settings] = await Promise.all([
    loadArticles(sql, "order by updated_at desc", [], { covers: false }),
    sql<Category>`select id, slug, label, description from categories order by label asc`,
    sql<Tag>`select id, slug, label from tags order by label asc`,
    sql<{ data: SiteConfig | string }>`select data from site_settings where id = 'site'`,
  ]);
  const raw = settings[0]?.data;
  const data: Catalog = { articles, categories, tags, site: normalizeSite(typeof raw === "string" ? JSON.parse(raw) : raw) };
  leanCatalogs.add(data);
  return data;
}

const leanCatalogs = new WeakSet<Catalog>();
const coverCache = new WeakMap<Catalog, Map<string, CoverMeta | null>>();

/** Fills cover alt/image on every article or card in `payload` (lean public catalogs only). */
async function withCovers<T>(data: Catalog, payload: T): Promise<T> {
  if (!leanCatalogs.has(data)) return payload;
  let cache = coverCache.get(data);
  if (!cache) {
    cache = new Map();
    coverCache.set(data, cache);
  }
  const missing = coverIdsIn(payload).filter((id) => !cache.has(id));
  if (missing.length) {
    const sql = await getSql();
    const found = await coverMetaFor(sql, missing);
    for (const id of missing) cache.set(id, found.get(id) ?? null);
  }
  return applyCovers(payload, cache);
}

/** Current request (TanStack Start), so concurrent loaders of one request share a cold load. */
async function requestScope(): Promise<object | undefined> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const request = getRequest() as unknown;
    return request && typeof request === "object" ? request : undefined;
  } catch {
    return undefined;
  }
}

/** Built-in content shipped with the code. Public pages fall back to it when D1 fails. */
function staticCatalog(): Awaited<ReturnType<typeof catalog>> {
  return {
    articles: seedArticles.map((article) => ({ ...article, coverMediaId: article.coverMediaId ?? null })),
    categories: seedCategories,
    tags: seedTags,
    site: normalizeSite(site),
  };
}

/** Earliest pending scheduled publish (ms), so a cached catalog expires exactly then. */
function nextScheduledMs(articles: Article[]): number | null {
  let next: number | null = null;
  for (const a of articles) {
    if (a.status !== "draft" || !a.scheduledAt) continue;
    const t = Date.parse(a.scheduledAt);
    if (Number.isFinite(t) && (next === null || t < next)) next = t;
  }
  return next;
}

/**
 * Public readers only (admin, preview and MCP call catalog() directly). t147: served
 * from the in-isolate cache, revalidated against content_version on every request.
 */
async function publicCatalog(): Promise<Awaited<ReturnType<typeof catalog>>> {
  try {
    const [sql, scope] = await Promise.all([getSql(), requestScope()]);
    return await cachedRead("publicCatalog", sql, loadPublicCatalog, { expiresAt: (d) => nextScheduledMs(d.articles), scope });
  } catch (error) {
    console.error("[content] D1 unavailable, serving built-in content.", error);
    return staticCatalog();
  }
}

function published(articles: Article[]): Article[] {
  return articles.filter((article) => article.status === "published" && article.publishedAt).sort(byNewest);
}

function categoryOf(categories: Category[], idOrSlug: string): Category | undefined {
  return categories.find((category) => category.id === idOrSlug || category.slug === idOrSlug);
}

export function metaFor(articles: Article[], publishedOrder: Article[], categories: Category[]): Record<string, ArticleMeta> {
  const meta: Record<string, ArticleMeta> = {};
  for (const article of articles) {
    const rank = publishedOrder.findIndex((item) => item.id === article.id);
    meta[article.id] = {
      rank: rank === -1 ? 0 : rank + 1,
      categoryLabel: categoryOf(categories, article.categoryId)?.label ?? "",
      topicLabels: article.topicIds.map((id) => categoryOf(categories, id)?.label ?? "").filter(Boolean),
      minutes: readingMinutes(article),
    };
  }
  return meta;
}

function needsViews(site: SiteConfig): boolean {
  const all = [...site.home.blocks, ...site.articleSidebar.blocks];
  return site.trending.source === "popular" || all.some((b) => b.enabled && (b.type === "popular" || (b.type === "ticker" && site.trending.source === "popular")));
}

/** article id -> view count. Never throws (an older database without the table just has no counts). */
/**
 * t115: "Most read" ranks the last 7 days of page views (analytics rollups) when
 * at least three stories have views this week; otherwise the all-time counter.
 * The window travels with the counts so the heading states it accurately.
 */
type WindowedViews = { views: Record<string, number>; viewsWindow?: "week" | "all" };

/** t147: view counts change constantly and need not be exact; cached 60 s per isolate. */
async function viewCountsWindowed(site: SiteConfig): Promise<WindowedViews> {
  if (!needsViews(site)) return { views: {} };
  const sql = await getSql().catch(() => null);
  if (!sql) return loadViewCounts();
  return cachedRead("views", sql, () => loadViewCounts(), { verify: false, ttlMs: 60_000, scope: await requestScope() });
}

async function loadViewCounts(): Promise<WindowedViews> {
  const sql = await getSql().catch(() => null);
  if (!sql) return { views: {} };
  try {
    const since = new Date(Date.now() + 330 * 60_000 - 6 * 86_400_000).toISOString().slice(0, 10);
    const week = await sql<{ article_id: string; views: number }>`select article_id, sum(page_views) as views from analytics_article_session where date >= ${since} group by article_id`;
    const counts = week.filter((r) => Number(r.views) > 0);
    if (counts.length >= 3) return { views: Object.fromEntries(counts.map((r) => [r.article_id, Number(r.views)])), viewsWindow: "week" };
  } catch { /* no rollups yet: fall back below */ }
  try {
    const rows = await sql<{ article_id: string; views: number }>`select article_id, views from article_views`;
    return { views: Object.fromEntries(rows.map((r) => [r.article_id, Number(r.views)])), viewsWindow: "all" };
  } catch {
    return { views: {} };
  }
}

async function viewCounts(site: SiteConfig): Promise<Record<string, number>> {
  return (await viewCountsWindowed(site)).views;
}

/** Privacy-friendly counter: one integer per article, no IPs, cookies or user data stored. */
export async function recordView(slug: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql<{ id: string }>`select id from articles where slug = ${slug} and status = 'published' limit 1`;
  const id = rows[0]?.id;
  if (!id) return false;
  const now = new Date().toISOString();
  await sql`insert into article_views (article_id, views, updated_at) values (${id}, 1, ${now})
    on conflict (article_id) do update set views = views + 1, updated_at = excluded.updated_at`;
  return true;
}

/** t164: Settings → Custom head code for public pages (cached; content_version invalidates). */
export async function publicCustomHead(): Promise<string> {
  return (await publicCatalog()).site.customHead ?? "";
}

export async function readShell() {
  const [data, pages] = await Promise.all([publicCatalog(), readPageLinks()]);
  const live = published(data.articles);
  // t91 Phase 3: the public shell must not carry automation internals.
  // Admin Settings loads the real value separately via adminSettings().
  // t96: topic counts for the menu (shortcuts hide while their topic is empty;
  // the phone menu lists the busiest topics). Small: slug, label, count only.
  const menuTopics = data.categories
    .map((c) => ({ slug: c.slug, label: c.label, count: live.filter((a) => a.topicIds.includes(c.id)).length }))
    .filter((t) => t.count > 0);
  const publicSite = {
    ...data.site,
    aiDailyPublishLimit: 0,
  };
  return { site: publicSite, trending: tickerEntries(publicSite, live, await viewCounts(publicSite)), pages, menuTopics, storyCount: live.length };
}

// ---------- pages (t52: standard reader-facing pages, admin-only CMS) -----
type PageRow = { slug: string; title: string; body: string; status: string; updated_at: string };

async function dbPages(): Promise<(PageRow & { id: string })[] | null> {
  try {
    const sql = await getSql();
    return await sql.query<PageRow & { id: string }>("select id,slug,title,body,status,updated_at from pages order by slug");
  } catch {
    return null; // pre-0008 database or no binding: built-in defaults below
  }
}

/** Published page by slug. D1 when available; built-in defaults otherwise. */
/** t147: reader-facing page reads go through the content cache; admin reads stay fresh. */
async function publicPages(): Promise<(PageRow & { id: string })[] | null> {
  const sql = await getSql().catch(() => null);
  return sql ? cachedRead("pages", sql, dbPages) : dbPages();
}

export async function readPage(slug: string): Promise<PageRow | null> {
  const rows = await publicPages();
  if (rows) {
    const row = rows.find((r) => r.slug === slug);
    if (!row || row.status !== "published") return null;
    // The publication name is a fixed brand, independent of legacy saved page copy.
    return {
      ...row,
      title: row.title.replaceAll("DYPOL Blog", "DYPOL BLOG"),
      body: row.body.replaceAll("DYPOL Blog", "DYPOL BLOG"),
    };
  }
  const seed = standardPage(slug);
  return seed ? { slug: seed.slug, title: seed.title, body: seed.body, status: "published", updated_at: "2026-10-18T00:00:00.000Z" } : null;
}

/** Footer links: published pages, standard pages first in reading order. */
export async function readPageLinks(): Promise<{ slug: string; title: string; updatedAt?: string }[]> {
  const rows = await publicPages();
  const publishedRows = rows ? rows.filter((r) => r.status === "published") : STANDARD_PAGES.map((p) => ({ slug: p.slug, title: p.title, updated_at: "2026-10-18T00:00:00.000Z" }));
  const order = new Map(STANDARD_PAGES.map((p, i) => [p.slug, i]));
  return [...publishedRows]
    .sort((a, b) => (order.get(a.slug) ?? 99) - (order.get(b.slug) ?? 99) || a.title.localeCompare(b.title))
    .map((r) => ({ slug: r.slug, title: r.title, updatedAt: (r as { updated_at?: string }).updated_at }));
}

export async function adminListPages() {
  const rows = await dbPages();
  if (!rows) throw new Error("The pages table is missing. Apply migration 0008 first.");
  return rows.map((row) => ({
    ...row,
    title: row.title.replaceAll("DYPOL Blog", "DYPOL BLOG"),
    body: row.body.replaceAll("DYPOL Blog", "DYPOL BLOG"),
    standard: STANDARD_PAGES.some((p) => p.slug === row.slug),
  }));
}

export async function adminSavePage(input: import("@/lib/pages").PageWrite & { actor: string }) {
  let sql;
  try {
    sql = await getSql();
  } catch {
    throw new Error("The pages store needs the database. Apply migration 0008 first.");
  }
  const now = new Date().toISOString();
  const id = input.id && input.id.trim() ? input.id.trim() : input.slug;
  try {
    if (input.id) {
      await sql.query("update pages set slug=$1, title=$2, body=$3, status=$4, updated_at=$5 where id=$6", [input.slug, input.title, input.body, input.status, now, input.id]);
    } else {
      await sql.query("insert into pages (id,slug,title,body,status,updated_at) values ($1,$2,$3,$4,$5,$6)", [id, input.slug, input.title, input.body, input.status, now]);
    }
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new Error(`A page with slug "${input.slug}" already exists.`);
    throw new Error("Could not save the page. If this is a fresh database, apply migration 0008 first.");
  }
  return { id, slug: input.slug, updatedAt: now };
}

export async function adminDeletePage(input: { id: string; actor: string }) {
  const sql = await getSql();
  await sql.query("delete from pages where id=$1", [input.id]);
  return { ok: true as const };
}

export async function readHome(draftSite?: SiteConfig) {
  const data = await publicCatalog();
  const site = draftSite ?? { ...data.site, aiDailyPublishLimit: 0 };
  const live = published(data.articles);
  const blocks = resolveBlocks(site.home.blocks, { site, live, categories: data.categories, tags: data.tags, ...(await viewCountsWindowed(site)) }, "home");
  return { blocks: await withCovers(data, blocks), empty: live.length === 0, site };
}

/** t115: public listings are paged, 12 per page; null = page out of range (404). */
export const PAGE_SIZE = 12;
function paginate<T>(list: T[], page: number) {
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (!Number.isInteger(page) || page < 1 || page > pages) return null;
  const start = (page - 1) * PAGE_SIZE;
  return { items: list.slice(start, start + PAGE_SIZE), page, pages, total: list.length, start };
}

export async function readIndex(page = 1) {
  const data = await publicCatalog();
  const live = published(data.articles);
  const p = paginate(live, page);
  if (!p) return null;
  return { site: data.site, articles: await withCovers(data, p.items), meta: metaFor(p.items, live, data.categories), page: p.page, pages: p.pages, total: p.total, start: p.start };
}

export async function readTopics() {
  const data = await publicCatalog();
  const live = published(data.articles);
  return {
    site: data.site,
    // t115: topics with no published stories are hidden everywhere.
    topics: data.categories
      .map((category) => ({
        category,
        count: live.filter((article) => article.topicIds.includes(category.id)).length,
      }))
      .filter((t) => t.count > 0),
  };
}

export async function readTopic(slug: string, page = 1) {
  const data = await publicCatalog();
  const category = categoryOf(data.categories, slug);
  if (!category) return null;
  const live = published(data.articles).filter((article) => article.topicIds.includes(category.id));
  const all = published(data.articles);
  const p = paginate(live, page);
  if (!p) return null;
  return { site: data.site, category, articles: await withCovers(data, p.items), meta: metaFor(p.items, all, data.categories), page: p.page, pages: p.pages, total: p.total, start: p.start };
}

export async function readArticle(slug: string) {
  const data = await publicCatalog();
  const live = published(data.articles);
  const article = live.find((item) => item.slug === slug && item.articleType !== "special");
  if (!article) return null;
  return withCovers(data, await articlePayload(data, article, live));
}

/** t173: true when a published special article owns this slug (/articles/:slug answers 301 -> /special/:slug). */
export async function isPublishedSpecialSlug(slug: string): Promise<boolean> {
  const data = await publicCatalog();
  return published(data.articles).some((a) => a.slug === slug && a.articleType === "special");
}

/** t173: public special article page payload (same related/sidebar logic as normal articles, plus related specials). */
export async function readSpecialPayload(slug: string) {
  const data = await publicCatalog();
  const live = published(data.articles);
  const article = live.find((item) => item.slug === slug && item.articleType === "special");
  if (!article) return null;
  return withCovers(data, { ...(await articlePayload(data, article, live)), relatedSpecial: relatedSpecials(article, live) });
}

/** t173: admin preview of a special in any status (uncached catalog). */
export async function readSpecialPreviewPayload(id: string) {
  const data = await catalog();
  const article = data.articles.find((item) => item.id === id && item.articleType === "special");
  if (!article) return null;
  const live = published(data.articles);
  return { ...(await articlePayload(data, article, live)), relatedSpecial: relatedSpecials(article, live) };
}

function relatedSpecials(article: Article, live: Article[]) {
  const specials = live.filter((a) => a.articleType === "special" && a.id !== article.id);
  const shares = (a: Article) => a.topicIds.filter((id) => article.topicIds.includes(id)).length + a.tagIds.filter((id) => article.tagIds.includes(id)).length * 0.5;
  return [...specials].sort((a, b) => shares(b) - shares(a) || byNewest(a, b)).slice(0, 4)
    .map((a) => ({ id: a.id, slug: a.slug, title: a.title, excerpt: a.excerpt, publishedAt: a.publishedAt, coverMediaId: a.coverMediaId ?? null, coverAlt: a.coverAlt ?? null, wordCount: a.wordCount ?? 0 }));
}

/** t173: /special/ archive, newest first, 12 per page; optional topic filter. */
export async function readSpecialArchive(page = 1, topic?: string) {
  const data = await publicCatalog();
  const all = published(data.articles);
  const category = topic ? categoryOf(data.categories, topic) : undefined;
  const specials = all.filter((a) => a.articleType === "special" && (!category || a.topicIds.includes(category.id)));
  const p = paginate(specials, page);
  if (!p) return null;
  const allSpecials = all.filter((a) => a.articleType === "special");
  const topics = data.categories
    .map((c) => ({ id: c.id, slug: c.slug, label: c.label, count: allSpecials.filter((a) => a.topicIds.includes(c.id)).length }))
    .filter((t) => t.count > 0);
  return { site: { ...data.site, aiDailyPublishLimit: 0 }, articles: await withCovers(data, p.items), meta: metaFor(p.items, all, data.categories), page: p.page, pages: p.pages, total: p.total, start: p.start, topics, topic: category ?? null };
}

// ---------- redirects (t115): old slug -> new slug, served as 301 ----------
let redirectsReady = false;
async function ensureRedirects(sql: Sql): Promise<void> {
  if (redirectsReady) return;
  await sql`create table if not exists redirects (from_slug text primary key, to_slug text not null, created_at text not null)`;
  redirectsReady = true;
}

/** Follows the redirect table (at most 5 hops) to a live slug, or null. */
export async function resolveRedirect(slug: string): Promise<string | null> {
  try {
    const sql = await getSql();
    await ensureRedirects(sql);
    let current = slug;
    for (let hop = 0; hop < 5; hop++) {
      const rows = await sql<{ to_slug: string }>`select to_slug from redirects where from_slug = ${current} limit 1`;
      const next = rows[0]?.to_slug;
      if (!next || next === current) break;
      current = next;
    }
    return current === slug ? null : current;
  } catch {
    return null;
  }
}

/** Records old -> new (and repoints older chains), so a renamed slug keeps working. */
export async function addRedirect(sql: Sql, fromSlug: string, toSlug: string): Promise<void> {
  if (!fromSlug || !toSlug || fromSlug === toSlug) return;
  await ensureRedirects(sql);
  const now = new Date().toISOString();
  await sql`delete from redirects where from_slug = ${toSlug}`;
  await sql`update redirects set to_slug = ${toSlug} where to_slug = ${fromSlug}`;
  await sql`insert into redirects (from_slug, to_slug, created_at) values (${fromSlug}, ${toSlug}, ${now})
    on conflict (from_slug) do update set to_slug = excluded.to_slug, created_at = excluded.created_at`;
}

export async function readPreview(id: string) {
  const data = await catalog();
  const article = data.articles.find((item) => item.id === id);
  if (!article) return null;
  const live = published(data.articles);
  return articlePayload(data, article, live);
}

async function articlePayload(
  data: Awaited<ReturnType<typeof catalog>>,
  article: Article,
  live: Article[],
) {
  const index = live.findIndex((item) => item.id === article.id);
  // t115: one "already shown" set for the whole article page: the story itself,
  // then the sidebar sections, then Newer/Older, then Continue. No story repeats.
  const used = new Set<string>([article.id]);
  const sidebar = data.site.articleSidebar.enabled
    ? resolveBlocks(data.site.articleSidebar.blocks, { site: data.site, live, categories: data.categories, tags: data.tags, ...(await viewCountsWindowed(data.site)), current: article, used }, "sidebar")
    : [];
  // t115: "Related" at the end of the body: 2–3 stories sharing a topic.
  const sharesTopic = (a: Article) => a.topicIds.some((id) => article.topicIds.includes(id));
  let inlineRelated = relatedArticles(article, live).filter((a) => !used.has(a.id) && sharesTopic(a)).slice(0, 3);
  if (inlineRelated.length < 2) inlineRelated = [];
  for (const a of inlineRelated) used.add(a.id);
  const newer = index > 0 ? live.slice(0, index).reverse().find((a) => !used.has(a.id)) : undefined;
  if (newer) used.add(newer.id);
  const older = index >= 0 ? live.slice(index + 1).find((a) => !used.has(a.id)) : undefined;
  if (older) used.add(older.id);
  const related = relatedArticles(article, live).filter((a) => !used.has(a.id)).slice(0, 3);
  for (const a of related) used.add(a.id);
  return {
    article,
    category: categoryOf(data.categories, article.categoryId) ?? null,
    topics: article.topicIds
      .map((id) => categoryOf(data.categories, id))
      .filter((category): category is Category => Boolean(category)),
    tags: article.tagIds
      .map((id) => data.tags.find((tag) => tag.id === id))
      .filter((tag): tag is Tag => Boolean(tag)),
    related,
    site: { ...data.site, aiDailyPublishLimit: 0 },
    neighbors: { newer, older },
    inlineRelated: inlineRelated.map((a) => ({ id: a.id, slug: a.slug, title: a.title, publishedAt: a.publishedAt })),
    rank: index === -1 ? 0 : index + 1,
    sidebar,
    meta: metaFor(related, live, data.categories),
  };
}

/**
 * D1 rows_read (Dec 14, 2026): sitemaps and the RSS feed read only the article columns
 * they print (no blocks, tags or media) instead of the whole cached catalog, which a
 * cold isolate had to rebuild for every crawler hit. Ordering and fields match the
 * catalog path exactly: rows in updated_at desc order, then published() (stable sort
 * by published date, newest first); topics primary-first in insertion order.
 */
const SITEMAP_COLUMNS = "id, slug, title, excerpt, status, published_at, updated_at, category_id, cover_media_id";

async function sitemapRows(sql: Sql, tail: string, params: unknown[]): Promise<SitemapRow[]> {
  try {
    return await sql.query<SitemapRow>(`select ${SITEMAP_COLUMNS}, article_type, ${RESOLVED_AUTHOR_SQL} as author_name from articles ${tail}`, params);
  } catch {
    try {
      return await sql.query<SitemapRow>(`select ${SITEMAP_COLUMNS}, author_name from articles ${tail}`, params);
    } catch {
      return await sql.query<SitemapRow>(`select ${SITEMAP_COLUMNS} from articles ${tail}`, params);
    }
  }
}

/** Published rows -> sitemap articles in published() order (topics filled when `withTopics`). */
async function toSitemapArticles(sql: Sql, rows: SitemapRow[], withTopics: boolean): Promise<SitemapArticle[]> {
  const live = sitemapArticlesFrom(rows, null);
  return withTopics ? sitemapArticlesFrom(rows, await topicMap(sql, live.map((a) => a.id))) : live;
}

async function sitemapSql(): Promise<Sql> {
  await ensureContent();
  const sql = await getSql();
  await sweepDueScheduled(sql);
  return sql;
}

function sitemapEntry(article: SitemapArticle, labelOf: Map<string, string>) {
  return {
    slug: article.slug,
    path: articlePath(article),
    lastmod: article.updatedAt,
    publishedAt: article.publishedAt,
    updatedAt: article.updatedAt,
    title: article.title,
    excerpt: article.excerpt,
    topics: article.topicIds.map((id) => labelOf.get(id) ?? "").filter(Boolean),
    coverMediaId: article.coverMediaId ?? null,
    authorName: article.authorName ?? null,
  };
}

async function topicLabels(sql: Sql): Promise<Category[]> {
  return sql<Category>`select id, slug, label, description from categories order by label asc`;
}

export async function readSitemap() {
  const sql = await sitemapSql();
  // All articles via the updated_at index (measured 384 rows) beats a status filter
  // that needs a sorted temp table (702 rows); drafts are filtered out here.
  const [rows, categories, pageLinks] = await Promise.all([sitemapRows(sql, "order by updated_at desc", []), topicLabels(sql), readPageLinks()]);
  const live = await toSitemapArticles(sql, rows, true);
  const labelOf = new Map(categories.map((c) => [c.id, c.label]));
  return {
    pages: pageLinks.map((p) => ({ slug: p.slug, lastmod: p.updatedAt ?? null })),
    articles: live.map((article) => sitemapEntry(article, labelOf)),
    topics: categories.map((category) => {
      const inTopic = live.filter((a) => a.topicIds.includes(category.id));
      const lastmod = inTopic.reduce<string | null>((max, a) => (max && max > a.updatedAt ? max : a.updatedAt), null);
      return { slug: category.slug, lastmod, count: inTopic.length };
    }),
  };
}

/**
 * RSS: the newest `limit` published articles (same entries as readSitemap().articles.slice(0, limit)).
 * Candidates come from the (status, published_at) index with headroom, then the exact
 * published() order is applied here.
 */
export async function readLatestSitemapArticles(limit = 20) {
  const sql = await sitemapSql();
  const rows = await sitemapRows(sql, "where status = 'published' and published_at is not null order by published_at desc limit $1", [limit * 3]);
  rows.sort(byUpdatedDesc);
  const newest = (await toSitemapArticles(sql, rows, false)).slice(0, limit);
  const [withTopics, categories] = await Promise.all([toSitemapArticles(sql, rows.filter((r) => newest.some((n) => n.id === r.id)), true), topicLabels(sql)]);
  const labelOf = new Map(categories.map((c) => [c.id, c.label]));
  return withTopics.map((article) => sitemapEntry(article, labelOf));
}

/** Google News sitemap: only articles published in its 48 h window (1 h headroom; the XML builder applies the exact cut). */
export async function readNewsSitemapArticles(now = Date.now()) {
  const sql = await sitemapSql();
  const since = new Date(now - 49 * 3600 * 1000).toISOString();
  const rows = await sitemapRows(sql, "where status = 'published' and published_at is not null and published_at >= $1 order by updated_at desc", [since]);
  const labelOf = new Map<string, string>();
  return (await toSitemapArticles(sql, rows, false)).map((article) => sitemapEntry(article, labelOf));
}

function articleBodyText(article: Article): string {
  return stripCreditsAndSources(article.blocks)
    .map((b) => (b.type === "code" ? b.code : inlinePlain(blockPlainText(b))))
    .filter((x) => x.trim())
    .join("\n\n");
}

/** Latest published articles for the RSS feed (newest first). */
export async function readFeed(limit = 20) {
  const data = await publicCatalog();
  const labelOf = new Map(data.categories.map((c) => [c.id, c.label]));
  const entries = published(data.articles)
    .slice(0, limit)
    .map((article) => ({
      slug: article.slug,
      path: articlePath(article),
      title: article.title,
      excerpt: article.excerpt,
      description: article.seoDescription ?? article.excerpt,
      publishedAt: article.publishedAt,
      updatedAt: article.updatedAt,
      topics: article.topicIds.map((id) => labelOf.get(id) ?? "").filter(Boolean),
      coverMediaId: article.coverMediaId ?? null,
      coverAlt: article.coverAlt ?? null,
      bodyText: articleBodyText(article),
    }));
  return withCovers(data, entries);
}

export type ArticleSummary = {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  status: PublicationStatus;
  publishedAt: string | null;
  updatedAt: string;
  categoryId: string;
  categoryLabel: string;
  topicIds: string[];
  tagIds: string[];
  featured: boolean;
  hasCover: boolean;
  aiEditAllowed: boolean;
  authorName: string | null;
  views: number;
  words: number;
  scheduledAt: string | null;
  /** t72: draft flagged topic_review by the automation signal check. */
  topicReview?: boolean;
  /** t173: "special" for long-form special articles; absent = regular. */
  articleType?: "special";
};

export async function adminOverview() {
  const data = await catalog();
  const counts = {
    published: data.articles.filter((article) => article.status === "published").length,
    draft: data.articles.filter((article) => article.status === "draft").length,
    unpublished: data.articles.filter((article) => article.status === "unpublished").length,
    scheduled: data.articles.filter((article) => article.status === "draft" && article.scheduledAt).length,
    topics: data.categories.length,
    tags: data.tags.length,
  };
  // Independent reads run in parallel instead of one D1/R2 round trip after another.
  const [media, views, runs] = await Promise.all([
    openMediaStore()
      .catch((error: unknown) => {
        if (error instanceof MediaBindingError) return null;
        throw error;
      })
      .then((library) => (library ? library.stats() : { files: 0, bytes: 0 })),
    viewCounts(data.site).catch(() => ({}) as Record<string, number>),
    import("./automation.server")
      .then(({ recentRuns: loadRuns }) => loadRuns(6))
      .catch(() => []),
  ]);
  const totalViews = Object.values(views).reduce((sum, n) => sum + n, 0);
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const publishedThisWeek = data.articles.filter((a) => a.status === "published" && a.publishedAt && Date.parse(a.publishedAt) >= weekAgo).length;
  const topArticles = data.articles
    .filter((a) => a.status === "published")
    .map((article) => summarize(article, data.categories, new Set(), views[article.id] ?? 0))
    .sort((a, b) => b.views - a.views)
    .slice(0, 5);
  const recent = [...data.articles]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 6)
    .map((article) => summarize(article, data.categories, new Set(), views[article.id] ?? 0));
  const attention = data.articles
    .filter((article) => article.status !== "published")
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 6)
    .map((article) => summarize(article, data.categories, new Set(), views[article.id] ?? 0));
  const recentRuns: { id: string; tool: string; outcome: string; createdAt: string; profileId: string }[] = runs.map((r) => ({
    id: r.id,
    tool: r.tool,
    outcome: r.outcome,
    createdAt: r.createdAt,
    profileId: r.profileId,
  }));
  return {
    counts,
    media: { files: media.files, bytes: media.bytes },
    totalViews,
    publishedThisWeek,
    topArticles,
    recent,
    attention,
    recentRuns,
  };
}

/** Site health snapshot + settings backup payload (t68). */
export async function siteHealth() {
  const data = await catalog();
  const library = await openMediaStore().catch((error: unknown) => {
    if (error instanceof MediaBindingError) return null;
    throw error;
  });
  const storage = library ? await library.storageStats() : { files: 0, storedBytes: 0, originalBytes: 0, variantBytes: 0 };
  const mediaItems = library ? await library.list() : [];
  const usedMedia = new Set<string>();
  for (const a of data.articles) if (a.coverMediaId) usedMedia.add(a.coverMediaId);
  if (data.site.logoMediaId) usedMedia.add(data.site.logoMediaId);
  if (data.site.faviconMediaId) usedMedia.add(data.site.faviconMediaId);
  const orphanMedia = mediaItems.filter((m) => !usedMedia.has(m.id)).length;
  const views = await viewCounts(data.site).catch(() => ({}) as Record<string, number>);
  let lastAutomationRun: string | null = null;
  try {
    const { recentRuns } = await import("./automation.server");
    lastAutomationRun = (await recentRuns(1))[0]?.createdAt ?? null;
  } catch {
    lastAutomationRun = null;
  }
  const { readAutomationSettings } = await import("./automation.server");
  return {
    counts: {
      published: data.articles.filter((a) => a.status === "published").length,
      draft: data.articles.filter((a) => a.status === "draft").length,
      unpublished: data.articles.filter((a) => a.status === "unpublished").length,
      scheduled: data.articles.filter((a) => a.status === "draft" && a.scheduledAt).length,
      topics: data.categories.length,
      tags: data.tags.length,
      mediaFiles: storage.files,
      orphanMedia,
    },
    storage,
    totalViews: Object.values(views).reduce((sum, n) => sum + n, 0),
    lastAutomationRun,
    backup: { site: data.site, automation: await readAutomationSettings().catch(() => null) },
  };
}

export function articleWordCount(article: Article): number {
  const text = blocksPlainText(article.blocks);
  return text.split(/\s+/).filter(Boolean).length;
}

function summarize(article: Article, categories: Category[], grants: Set<string> = new Set(), views = 0): ArticleSummary {
  return {
    id: article.id,
    slug: article.slug,
    title: article.title,
    excerpt: article.excerpt,
    status: article.status,
    publishedAt: article.publishedAt,
    updatedAt: article.updatedAt,
    categoryId: article.categoryId,
    categoryLabel: categoryOf(categories, article.categoryId)?.label ?? "",
    topicIds: article.topicIds,
    tagIds: article.tagIds,
    featured: article.featured,
    hasCover: Boolean(article.coverMediaId),
    aiEditAllowed: grants.has(article.id),
    authorName: article.authorName ?? null,
    views,
    words: article.articleType === "special" ? (article.wordCount ?? 0) : articleWordCount(article),
    scheduledAt: article.scheduledAt ?? null,
    ...(article.articleType === "special" ? { articleType: "special" as const } : {}),
  };
}

export async function adminList(input: {
  q?: string;
  status?: PublicationStatus;
  categoryId?: string;
  tagId?: string;
  sort?: "updated" | "published" | "title";
  /** t173: "special" | "regular"; absent = all. */
  articleType?: "special" | "regular";
}) {
  const data = await catalog();
  const q = input.q?.trim().toLowerCase() ?? "";
  let rows = data.articles.filter((article) => {
    if (input.articleType === "special" && article.articleType !== "special") return false;
    if (input.articleType === "regular" && article.articleType === "special") return false;
    if (input.status && article.status !== input.status) return false;
    if (input.categoryId && !article.topicIds.includes(input.categoryId)) return false;
    if (input.tagId && !article.tagIds.includes(input.tagId)) return false;
    if (!q) return true;
    return article.title.toLowerCase().includes(q) || article.slug.toLowerCase().includes(q);
  });
  rows = [...rows].sort((a, b) => {
    if (input.sort === "title") return a.title.localeCompare(b.title);
    if (input.sort === "published") return Date.parse(b.publishedAt ?? "") - Date.parse(a.publishedAt ?? "");
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  });
  const grants = await aiEditGrantIds();
  const views = await viewCounts(data.site).catch(() => ({}) as Record<string, number>);
  // t72: surface the topic_review flag on drafts so rote filings are visible.
  let topicReview = new Set<string>();
  try {
    const sql = await getSql();
    const flagged = await sql<{ article_id: string }>`select article_id from automation_submissions where flags like '%topic_review%'`;
    topicReview = new Set(flagged.map((r) => r.article_id));
  } catch { /* submissions table absent on very old dbs */ }
  return {
    articles: rows.map((article) => ({ ...summarize(article, data.categories, grants, views[article.id] ?? 0), topicReview: topicReview.has(article.id) })),
    categories: data.categories,
    tags: data.tags,
  };
}

/** Clone an article as a fresh draft (t68). Views, featured flag and schedule do not carry over. */
export async function duplicateArticle(id: string): Promise<{ id: string; slug: string }> {
  const data = await catalog();
  const source = data.articles.find((a) => a.id === id);
  if (!source) throw new ContentError("That article no longer exists.", 404);
  if (source.articleType === "special") {
    const { duplicateSpecialArticle } = await import("./special.server");
    return duplicateSpecialArticle(id);
  }
  return saveArticle({
    id: null,
    title: source.title,
    slug: "",
    excerpt: source.excerpt,
    categoryId: source.categoryId,
    topicIds: source.topicIds,
    tagIds: source.tagIds,
    motif: source.motif,
    featured: false,
    seoTitle: source.seoTitle ?? "",
    seoDescription: source.seoDescription ?? "",
    coverMediaId: source.coverMediaId ?? null,
    publishedAt: null,
    scheduledAt: null,
    blocks: source.blocks,
    intent: "save",
  }, MANUAL_ADMIN);
}

export async function adminEditor(id: string | null) {
  const data = await catalog();
  const library = await openMediaStore().catch((error: unknown) => {
    if (error instanceof MediaBindingError) return null;
    throw error;
  });
  const media = library
    ? (await library.list()).map((item) => ({ id: item.id, filename: item.filename, alt: item.alt }))
    : [];
  const found = id ? (data.articles.find((item) => item.id === id) ?? null) : null;
  // Copy: the catalog is a shared cached value.
  const article = found ? { ...found, aiEditAllowed: (await aiEditGrantIds()).has(found.id) } : null;
  const provenance = article
    ? await loadArticleProvenance(article.id, { publishedAt: article.publishedAt, status: article.status })
    : { created: null, published: null, publishedAt: null, status: "draft" };
  return {
    article,
    categories: data.categories,
    tags: data.tags,
    media,
    publishedSlugs: published(data.articles).map((item) => item.slug),
    authors: await listKnownAuthors(),
    provenance,
  };
}

async function uniqueSlug(sql: Sql, base: string, ignoreId: string | null): Promise<string> {
  let slug = slugify(base);
  let n = 2;
  for (;;) {
    const rows = await sql<{ id: string }>`select id from articles where slug = ${slug}`;
    if (rows.length === 0 || rows[0]?.id === ignoreId) return slug;
    slug = `${slugify(base).slice(0, 70)}-${n}`;
    n += 1;
  }
}


/* t69 follow-up: revisions-lite, admin action log, aggregated 404 log.
   Tables come from migration 0011; ensureFollowupTables also creates them
   if missing so the app never breaks before the migration is applied. */
let followupReady = false;
export async function ensureFollowupTables(): Promise<void> {
  if (followupReady) return;
  const sql = await getSql();
  await sql`create table if not exists article_revisions (id text primary key, article_id text not null, saved_at text not null, title text not null default '', status text not null default '', snapshot text not null)`;
  await sql`create table if not exists admin_actions (id text primary key, created_at text not null, kind text not null, summary text not null)`;
  await sql`create table if not exists not_found_log (path text primary key, referrer text not null default '', hits integer not null default 1, first_seen text not null, last_seen text not null)`;
  followupReady = true;
}

type RevisionRow = { id: string; saved_at: string; title: string; status: string };

export async function listRevisions(articleId: string): Promise<Array<{ id: string; savedAt: string; title: string; status: string }>> {
  await ensureFollowupTables().catch(() => undefined);
  const sql = await getSql();
  const rows = await sql<RevisionRow>`select id, saved_at, title, status from article_revisions where article_id = ${articleId} order by saved_at desc limit ${REVISION_KEEP}`.catch(() => [] as RevisionRow[]);
  return rows.map((r) => ({ id: r.id, savedAt: r.saved_at, title: r.title, status: r.status }));
}

async function archiveRevision(sql: Sql, articleId: string): Promise<void> {
  const rows = await sql<Record<string, unknown>>`select slug, title, excerpt, status, category_id, motif, featured, seo_title, seo_description, cover_media_id, blocks, scheduled_at from articles where id = ${articleId}`;
  const row = rows[0];
  if (!row) return;
  const tagRows = await sql<{ tag_id: string }>`select tag_id from article_tags where article_id = ${articleId}`.catch(() => [] as Array<{ tag_id: string }>);
  let topicIds: string[] = [String(row.category_id ?? "")];
  try {
    const topicRows = await sql<{ category_id: string }>`select category_id from article_topics where article_id = ${articleId}`;
    if (topicRows.length) topicIds = topicRows.map((t) => t.category_id);
  } catch { /* pre-0007 db: single topic */ }
  let blocks: unknown[] = [];
  try { blocks = JSON.parse(String(row.blocks ?? "[]")) as unknown[]; } catch { blocks = []; }
  const snapshot: RevisionSnapshot = {
    v: 1,
    title: String(row.title ?? ""),
    excerpt: String(row.excerpt ?? ""),
    categoryId: String(row.category_id ?? ""),
    topicIds,
    tagIds: tagRows.map((t) => t.tag_id),
    motif: String(row.motif ?? "signal-grid"),
    featured: Boolean(row.featured),
    seoTitle: String(row.seo_title ?? ""),
    seoDescription: String(row.seo_description ?? ""),
    coverMediaId: String(row.cover_media_id ?? ""),
    blocks,
    scheduledAt: row.scheduled_at ? String(row.scheduled_at) : null,
  };
  const now = new Date().toISOString();
  await sql`insert into article_revisions (id, article_id, saved_at, title, status, snapshot) values (${randomUUID()}, ${articleId}, ${now}, ${snapshot.title}, ${String(row.status ?? "")}, ${JSON.stringify(snapshot)})`;
  await sql`delete from article_revisions where article_id = ${articleId} and id not in (select id from article_revisions where article_id = ${articleId} order by saved_at desc limit ${REVISION_KEEP})`;
}

/** Restore a revision's content into the article. Current content is archived
 *  first (via saveArticle), so a restore is itself undoable. Publish status
 *  and slug never change on restore. */
export async function restoreRevision(revisionId: string): Promise<{ id: string; slug: string }> {
  await ensureFollowupTables();
  const sql = await getSql();
  const rows = await sql<{ article_id: string; snapshot: string }>`select article_id, snapshot from article_revisions where id = ${revisionId}`;
  const rev = rows[0];
  if (!rev) throw new ContentError("That revision no longer exists.", 404);
  const current = await sql<{ slug: string }>`select slug from articles where id = ${rev.article_id}`;
  if (!current[0]) throw new ContentError("That article no longer exists.", 404);
  const snapshot = JSON.parse(rev.snapshot) as RevisionSnapshot;
  const saved = await saveArticle(buildRestoreInput(rev.article_id, current[0].slug, snapshot));
  return { id: saved.id, slug: saved.slug };
}

export async function logAdminAction(kind: string, summary: string): Promise<void> {
  try {
    await ensureFollowupTables();
    const sql = await getSql();
    await sql`insert into admin_actions (id, created_at, kind, summary) values (${randomUUID()}, ${new Date().toISOString()}, ${kind.slice(0, 40)}, ${summary.slice(0, 200)})`;
    await sql`delete from admin_actions where id not in (select id from admin_actions order by created_at desc limit 200)`;
  } catch { /* logging must never break the action it describes */ }
}

export async function activityFeed(): Promise<Array<{ at: string; source: import("@/lib/admin-followup").ActivitySource; text: string }>> {
  await ensureFollowupTables().catch(() => undefined);
  const sql = await getSql();
  const admin = await sql<{ created_at: string; summary: string; kind?: string; actor_kind?: string | null }>`select created_at, summary, kind, actor_kind from admin_actions order by created_at desc limit 40`.catch(() => [] as Array<{ created_at: string; summary: string; kind?: string; actor_kind?: string | null }>);
  let automation: Array<{ at: string; text: string; assignment?: "normal" | "special" }> = [];
  try {
    const { recentRuns } = await import("./automation.server");
    const { readSpecialSettings } = await import("./special-settings.server");
    const { assignmentOf } = await import("@/lib/special/settings");
    const runs = await recentRuns(25);
    const special = await readSpecialSettings().catch(() => null);
    automation = runs.map((r) => ({
      at: r.createdAt,
      text: `${r.profileId} · ${r.tool} — ${r.outcome}${r.reason ? `: ${r.reason}` : ""}`,
      assignment: special ? assignmentOf(special, r.profileId) : "normal",
    }));
  } catch { /* automation table unavailable */ }
  return mergeActivityFeed(
    admin.map((a) => ({
      at: a.created_at,
      text: a.summary,
      actorKind: a.actor_kind ?? (a.kind?.startsWith("master.") ? "master-mcp" : "admin"),
    })),
    automation,
    50,
  );
}

export async function recordNotFound(rawPath: unknown, referrer = ""): Promise<void> {
  const path = sanitizeNotFoundPath(rawPath);
  if (!path) return;
  try {
    await ensureFollowupTables();
    const sql = await getSql();
    const now = new Date().toISOString();
    const ref = referrer.slice(0, 300);
    await sql`insert into not_found_log (path, referrer, hits, first_seen, last_seen) values (${path}, ${ref}, 1, ${now}, ${now}) on conflict(path) do update set hits = hits + 1, last_seen = ${now}, referrer = case when ${ref} <> '' then ${ref} else referrer end`;
    await sql`delete from not_found_log where path not in (select path from not_found_log order by last_seen desc limit 5000)`;
  } catch { /* 404 logging is best-effort */ }
}

export async function listNotFounds(limit = 12): Promise<Array<{ path: string; hits: number; lastSeen: string; referrer: string }>> {
  await ensureFollowupTables().catch(() => undefined);
  const sql = await getSql();
  const rows = await sql<{ path: string; hits: number; last_seen: string; referrer: string }>`select path, hits, last_seen, referrer from not_found_log order by hits desc limit ${limit}`.catch(() => [] as Array<{ path: string; hits: number; last_seen: string; referrer: string }>);
  return rows.map((r) => ({ path: r.path, hits: Number(r.hits), lastSeen: r.last_seen, referrer: r.referrer }));
}


/** t241: record create/publish provenance once; never overwrites a stored value. */
export async function stampArticleSource(id: string, kind: "created" | "published", source: PublishSource): Promise<void> {
  try {
    const sql = await getSql();
    const cols = sourceColumns(source);
    // Only the first write wins: never fill in a later product/client onto an already-recorded source.
    if (kind === "created") {
      await sql`update articles set
        created_via = ${cols.via},
        created_via_client = ${cols.client},
        created_via_product = ${cols.product}
      where id = ${id} and created_via is null`;
    } else {
      await sql`update articles set
        published_via = ${cols.via},
        published_via_client = ${cols.client},
        published_via_product = ${cols.product}
      where id = ${id} and published_via is null`;
    }
  } catch (error) {
    console.error("[publish-source]", error);
  }
}

export async function loadArticleProvenance(id: string, fallback?: { publishedAt: string | null; status: string }): Promise<ArticleProvenance> {
  const empty: ArticleProvenance = { created: null, published: null, publishedAt: fallback?.publishedAt ?? null, status: fallback?.status ?? "draft" };
  try {
    const sql = await getSql();
    const rows = await sql<{
      created_via: string | null;
      created_via_client: string | null;
      created_via_product: string | null;
      published_via: string | null;
      published_via_client: string | null;
      published_via_product: string | null;
      published_at: string | Date | null;
      status: string;
    }>`select created_via, created_via_client, created_via_product, published_via, published_via_client, published_via_product, published_at, status from articles where id = ${id}`;
    const row = rows[0];
    if (!row) return empty;
    return {
      created: sourceFromRow(row.created_via, row.created_via_client, row.created_via_product),
      published: sourceFromRow(row.published_via, row.published_via_client, row.published_via_product),
      publishedAt: iso(row.published_at),
      status: row.status,
    };
  } catch {
    return empty;
  }
}

/** Known writer names for the desk author field (articles + automation lists). */
export async function listKnownAuthors(): Promise<string[]> {
  const names = new Map<string, string>();
  const add = (raw: string | null | undefined) => {
    const value = raw?.replace(/\s+/g, " ").trim();
    if (!value) return;
    const key = value.toLowerCase();
    if (!names.has(key)) names.set(key, value);
  };
  try {
    const sql = await getSql();
    const articleNames = await sql<{ author_name: string }>`select distinct trim(author_name) as author_name from articles where author_name is not null and trim(author_name) <> ''`;
    for (const row of articleNames) add(row.author_name);
    const lists = await sql<{ names: string }>`select names from automation_authors`.catch(() => [] as Array<{ names: string }>);
    for (const row of lists) {
      try {
        const parsed = JSON.parse(row.names) as unknown;
        if (Array.isArray(parsed)) for (const name of parsed) if (typeof name === "string") add(name);
      } catch { /* ignore bad json */ }
    }
    const profiles = await sql<{ author_name: string }>`select distinct trim(author_name) as author_name from automation_profiles where author_name is not null and trim(author_name) <> ''`.catch(() => [] as Array<{ author_name: string }>);
    for (const row of profiles) add(row.author_name);
  } catch {
    /* pre-migration or empty */
  }
  return [...names.values()].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}

export async function saveArticle(raw: unknown, actor?: PublishSource | null): Promise<{ id: string; slug: string; status: PublicationStatus }> {
  const input: ArticleWrite = scrubCitationsDeep(articleWriteSchema.parse(raw));
  // t173: special articles keep their body in R2; the normal save path must never overwrite them.
  if (input.id && (await articleTypeOf(input.id)) === "special") throw new ContentError("This is a special article. Edit it in the special editor.", 409);
  let authorOverride: string | null | undefined;
  if (input.authorName !== undefined) {
    const { checkAuthorName } = await import("@/lib/author-name");
    const checked = checkAuthorName(input.authorName);
    if (!checked.ok) throw new ContentError(checked.error);
    authorOverride = checked.value;
  }
  let firstPublish = false;
  const result = await saveArticleRows(input, (v) => { firstPublish = v; }, authorOverride);
  // t241: stamp provenance after the write so a pre-migration database cannot roll back the save.
  if (actor) {
    if (!input.id) await stampArticleSource(result.id, "created", actor);
    if (firstPublish || (result.status === "published" && !input.id && input.intent === "publish")) {
      await stampArticleSource(result.id, "published", actor);
    }
  }
  // t169: an AI draft published for the first time takes its profile's next author.
  if (firstPublish) await assignRotatingAuthor(result.id);
  return result;
}

/** t173: "special" | "regular" for an article id (null = missing). Pre-0027 databases are all regular. */
export async function articleTypeOf(id: string): Promise<"special" | "regular" | null> {
  const sql = await getSql();
  try {
    const rows = await sql<{ t: string }>`select article_type as t from articles where id = ${id}`;
    return rows.length ? (rows[0].t === "special" ? "special" : "regular") : null;
  } catch {
    return "regular";
  }
}

/** t173: internal options for the special-article save path. Absent = the normal path, unchanged. */
export type ArticleRowsOptions = { newId?: string; articleType?: "special" };

export async function saveArticleRows(input: ArticleWrite, markFirstPublish: (v: boolean) => void, authorOverride: string | null | undefined, options?: ArticleRowsOptions): Promise<{ id: string; slug: string; status: PublicationStatus }> {
  if (input.intent === "publish") {
    const problem = publishProblems(input);
    if (problem) throw new ContentError(problem);
  }
  await ensureContent();
  await ensureFollowupTables().catch(() => undefined);
  if (input.coverMediaId) {
    const library = await openMediaStore();
    if (!(await library.exists(input.coverMediaId))) throw new ContentError("That cover image is not in the library.");
  }
  return withTransaction(async (sql) => {
    const topicIds = [...new Set(input.topicIds?.length ? input.topicIds : [input.categoryId])];
    const knownTopics = await sql.query<{ id: string }>(
      `select id from categories where id in (${topicIds.map((_, i) => `$${i + 1}`).join(", ")})`,
      topicIds,
    );
    if (knownTopics.length !== topicIds.length) throw new ContentError("One of the topics no longer exists. Choose from the current topic list.");
    const categoryId = topicIds[0];
    const knownTags = input.tagIds.length
      ? await sql.query<{ id: string }>(
          `select id from tags where id in (${input.tagIds.map((_, i) => `$${i + 1}`).join(", ")})`,
          input.tagIds,
        )
      : [];
    if (knownTags.length !== input.tagIds.length) throw new ContentError("One of the tags no longer exists.");

    const existing = input.id
      ? await sql<{ id: string; slug: string; status: PublicationStatus; published_at: string | Date | null }>`
          select id, slug, status, published_at from articles where id = ${input.id}
        `
      : [];
    if (input.id && existing.length === 0) throw new ContentError("That article no longer exists.", 404);

    const id = input.id ?? options?.newId ?? randomUUID();
    const slug = await uniqueSlug(sql, input.slug || input.title, id);
    const previous = existing[0];
    let status: PublicationStatus = previous?.status ?? "draft";
    let publishedAt = iso(previous?.published_at ?? null);
    if (input.intent === "publish") {
      markFirstPublish(previous?.status !== "published" && !previous?.published_at);
      status = "published";
      publishedAt = input.publishedAt ?? publishedAt ?? new Date().toISOString();
    } else if (input.intent === "unpublish") {
      status = "unpublished";
    } else if (input.publishedAt && status === "published") {
      publishedAt = input.publishedAt;
    }
    const seoTitle = input.seoTitle || null;
    const seoDescription = input.seoDescription || null;
    const scheduledAt = status === "draft" ? (input.scheduledAt ?? null) : null;
    const blocks = JSON.stringify(input.blocks);
    const now = new Date().toISOString();

    if (previous) {
      await archiveRevision(sql, id).catch(() => undefined);
      await sql`update articles set
        slug = ${slug},
        title = ${input.title},
        excerpt = ${input.excerpt},
        status = ${status},
        published_at = ${publishedAt},
        updated_at = ${now},
        category_id = ${categoryId},
        motif = ${input.motif},
        featured = ${input.featured},
        seo_title = ${seoTitle},
        seo_description = ${seoDescription},
        cover_media_id = ${input.coverMediaId},
        scheduled_at = ${scheduledAt},
        blocks = ${blocks}::jsonb
        where id = ${id}`;
      // t115: a renamed, once-published slug keeps working via a 301.
      if (previous.slug && previous.slug !== slug && previous.published_at) {
        await addRedirect(sql, previous.slug, slug).catch((e) => console.error("[redirects]", e));
      }
    } else {
      await sql`insert into articles (
        id, slug, title, excerpt, status, published_at, updated_at, category_id, motif, featured,
        seo_title, seo_description, cover_media_id, blocks, scheduled_at
      ) values (
        ${id}, ${slug}, ${input.title}, ${input.excerpt}, ${status}, ${publishedAt}, ${now},
        ${categoryId}, ${input.motif}, ${input.featured}, ${seoTitle}, ${seoDescription},
        ${input.coverMediaId}, ${blocks}::jsonb, ${scheduledAt}
      )`;
      // t173: a new special article is marked right after insert (column from migration 0027).
      if (options?.articleType === "special") await sql`update articles set article_type = 'special' where id = ${id}`;
    }
    if (input.featured) {
      await sql`update articles set featured = false where id <> ${id} and featured = true`;
    }
    if (input.corrections !== undefined) {
      await sql`update articles set corrections = ${input.corrections || null} where id = ${id}`;
    }
    if (authorOverride !== undefined) {
      await sql`update articles set author_name = ${authorOverride} where id = ${id}`;
    }
    await sql`delete from article_tags where article_id = ${id}`;
    for (const tagId of input.tagIds) {
      await sql`insert into article_tags (article_id, tag_id) values (${id}, ${tagId})`;
    }
    try {
      await sql`delete from article_topics where article_id = ${id}`;
      for (const topicId of topicIds) {
        await sql`insert into article_topics (article_id, category_id) values (${id}, ${topicId})`;
      }
    } catch {
      throw new ContentError("Multiple topics need database migration 0007 (article_topics). Apply it to this database first.");
    }
    return { id, slug, status };
  });
}

export async function deleteDraft(id: string): Promise<void> {
  await ensureContent();
  const sql = await getSql();
  const rows = await sql<{ status: PublicationStatus }>`select status from articles where id = ${id}`;
  if (rows.length === 0) throw new ContentError("That article no longer exists.", 404);
  if (rows[0]?.status === "published") throw new ContentError("Unpublish the article before deleting it.");
  await sql`delete from articles where id = ${id}`;
}

/**
 * Deletes an article in any status (published included). Removes its tag links
 * and automation bookkeeping rows. The cover image file is kept unless
 * `deleteCover` is set AND nothing else (another article, logo, favicon) uses it.
 */
export async function deleteArticle(id: string, options: { deleteCover?: boolean } = {}): Promise<{ coverDeleted: boolean }> {
  await ensureContent();
  const sql = await getSql();
  const rows = await sql<{ cover_media_id: string | null }>`select cover_media_id from articles where id = ${id}`;
  if (rows.length === 0) throw new ContentError("That article no longer exists.", 404);
  const cover = rows[0]?.cover_media_id ?? null;
  // t173: special bodies live in R2; collect their keys before the cascade removes the version rows.
  const specialCleanup = (await articleTypeOf(id)) === "special" ? await import("./special.server").then((m) => m.prepareSpecialDelete(id)).catch(() => null) : null;
  await sql`delete from article_tags where article_id = ${id}`;
  await sql`delete from article_topics where article_id = ${id}`.catch(() => undefined);
  await sql`delete from automation_submissions where article_id = ${id}`.catch(() => undefined);
  await sql`delete from special_article_versions where article_id = ${id}`.catch(() => undefined);
  await sql`delete from special_article_state where article_id = ${id}`.catch(() => undefined);
  await sql`delete from articles where id = ${id}`;
  if (specialCleanup) await specialCleanup().catch((e) => console.error("[special] cleanup", e));
  let coverDeleted = false;
  if (options.deleteCover && cover) {
    try {
      await deleteMedia(cover);
      coverDeleted = true;
    } catch (error) {
      if (!(error instanceof ContentError)) throw error; // still in use elsewhere: keep the file
    }
  }
  return { coverDeleted };
}

// ---- AI (MCP) article editing ---------------------------------------------------
// Server-side guard shared by every AI editing tool. Ownership = the profile
// that created the automation submission (null = owner-created in admin).

export type { AiActor };

async function aiOwnerProfileId(sql: Sql, articleId: string): Promise<string | null> {
  try {
    const rows = await sql<{ profile_id: string | null }>`select profile_id from automation_submissions where article_id = ${articleId} limit 1`;
    return rows.length ? (rows[0].profile_id ?? "default") : null;
  } catch {
    return null; // no submissions table: treat as owner-created
  }
}

/**
 * t169: give a newly published AI article its profile's next author from
 * the rotation. Called once, on the article's FIRST publish (automatic,
 * explicit MCP, scheduled, or the owner publishing an AI draft). Never
 * overwrites a stored byline, so edits and re-publishes don't advance the
 * rotation. Owner-created articles (no submission) are left alone.
 */
export async function assignRotatingAuthor(articleId: string): Promise<string | null> {
  try {
    const sql = await getSql();
    const rows = await sql<{ author_name: string | null }>`select author_name from articles where id = ${articleId}`;
    if (!rows[0]) return null;
    const stored = rows[0].author_name?.trim();
    if (stored) return stored;
    const owner = await aiOwnerProfileId(sql, articleId);
    if (!owner) return null;
    const { takeAuthorTurn } = await import("./automation.server");
    const name = await takeAuthorTurn(owner);
    if (!name) return null;
    const done = await sql<{ author_name: string }>`update articles set author_name = ${name} where id = ${articleId} and (author_name is null or trim(author_name) = '') returning author_name`;
    return done[0]?.author_name ?? null;
  } catch (error) {
    console.error("[author-rotation]", error);
    return null; // byline falls back exactly as before
  }
}

/** Ids of articles with the admin AI-edit grant. Empty until migration 0006 is applied. */
export async function aiEditGrantIds(): Promise<Set<string>> {
  try {
    const sql = await getSql();
    const rows = await sql<{ id: string }>`select id from articles where ai_edit_allowed = 1`;
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set();
  }
}

export async function setAiEditAllowed(id: string, allowed: boolean): Promise<void> {
  await ensureContent();
  const sql = await getSql();
  const rows = await sql<{ id: string }>`select id from articles where id = ${id}`;
  if (rows.length === 0) throw new ContentError("That article no longer exists.", 404);
  try {
    await sql`update articles set ai_edit_allowed = ${allowed ? 1 : 0} where id = ${id}`;
  } catch {
    throw new ContentError("AI edit grants need database migration 0006 (articles.ai_edit_allowed). Apply it to this database first.");
  }
}

export type AiArticleAccess = { article: Article; ownerProfileId: string | null; viaGrant: boolean };

async function loadAiArticle(articleId: string): Promise<{ article: Article; ownerProfileId: string | null }> {
  const data = await catalog();
  const found = data.articles.find((a) => a.id === articleId);
  if (!found) throw new ContentError("That article no longer exists.", 404);
  const grants = await aiEditGrantIds();
  const article = { ...found, aiEditAllowed: grants.has(found.id) };
  const sql = await getSql();
  return { article, ownerProfileId: await aiOwnerProfileId(sql, articleId) };
}

function guardOrThrow(article: Article, ownerProfileId: string | null, actor: AiActor, action: AiEditAction): { viaGrant: boolean } {
  try {
    return assertAiCanAccess(article, ownerProfileId, actor, action);
  } catch (error) {
    throw new ContentError(error instanceof Error ? error.message : "That article is locked for AI editing.", 403);
  }
}

/** Loads an article and enforces the AI access rules for the given action. */
export async function getArticleForAi(articleId: string, actor: AiActor, action: AiEditAction): Promise<AiArticleAccess> {
  const { article, ownerProfileId } = await loadAiArticle(articleId);
  const { viaGrant } = guardOrThrow(article, ownerProfileId, actor, action);
  return { article, ownerProfileId, viaGrant };
}

export type AiArticlePatch = {
  title?: string;
  slug?: string;
  excerpt?: string;
  categoryId?: string;
  topicIds?: string[];
  tagIds?: string[];
  seoTitle?: string;
  seoDescription?: string;
  coverMediaId?: string | null;
  blocks?: ArticleBlock[];
};

/**
 * Applies a partial patch to an AI-editable article. Id, status, published_at,
 * motif and featured are always preserved — editing never publishes,
 * unpublishes or deletes. Reuses saveArticle validation ("save" intent).
 */
export async function updateArticleForAi(articleId: string, patch: AiArticlePatch, actor: AiActor): Promise<AiArticleAccess & { updated: Article }> {
  const { article, ownerProfileId } = await loadAiArticle(articleId);
  const { viaGrant } = guardOrThrow(article, ownerProfileId, actor, patch.coverMediaId !== undefined ? "cover" : "edit");
  try {
    assertAiPatchAllowed(article, patch, viaGrant);
  } catch (error) {
    throw new ContentError(error instanceof Error ? error.message : "That change is not allowed.", 403);
  }
  if (patch.slug && patch.slug !== article.slug) {
    const sql = await getSql();
    const clash = await sql<{ id: string }>`select id from articles where slug = ${patch.slug} and id <> ${articleId} limit 1`;
    if (clash.length) throw new ContentError(`The slug “${patch.slug}” is already used by another article. Choose a different slug.`);
  }
  // t173: special articles keep their body in R2 — metadata-only patches (cover, SEO, topics)
  // go through the special-aware row writer; body edits must create a new version instead.
  const isSpecialArticle = (await articleTypeOf(article.id)) === "special";
  if (isSpecialArticle && patch.blocks) throw new ContentError("This is a special article: send `body` as markdown to update_article_draft (a new version is created).", 409);
  const write = isSpecialArticle
    ? (input: ArticleWrite) => saveArticleRows(input, () => undefined, undefined, { articleType: "special" })
    : saveArticle;
  const saved = await write({
    id: article.id,
    title: patch.title ?? article.title,
    slug: patch.slug ?? article.slug,
    excerpt: patch.excerpt ?? article.excerpt,
    categoryId: patch.topicIds?.[0] ?? patch.categoryId ?? article.categoryId,
    topicIds: patch.topicIds ?? article.topicIds,
    tagIds: patch.tagIds ?? article.tagIds,
    motif: article.motif,
    featured: article.featured,
    seoTitle: patch.seoTitle ?? article.seoTitle ?? "",
    seoDescription: patch.seoDescription ?? article.seoDescription ?? "",
    coverMediaId: patch.coverMediaId !== undefined ? patch.coverMediaId : (article.coverMediaId ?? null),
    publishedAt: article.publishedAt,
    blocks: isSpecialArticle ? [] : (patch.blocks ?? article.blocks),
    intent: "save",
  });
  const data = await catalog();
  const updated = { ...(data.articles.find((a) => a.id === saved.id) ?? article), aiEditAllowed: article.aiEditAllowed };
  return { article, ownerProfileId, viaGrant, updated };
}

/** Hard-deletes a draft/unpublished article for AI. Published is always refused, grant or not. Cover media mirrors admin deleteArticle. */
export async function deleteArticleForAi(articleId: string, actor: AiActor, options: { deleteCoverIfUnused?: boolean } = {}): Promise<{ slug: string; coverDeleted: boolean }> {
  const { article } = await loadAiArticle(articleId);
  const sql = await getSql();
  const ownerProfileId = await aiOwnerProfileId(sql, articleId);
  guardOrThrow(article, ownerProfileId, actor, "delete");
  const { coverDeleted } = await deleteArticle(articleId, { deleteCover: options.deleteCoverIfUnused ?? false });
  return { slug: article.slug, coverDeleted };
}

// ---- Admin: delete old articles -------------------------------------------------
// Admin-panel only (never exposed to MCP/AI). Preview and delete share the
// same pure matcher, and deletion re-runs the matcher server-side at delete
// time, then deletes through the same deleteArticle used by single delete
// (tag links + bookkeeping removed; cover files stay in Media unless the
// single-delete cover option is used — bulk delete always keeps them).

export async function previewOldArticles(query: OldArticleQuery) {
  const data = await catalog();
  const now = new Date();
  const matches = filterOldArticles(data.articles, query, now);
  return { cutoff: cutoffFor(query, now).toISOString(), total: matches.length, articles: matches.slice(0, 100) };
}

export async function deleteOldArticles(query: OldArticleQuery): Promise<{ deleted: { id: string; slug: string; title: string; status: string }[]; total: number }> {
  const data = await catalog();
  const matches = filterOldArticles(data.articles, query, new Date());
  const deleted: { id: string; slug: string; title: string; status: string }[] = [];
  for (const match of matches) {
    await deleteArticle(match.id);
    deleted.push({ id: match.id, slug: match.slug, title: match.title, status: match.status });
  }
  return { deleted, total: deleted.length };
}

export async function saveCategory(raw: unknown): Promise<{ id: string }> {
  const input = categoryWriteSchema.parse(raw);
  await ensureContent();
  const sql = await getSql();
  const slug = await uniqueTaxonomySlug(sql, "categories", input.slug || input.label, input.id);
  if (input.id) {
    const current = await sql`select id from categories where id = ${input.id}`;
    if (current.length === 0) throw new ContentError("That topic is gone.", 404);
    await sql`update categories set slug = ${slug}, label = ${input.label}, description = ${input.description} where id = ${input.id}`;
    return { id: input.id };
  }
  const id = slug;
  await sql`insert into categories (id, slug, label, description) values (${id}, ${slug}, ${input.label}, ${input.description})`;
  return { id };
}

export async function deleteCategory(id: string): Promise<void> {
  await ensureContent();
  const sql = await getSql();
  const used = await sql<{ n: number }>`select count(*)::int as n from articles where category_id = ${id}`;
  const linked = await sql<{ n: number }>`select count(*)::int as n from article_topics where category_id = ${id}`.catch(() => [{ n: 0 }]);
  if (Number(used[0]?.n ?? 0) > 0 || Number(linked[0]?.n ?? 0) > 0) throw new ContentError("Move the articles in this topic to another topic before deleting it.");
  const result = await sql`delete from categories where id = ${id} returning id`;
  if (result.length === 0) throw new ContentError("That topic is gone.", 404);
}

export async function saveTag(raw: unknown): Promise<{ id: string }> {
  const input = tagWriteSchema.parse(raw);
  await ensureContent();
  const sql = await getSql();
  const slug = await uniqueTaxonomySlug(sql, "tags", input.slug || input.label, input.id);
  if (input.id) {
    const current = await sql`select id from tags where id = ${input.id}`;
    if (current.length === 0) throw new ContentError("That tag is gone.", 404);
    await sql`update tags set slug = ${slug}, label = ${input.label} where id = ${input.id}`;
    return { id: input.id };
  }
  const id = slug;
  await sql`insert into tags (id, slug, label) values (${id}, ${slug}, ${input.label})`;
  return { id };
}

export async function deleteTag(id: string): Promise<void> {
  await ensureContent();
  const sql = await getSql();
  const used = await sql<{ n: number }>`select count(*)::int as n from article_tags where tag_id = ${id}`;
  if (Number(used[0]?.n ?? 0) > 0) throw new ContentError("Remove this tag from its articles before deleting it.");
  const result = await sql`delete from tags where id = ${id} returning id`;
  if (result.length === 0) throw new ContentError("That tag is gone.", 404);
}

async function uniqueTaxonomySlug(sql: Sql, table: "categories" | "tags", base: string, ignoreId: string | null) {
  let slug = slugify(base);
  let n = 2;
  for (;;) {
    const rows = await sql.query<{ id: string }>(`select id from ${table} where slug = $1`, [slug]);
    if (rows.length === 0 || rows[0]?.id === ignoreId) return slug;
    slug = `${slugify(base).slice(0, 70)}-${n}`;
    n += 1;
  }
}

export async function readSettings() {
  const data = await catalog();
  const live = published(data.articles);
  return { site: data.site, articles: live.map((article) => ({ slug: article.slug, title: article.title })) };
}

export async function saveSettings(raw: unknown): Promise<void> {
  // t148: callers that predate share settings (older admin tabs, tools) keep the saved ones.
  if (raw && typeof raw === "object" && !("share" in raw)) raw = { ...raw, share: (await catalog()).site.share };
  const next = parseSite(raw);
  await ensureContent();
  // t195: a separately chosen share logo must exist too.
  const shareLogo = next.share?.image?.logo === "custom" ? next.share.image.logoMediaId : null;
  if (shareLogo && !(await (await openMediaStore()).exists(shareLogo))) throw new ContentError("The share logo image is not in the library.");
  if (next.logoMediaId || next.faviconMediaId) {
    const library = await openMediaStore();
    if (next.logoMediaId && !(await library.exists(next.logoMediaId))) {
      throw new ContentError("The logo image is not in the library.");
    }
    if (next.faviconMediaId && !(await library.exists(next.faviconMediaId))) {
      throw new ContentError("The favicon image is not in the library.");
    }
  }
  const sql = await getSql();
  const known = new Set(published(await loadArticles(sql)).map((article) => article.slug));
  // Trending may point at published slugs only. Drop unknown ones rather than storing dead links.
  next.trending.slugs = next.trending.slugs.filter((slug) => known.has(slug));
  await sql`update site_settings set data = ${JSON.stringify(next)}::jsonb where id = 'site'`;
}

export type MediaItem = {
  id: string;
  filename: string;
  mime: string;
  alt: string;
  bytes: number;
  createdAt: string;
  heroBytes: number;
  thumbBytes: number;
  width: number;
  height: number;
  processing: string;
  hasVariants: boolean;
};

export async function listMedia(): Promise<Array<MediaItem & { usedAsCover: boolean }>> {
  const library = await openMediaStore();
  const items = await library.list();
  let covers = new Set<string>();
  try {
    const sql = await getSql();
    const rows = await sql<{ cover_media_id: string | null }>`select distinct cover_media_id from articles where cover_media_id is not null`;
    covers = new Set(rows.map((r) => r.cover_media_id).filter((v): v is string => Boolean(v)));
  } catch { /* articles table unavailable: everything reads unused */ }
  return items.map((m) => ({ ...m, usedAsCover: covers.has(m.id) }));
}

export type UploadMediaResult = {
  id: string;
  image: {
    width: number;
    height: number;
    heroBytes: number;
    thumbBytes: number;
    processing: string;
    warnings: string[];
  };
};

/**
 * The single upload path (t60): admin manual uploads and the MCP
 * upload_featured_image tool (base64 and URL-fetch) all land here.
 * Bytes are validated (10 MB cap + magic-byte match in decodeImage,
 * dimension/pixel guards in the pipeline), optimized once via the
 * IMAGES binding, and stored as hero+thumb variants. Any pipeline
 * failure throws before anything is stored — no partial media.
 */
export async function uploadMedia(raw: unknown): Promise<UploadMediaResult> {
  const input = mediaWriteSchema.parse(raw);
  const bytes = decodeImage(input.dataBase64, input.mime);
  return uploadMediaBytes({ filename: input.filename, mime: input.mime, alt: input.alt, bytes });
}

export async function uploadMediaBytes(input: {
  filename: string;
  mime: string;
  alt: string;
  bytes: Uint8Array;
}): Promise<UploadMediaResult> {
  const { processUploadImage, dominantColorOf } = await import("@/lib/image-pipeline.server");
  const { ImagePipelineError } = await import("@/lib/image-pipeline");
  let processed;
  try {
    processed = await processUploadImage(new Uint8Array(input.bytes));
  } catch (error) {
    if (error instanceof ImagePipelineError) {
      throw new ContentError(error.message, error.code === "quota-exceeded" || error.code === "binding-missing" ? 503 : 400);
    }
    throw error;
  }
  const library = await openMediaStore();
  const id = randomUUID();
  const filename = input.filename.replace(/[/\\]/g, "").slice(0, 120);
  const reuseHeroAsThumb = processed.processing === "original-within-target";
  await library.putProcessed({
    id,
    filename,
    mime: input.mime,
    alt: input.alt,
    originalByteSize: input.bytes.byteLength,
    hero: {
      bytes: processed.hero.bytes,
      contentType: processed.hero.contentType,
      width: processed.hero.width,
      height: processed.hero.height,
    },
    thumb: reuseHeroAsThumb ? null : { bytes: processed.thumb.bytes, contentType: processed.thumb.contentType },
    processing: processed.processing,
    createdAt: new Date().toISOString(),
  });
  await library.setDominantColor(id, await dominantColorOf(processed.thumb.bytes));
  return {
    id,
    image: {
      width: processed.hero.width,
      height: processed.hero.height,
      heroBytes: processed.hero.bytes.byteLength,
      thumbBytes: reuseHeroAsThumb ? 0 : processed.thumb.bytes.byteLength,
      processing: processed.processing,
      warnings: processed.warnings,
    },
  };
}

export type MediaBackfillReport = {
  dryRun: boolean;
  scanned: number;
  processed: number;
  skipped: number;
  transformsUsed: number;
  failures: { id: string; filename: string; error: string }[];
};

/**
 * Legacy backfill (t60): generate hero+thumb variants for media rows
 * uploaded before the pipeline existed. Dry-run by default; batches
 * are bounded; rows that already have variants are skipped, so
 * re-running is safe (idempotent). Failures are reported per item and
 * never leave partial objects behind (recordVariants cleans up).
 * Quota errors stop the batch early with the failures recorded.
 */
export async function backfillMediaVariants(raw: { apply?: boolean; limit?: number } = {}): Promise<MediaBackfillReport> {
  const apply = raw.apply === true;
  const limit = Math.max(1, Math.min(25, Math.floor(raw.limit ?? 10) || 10));
  const library = await openMediaStore();
  const legacy = await library.legacyBatch(limit);
  const report: MediaBackfillReport = {
    dryRun: !apply,
    scanned: legacy.length,
    processed: 0,
    skipped: 0,
    transformsUsed: 0,
    failures: [],
  };
  if (!apply) return report;
  const { processUploadImage } = await import("@/lib/image-pipeline.server");
  for (const item of legacy) {
    try {
      const result = await backfillOne(library, item.id, processUploadImage);
      if (result === "missing") {
        report.failures.push({ id: item.id, filename: item.filename, error: "Original object is missing from R2." });
        continue;
      }
      report.transformsUsed += result.transformCalls;
      const done = result.done;
      if (done) report.processed += 1;
      else report.skipped += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      report.failures.push({ id: item.id, filename: item.filename, error: message });
      if (/quota/i.test(message)) break; // stop early: later items would fail the same way
    }
  }
  return report;
}

type MediaLibrary = Awaited<ReturnType<typeof openMediaStore>>;

/** One legacy row -> hero/thumb variants via the upload pipeline (IMAGES binding). */
async function backfillOne(
  library: MediaLibrary,
  id: string,
  processUploadImage: typeof import("@/lib/image-pipeline.server").processUploadImage,
): Promise<"missing" | { done: boolean; transformCalls: number }> {
  const original = await library.read(id);
  if (!original) return "missing";
  const processed = await processUploadImage(original.bytes);
  const reuseHeroAsThumb = processed.processing === "original-within-target";
  const done = await library.recordVariants({
    id,
    hero: {
      bytes: processed.hero.bytes,
      contentType: processed.hero.contentType,
      width: processed.hero.width,
      height: processed.hero.height,
    },
    thumb: reuseHeroAsThumb ? null : { bytes: processed.thumb.bytes, contentType: processed.thumb.contentType },
    processing: processed.processing === "images-binding" ? "backfill-images-binding" : processed.processing,
  });
  if (done) {
    const { dominantColorOf } = await import("@/lib/image-pipeline.server");
    await library.setDominantColor(id, await dominantColorOf(processed.thumb.bytes));
  }
  return { done, transformCalls: processed.transformCalls };
}

// t147: self-healing backfill. A legacy row (no variants) is optimized the
// first time it is requested, at most once per isolate, so oversized
// originals never keep shipping to readers. Bounded: only rows without
// variants qualify, and every upload path already stores variants.
const lazyBackfillTried = new Set<string>();
export async function backfillMediaOnDemand(id: string): Promise<boolean> {
  if (lazyBackfillTried.has(id) || lazyBackfillTried.size > 200) return false;
  lazyBackfillTried.add(id);
  try {
    const { processUploadImage } = await import("@/lib/image-pipeline.server");
    const library = await openMediaStore();
    const result = await backfillOne(library, id, processUploadImage);
    return result !== "missing" && result.done;
  } catch (error) {
    console.error("[media] on-demand backfill failed", id, error instanceof Error ? error.message : error);
    return false;
  }
}

export async function deleteMedia(id: string): Promise<void> {
  await ensureContent();
  const sql = await getSql();
  const used = await sql<{ n: number }>`select count(*)::int as n from articles where cover_media_id = ${id}`;
  if (Number(used[0]?.n ?? 0) > 0) throw new ContentError("This image is a cover. Remove it from that article first.");
  const settings = await sql<{ data: SiteConfig | string }>`select data from site_settings where id = 'site'`;
  const config = normalizeSite(typeof settings[0]?.data === "string" ? JSON.parse(settings[0].data) : settings[0]?.data);
  if (config.logoMediaId === id || config.faviconMediaId === id) {
    throw new ContentError("This image is used as the logo or favicon. Clear it in settings first.");
  }
  const library = await openMediaStore();
  const removed = await library.remove(id);
  if (!removed) throw new ContentError("That file is gone.", 404);
}

export async function readMediaFile(
  id: string,
  variant: "hero" | "thumb" = "hero",
): Promise<{ mime: string; bytes: Uint8Array } | null> {
  const library = await openMediaStore();
  return library.read(id, variant);
}

// ---------- search (t115): D1 FTS5 over published stories ----------
const SNIP_OPEN = "\u0001";
const SNIP_CLOSE = "\u0002";

/** Turns free text into a safe FTS5 query: quoted prefix terms, all required. */
export function ftsQuery(raw: string): string | null {
  const terms = raw
    .toLowerCase()
    .normalize("NFKC")
    .replace(/["*^:()]/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"*`).join(" ");
}

async function ensureSearchIndex(sql: Sql, live: Article[], categories: Category[]): Promise<void> {
  const signature = `${live.length}:${live.reduce((m, a) => (a.updatedAt > m ? a.updatedAt : m), "")}:${live.map((a) => a.id.slice(0, 4) + (a.specialVersion ? `v${a.specialVersion}` : "")).join("")}`;
  const meta = await sql<{ signature: string }>`select signature from search_meta where id = 'articles'`;
  if (meta[0]?.signature === signature) return;
  const label = new Map(categories.map((c) => [c.id, c.label]));
  // t173: special bodies are indexed from their stored plain text (R2 body is not re-read here).
  const specialText = new Map<string, string>();
  if (live.some((a) => a.articleType === "special")) {
    const rows = await sql<{ article_id: string; search_text: string | null }>`select article_id, search_text from special_article_state`.catch(() => []);
    for (const r of rows) specialText.set(r.article_id, r.search_text ?? "");
  }
  await sql`delete from articles_fts`;
  for (const a of live) {
    const topics = a.topicIds.map((id) => label.get(id) ?? "").filter(Boolean).join(" ");
    const body = a.articleType === "special" ? (specialText.get(a.id) ?? "") : articleBodyText(a);
    await sql`insert into articles_fts (article_id, title, excerpt, body, topics) values (${a.id}, ${a.title}, ${a.excerpt}, ${body}, ${topics})`;
  }
  const now = new Date().toISOString();
  await sql`insert into search_meta (id, signature, built_at) values ('articles', ${signature}, ${now})
    on conflict (id) do update set signature = excluded.signature, built_at = excluded.built_at`;
}

export type SearchHit = { article: Article; snippet: string };

/** Ranked results (bm25: title > topics > excerpt > body) with a highlighted body/excerpt snippet. */
export async function searchArticles(q: string, limit = 30): Promise<{ query: string; results: SearchHit[]; meta: Record<string, ArticleMeta> }> {
  const query = q.trim().slice(0, 120);
  const match = ftsQuery(query);
  if (!match) return { query, results: [], meta: {} };
  const data = await publicCatalog();
  const live = published(data.articles);
  const sql = await getSql();
  await ensureSearchIndex(sql, live, data.categories);
  const rows = await sql.query<{ article_id: string; snip: string; esnip: string }>(
    `select article_id,
            snippet(articles_fts, 3, '${SNIP_OPEN}', '${SNIP_CLOSE}', '…', 24) as snip,
            snippet(articles_fts, 2, '${SNIP_OPEN}', '${SNIP_CLOSE}', '…', 24) as esnip
       from articles_fts where articles_fts match $1
       order by bm25(articles_fts, 0.0, 10.0, 4.0, 1.0, 6.0) limit $2`,
    [match, limit],
  );
  const byId = new Map(live.map((a) => [a.id, a]));
  const results: SearchHit[] = [];
  for (const r of rows) {
    const article = byId.get(r.article_id);
    if (!article) continue;
    const snippet = r.snip?.includes(SNIP_OPEN) ? r.snip : r.esnip?.includes(SNIP_OPEN) ? r.esnip : article.excerpt;
    results.push({ article, snippet });
  }
  const list = results.map((r) => r.article);
  return { query, results: await withCovers(data, results), meta: metaFor(list, live, data.categories) };
}
