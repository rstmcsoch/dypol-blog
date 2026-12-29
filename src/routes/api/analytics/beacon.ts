import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { kolkataDate } from "@/lib/analytics-dates";
import { getSql } from "@/lib/db";

type Limiter = { limit(input: { key: string }): Promise<{ success: boolean }> };

/**
 * The session id is chosen by the visitor's browser (a random UUID, 30-day
 * cookie). It is the primary key of analytics_sessions, so it is constrained to
 * the shape the client actually produces: an unconstrained string lets anyone
 * mint an unlimited number of distinct rows with no reporting value at all.
 */
const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
const ARTICLE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_BEACON_BYTES = 16_384;

const BeaconPayload = z.object({
  sessionId: z.string().regex(SESSION_ID, "session id must be a URL-safe token"),
  articleId: z.string().regex(ARTICLE_ID).nullable().optional(),
  path: z.string().max(200),
  referrer: z.string().max(500).nullable().optional(),
  source: z.enum(["direct", "internal", "referral", "social", "organic", "campaign"]).optional(),
  deviceCategory: z.enum(["desktop", "mobile", "tablet"]),
  pageViews: z.number().int().min(0).max(100).default(0),
  engagedSeconds: z.number().min(0).max(3600).default(0),
  engagedSession: z.boolean().default(false),
  maxScroll: z.number().int().min(0).max(100).default(0),
  completed: z.boolean().default(false),
  linkClicks: z.array(z.object({ to: z.string().max(200) })).max(10).default([]),
  milestones: z.array(z.number().int().min(0).max(100)).max(5).default([]),
  final: z.boolean().default(false),
});

/** Site-search event: aggregated term counts only (no session, no IP). */
const SearchPayload = z.object({
  kind: z.literal("search"),
  q: z.string().min(1).max(120),
  results: z.number().int().min(0).max(1000).default(0),
});

/**
 * Retention sweep for the beacon rollups.
 *
 * analytics_sessions and analytics_article_session are keyed by the visitor's
 * session id, so nothing ever overwrites an old row: without a sweep both grow
 * for the lifetime of the database. Every dashboard window is at most 12
 * months (the longest preset), so rows older than 400 days are dead weight.
 * Best effort and bounded: at most once an hour per isolate, four statements,
 * and a failure never fails the beacon (analytics must not break a page).
 */
const RETENTION_DAYS = 400;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPruneAt = 0;

async function pruneExpiredAnalytics(sql: Awaited<ReturnType<typeof getSql>>): Promise<void> {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  const cutoff = new Date(now - RETENTION_DAYS * 86_400_000).toISOString();
  const cutoffDate = kolkataDate(cutoff);
  await Promise.all([
    sql`delete from analytics_sessions where last_seen < ${cutoff}`.catch(() => undefined),
    sql`delete from analytics_article_session where date < ${cutoffDate}`.catch(() => undefined),
    sql`delete from analytics_link_clicks where date < ${cutoffDate}`.catch(() => undefined),
    sql`delete from analytics_search_terms where date < ${cutoffDate}`.catch(() => undefined),
  ]);
}

function normalizeSearchTerm(q: string): string {
  return q.toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, 80);
}

function clickSlugFromPath(to: string): string | null {
  if (!to.startsWith("/articles/")) return null;
  const clean = to.slice("/articles/".length).split(/[?#]/, 1)[0]?.replace(/\/+$/, "") ?? "";
  return clean && !clean.includes("/") ? clean : null;
}

type BeaconInput = z.infer<typeof BeaconPayload>;

const none = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

async function count(request: Request): Promise<Response> {
  // Same-origin only.
  const origin = request.headers.get("origin");
  const requestUrl = new URL(request.url);
  if (origin && origin !== requestUrl.origin) return new Response(null, { status: 403 });
  // Browsers sending a navigation fetch always identify themselves.
  const fetchSite = request.headers.get("sec-fetch-site");
  if (!origin && fetchSite !== "same-origin" && fetchSite !== "none") return none();

  // Never count bots/crawlers/preview fetchers in reader analytics.
  const ua = (request.headers.get("user-agent") ?? "").toLowerCase();
  if (/bot|crawl|spider|slurp|facebookexternalhit|preview|headless|lighthouse/i.test(ua)) return none();

  const { writesAllowed } = await import("@/lib/write-guard.server");
  if (!(await writesAllowed())) return none();

  const env = (await import("@/lib/cf-env.server").then((m) => m.workerEnv())) as { MCP_LIMITER?: Limiter };
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (env.MCP_LIMITER) {
    const { success } = await env.MCP_LIMITER.limit({ key: `beacon:${ip}` });
    if (!success) return none();
  }

  let input: BeaconInput;
  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BEACON_BYTES) return new Response(null, { status: 413 });
    body = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (body && typeof body === "object" && (body as { kind?: unknown }).kind === "search") {
    const parsed = SearchPayload.safeParse(body);
    if (!parsed.success) return new Response(null, { status: 400 });
    const term = normalizeSearchTerm(parsed.data.q);
    if (term) {
      try {
        const sqlS = await getSql();
        await sqlS`
          insert into analytics_search_terms (term, date, count, results)
          values (${term}, ${kolkataDate(new Date().toISOString())}, 1, ${parsed.data.results})
          on conflict (term, date) do update set count = count + 1, results = excluded.results
        `;
      } catch (error) {
        console.error("[analytics/beacon] search not recorded", error instanceof Error ? error.message : "unknown");
      }
    }
    return none();
  }
  try {
    input = BeaconPayload.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }

  const now = new Date().toISOString();
  const date = kolkataDate(now);
  const sql = await getSql();

  // Bounded retention sweep (no-op unless an hour has passed in this isolate).
  await pruneExpiredAnalytics(sql).catch(() => undefined);

  try {
    // Country: ISO code from Cloudflare's edge only (no IP stored).
    const cf = (request as unknown as { cf?: { country?: string } }).cf;
    const country = typeof cf?.country === "string" && /^[A-Z]{2}$/.test(cf.country) ? cf.country : null;

    let validArticleId: string | null = null;
    if (input.articleId) {
      const exists = await sql<{ id: string }>`select id from articles where id = ${input.articleId} limit 1`;
      if (exists.length === 0) return none();
      validArticleId = input.articleId;
    }

    // Session registry: one row per reader session, aggregates only.
    await sql`
      insert into analytics_sessions (session_id, started_at, last_seen, source, medium, referrer_domain, device_category, country, page_views, engaged_seconds, bounced)
      values (${input.sessionId}, ${now}, ${now}, ${input.source ?? "direct"}, ${input.source === "campaign" ? "cpc" : input.source ?? "direct"}, ${input.referrer ?? ""}, ${input.deviceCategory}, ${country}, ${input.pageViews}, ${input.engagedSeconds}, ${input.pageViews <= 1 ? 1 : 0})
      on conflict (session_id) do update set
        last_seen = excluded.last_seen,
        country = coalesce(country, excluded.country),
        page_views = page_views + excluded.page_views,
        engaged_seconds = engaged_seconds + excluded.engaged_seconds,
        bounced = case when (page_views + excluded.page_views) <= 1 then 1 else 0 end
    `;

    if (validArticleId) {
      // Key events (GA4 "engaged" signal): internal article-link clicks.
      const keyEvents = input.linkClicks.filter((c) => c.to.startsWith("/articles/") || c.to.startsWith("/special/")).length;
      await sql`
        insert into analytics_article_session (article_id, date, session_id, page_views, engaged_seconds, engaged_sessions, max_scroll, completed, key_events, first_at, last_at)
        values (${validArticleId}, ${date}, ${input.sessionId}, ${input.pageViews}, ${input.engagedSeconds}, ${input.engagedSession ? 1 : 0}, ${input.maxScroll}, ${input.completed ? 1 : 0}, ${keyEvents}, ${now}, ${now})
        on conflict (article_id, date, session_id) do update set
          page_views = page_views + excluded.page_views,
          engaged_seconds = engaged_seconds + excluded.engaged_seconds,
          engaged_sessions = engaged_sessions + excluded.engaged_sessions,
          max_scroll = max(max_scroll, excluded.max_scroll),
          completed = max(completed, excluded.completed),
          key_events = key_events + excluded.key_events,
          first_at = coalesce(first_at, excluded.first_at),
          last_at = excluded.last_at
      `;
    }

    if (input.articleId && input.linkClicks.length > 0) {
      const clickCounts = new Map<string, number>();
      for (const click of input.linkClicks) {
        const slug = clickSlugFromPath(click.to);
        if (slug) clickCounts.set(slug, (clickCounts.get(slug) ?? 0) + 1);
      }
      const slugs = [...clickCounts.keys()];
      if (slugs.length > 0) {
        const placeholders = slugs.map((_, i) => `$${i + 1}`).join(", ");
        const matched = await sql.query<{ id: string; slug: string }>(
          `select id, slug from articles where slug in (${placeholders})`,
          slugs,
        );
        const fromId = input.articleId;
        await Promise.all(
          matched.map((row) => {
            const n = clickCounts.get(row.slug) ?? 1;
            return sql`
              insert into analytics_link_clicks (from_article_id, to_article_id, date, clicks)
              values (${fromId}, ${row.id}, ${date}, ${n})
              on conflict (from_article_id, to_article_id, date) do update set clicks = clicks + excluded.clicks
            `;
          }),
        );
      }
    }
  } catch (error) {
    console.error("[analytics/beacon] not recorded", error instanceof Error ? error.message : "unknown");
  }

  return none();
}

export const Route = createFileRoute("/api/analytics/beacon")({
  server: {
    handlers: {
      POST: async ({ request }) => count(request),
    },
  },
});
