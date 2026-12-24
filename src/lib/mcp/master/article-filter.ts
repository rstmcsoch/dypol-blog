import { z } from "zod";

/**
 * Pure article filtering, date-range resolution, sorting and pagination
 * engine for Master MCP's `list_all_articles` tool.
 *
 * Kept pure (no DB/DOM/runtime bindings) so unit tests can verify every
 * filter combination, timezone boundary, and error path deterministically.
 */

export const ARTICLE_FILTER_STATUSES = ["draft", "published", "unpublished", "scheduled"] as const;
export type ArticleFilterStatus = (typeof ARTICLE_FILTER_STATUSES)[number];

export const ARTICLE_DATE_PERIODS = [
  "today",
  "yesterday",
  "last-7",
  "last-28",
  "last-30",
  "last-90",
  "this-month",
  "last-month",
  "custom",
] as const;
export type ArticleDatePeriod = (typeof ARTICLE_DATE_PERIODS)[number];

export const ARTICLE_DATE_FIELDS = ["auto", "published", "updated", "scheduled"] as const;
export type ArticleDateField = (typeof ARTICLE_DATE_FIELDS)[number];

export const ARTICLE_FILTER_TIMEZONES = ["Asia/Kolkata", "UTC"] as const;
export type ArticleFilterTimezone = (typeof ARTICLE_FILTER_TIMEZONES)[number];

export const ARTICLE_SORT_FIELDS = ["updated", "published", "scheduled", "title", "views", "words"] as const;
export type ArticleSortField = (typeof ARTICLE_SORT_FIELDS)[number];

export const listAllArticlesSchema = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Case-insensitive search across article title, slug, and excerpt."),
  status: z
    .enum(ARTICLE_FILTER_STATUSES)
    .optional()
    .describe("Filter by a single status: 'draft', 'published', 'unpublished', or 'scheduled' (drafts with a scheduled publish time)."),
  statuses: z
    .array(z.enum(ARTICLE_FILTER_STATUSES))
    .min(1)
    .max(4)
    .optional()
    .describe("Filter by multiple statuses (OR match), e.g. ['draft', 'unpublished'] or ['published', 'scheduled']."),
  scheduled: z
    .boolean()
    .optional()
    .describe("Filter by whether the article has a scheduled publish timestamp (true = scheduled only, false = unscheduled only)."),
  date: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("Filter articles on one particular calendar date in YYYY-MM-DD format (e.g. '2026-12-24'), inclusive of the full day in the chosen timezone."),
  period: z
    .enum(ARTICLE_DATE_PERIODS)
    .optional()
    .describe("Preset date range: 'today', 'yesterday', 'last-7', 'last-28', 'last-30', 'last-90', 'this-month', 'last-month', or 'custom' (use with from/to)."),
  from: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("Custom range start (inclusive). Accepts YYYY-MM-DD (start of day in timezone) or full ISO-8601 timestamp (e.g. '2026-12-01' or '2026-12-01T00:00:00Z')."),
  to: z
    .string()
    .trim()
    .max(40)
    .optional()
    .describe("Custom range end (inclusive). Accepts YYYY-MM-DD (end of day 23:59:59.999 in timezone) or full ISO-8601 timestamp."),
  date_field: z
    .enum(ARTICLE_DATE_FIELDS)
    .optional()
    .describe("Which timestamp to match date/period/from/to against: 'auto' (default: publishedAt when published, scheduledAt when filtering scheduled, else updatedAt), 'published', 'updated', or 'scheduled'."),
  timezone: z
    .enum(ARTICLE_FILTER_TIMEZONES)
    .optional()
    .describe("Calendar timezone for YYYY-MM-DD dates and presets ('Asia/Kolkata' default, or 'UTC'). Explicit ISO-8601 offsets are always honored as exact instants."),
  topic_id: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("Filter by topic ID, slug, or label."),
  topic: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("Alias for topic_id: filter by topic ID, slug, or label (case-insensitive)."),
  tag_id: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("Filter by tag ID, slug, or label."),
  tag: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe("Alias for tag_id: filter by tag ID, slug, or label (case-insensitive)."),
  writer: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Filter by displayed writer/author name (case-insensitive substring match)."),
  article_type: z
    .enum(["special", "regular"])
    .optional()
    .describe("Filter by article type: 'regular' (Normal) or 'special' (long-form Special)."),
  featured: z
    .boolean()
    .optional()
    .describe("Filter by featured flag (true = featured only, false = non-featured only)."),
  has_cover: z
    .boolean()
    .optional()
    .describe("Filter by cover image presence (true = has cover, false = missing cover)."),
  ai_edit_allowed: z
    .boolean()
    .optional()
    .describe("Filter by whether AI editing is enabled on the article."),
  topic_review: z
    .boolean()
    .optional()
    .describe("Filter by whether the draft is flagged for topic review."),
  min_views: z.number().int().min(0).optional().describe("Minimum view count (inclusive)."),
  max_views: z.number().int().min(0).optional().describe("Maximum view count (inclusive)."),
  min_words: z.number().int().min(0).optional().describe("Minimum word count (inclusive)."),
  max_words: z.number().int().min(0).optional().describe("Maximum word count (inclusive)."),
  sort: z
    .enum(ARTICLE_SORT_FIELDS)
    .optional()
    .describe("Sort field: 'updated' (default), 'published', 'scheduled', 'title', 'views', or 'words'."),
  sort_order: z
    .enum(["asc", "desc"])
    .optional()
    .describe("Sort direction: 'asc' or 'desc'. Defaults to 'asc' for title and scheduled, 'desc' for all others."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional maximum number of articles to return (1-200). Omit to return all matching articles."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Optional zero-based offset for pagination (default 0)."),
});

export type ListAllArticlesInput = z.infer<typeof listAllArticlesSchema>;

export type FilterableArticle = {
  id: string;
  slug: string;
  title: string;
  excerpt?: string;
  status: "draft" | "published" | "unpublished";
  publishedAt: string | null;
  updatedAt: string;
  scheduledAt?: string | null;
  authorName?: string | null;
  categoryId?: string;
  topicIds?: string[];
  tagIds?: string[];
  featured?: boolean;
  hasCover?: boolean;
  aiEditAllowed?: boolean;
  topicReview?: boolean;
  views?: number;
  words?: number;
  articleType?: "special" | "regular";
  [key: string]: unknown;
};

export type TaxonomyRef = { id: string; slug: string; label: string };

const YYYY_MM_DD = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/i;

function tzOffsetMinutes(tz: ArticleFilterTimezone): number {
  return tz === "Asia/Kolkata" ? 330 : 0;
}

function parseCalendarDay(raw: string, field: string): { year: number; month: number; day: number } {
  const m = YYYY_MM_DD.exec(raw);
  if (!m) {
    throw new Error(`Invalid ${field} date "${raw}". Use YYYY-MM-DD (e.g. 2026-12-24).`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`Invalid ${field} calendar date "${raw}". Use a real YYYY-MM-DD date.`);
  }
  return { year, month, day };
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function todayYmd(now: Date, tz: ArticleFilterTimezone): string {
  const shifted = new Date(now.getTime() + tzOffsetMinutes(tz) * 60_000);
  return formatYmd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

function addCalendarDays(ymd: string, delta: number): string {
  const { year, month, day } = parseCalendarDay(ymd, "date");
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function dayBoundaryMs(ymd: string, boundary: "start" | "end", tz: ArticleFilterTimezone): number {
  const { year, month, day } = parseCalendarDay(ymd, "date");
  const offsetMs = tzOffsetMinutes(tz) * 60_000;
  if (boundary === "start") {
    return Date.UTC(year, month - 1, day) - offsetMs;
  }
  return Date.UTC(year, month - 1, day + 1) - offsetMs - 1;
}

function parseBound(raw: string, boundary: "start" | "end", field: string, tz: ArticleFilterTimezone): number {
  if (YYYY_MM_DD.test(raw)) {
    return dayBoundaryMs(raw, boundary, tz);
  }
  if (!ISO_DATETIME.test(raw)) {
    throw new Error(`Invalid ${field} date "${raw}". Use YYYY-MM-DD (e.g. 2026-12-24) or an ISO-8601 timestamp (e.g. 2026-12-24T00:00:00Z).`);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid ${field} timestamp "${raw}". Use YYYY-MM-DD or an ISO-8601 timestamp.`);
  }
  return parsed;
}

export type ResolvedDateWindow = {
  fromMs: number | null;
  toMs: number | null;
  fromIso: string | null;
  toIso: string | null;
  timezone: ArticleFilterTimezone;
  dateField: ArticleDateField;
  period: ArticleDatePeriod | null;
};

export function resolveArticleDateWindow(
  input: Pick<ListAllArticlesInput, "date" | "period" | "from" | "to" | "date_field" | "timezone">,
  now: Date = new Date(),
): ResolvedDateWindow | null {
  const tz: ArticleFilterTimezone = input.timezone ?? "Asia/Kolkata";
  const dateField: ArticleDateField = input.date_field ?? "auto";
  const hasDate = Boolean(input.date);
  const hasFrom = Boolean(input.from);
  const hasTo = Boolean(input.to);
  const hasPeriod = Boolean(input.period);

  if (!hasDate && !hasFrom && !hasTo && !hasPeriod) {
    return null;
  }

  if (hasDate && (hasFrom || hasTo)) {
    throw new Error("Use either 'date' for a single particular day or 'from'/'to' for a custom date range, not both.");
  }

  if (hasDate && hasPeriod && input.period !== "custom") {
    throw new Error("Use either 'date' or a preset 'period', not both.");
  }

  if (hasPeriod && input.period !== "custom" && (hasFrom || hasTo)) {
    throw new Error("Use either a preset 'period' (e.g. 'last-7') or custom 'from'/'to' bounds, not both.");
  }

  let fromMs: number | null = null;
  let toMs: number | null = null;
  let period: ArticleDatePeriod | null = input.period ?? null;

  if (hasDate) {
    parseCalendarDay(input.date!, "date");
    fromMs = dayBoundaryMs(input.date!, "start", tz);
    toMs = dayBoundaryMs(input.date!, "end", tz);
    period = "custom";
  } else if (hasPeriod && input.period !== "custom") {
    const today = todayYmd(now, tz);
    let fromDay = today;
    let toDay = today;
    switch (input.period) {
      case "today":
        break;
      case "yesterday":
        fromDay = addCalendarDays(today, -1);
        toDay = fromDay;
        break;
      case "last-7":
        fromDay = addCalendarDays(today, -6);
        break;
      case "last-28":
        fromDay = addCalendarDays(today, -27);
        break;
      case "last-30":
        fromDay = addCalendarDays(today, -29);
        break;
      case "last-90":
        fromDay = addCalendarDays(today, -89);
        break;
      case "this-month": {
        const { year, month } = parseCalendarDay(today, "date");
        fromDay = formatYmd(year, month, 1);
        break;
      }
      case "last-month": {
        const { year, month } = parseCalendarDay(today, "date");
        const firstOfThisMonth = new Date(Date.UTC(year, month - 1, 1));
        const lastOfPrevMonth = new Date(firstOfThisMonth.getTime() - 86_400_000);
        fromDay = formatYmd(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth() + 1, 1);
        toDay = formatYmd(lastOfPrevMonth.getUTCFullYear(), lastOfPrevMonth.getUTCMonth() + 1, lastOfPrevMonth.getUTCDate());
        break;
      }
    }
    fromMs = dayBoundaryMs(fromDay, "start", tz);
    toMs = dayBoundaryMs(toDay, "end", tz);
  } else {
    if (!hasFrom && !hasTo) {
      throw new Error("When 'period' is 'custom', provide 'from', 'to', or 'date'.");
    }
    if (hasFrom) fromMs = parseBound(input.from!, "start", "from", tz);
    if (hasTo) toMs = parseBound(input.to!, "end", "to", tz);
    period = "custom";
  }

  if (fromMs !== null && toMs !== null && fromMs > toMs) {
    throw new Error(`Invalid date range: 'from' (${new Date(fromMs).toISOString()}) must be on or before 'to' (${new Date(toMs).toISOString()}).`);
  }

  return {
    fromMs,
    toMs,
    fromIso: fromMs !== null ? new Date(fromMs).toISOString() : null,
    toIso: toMs !== null ? new Date(toMs).toISOString() : null,
    timezone: tz,
    dateField,
    period,
  };
}

function resolveTaxonomyId(raw: string | undefined, refs: readonly TaxonomyRef[]): string | null {
  if (!raw) return null;
  const needle = raw.trim().toLowerCase();
  if (!needle) return null;
  const hit = refs.find(
    (r) => r.id.toLowerCase() === needle || r.slug.toLowerCase() === needle || r.label.toLowerCase() === needle,
  );
  return hit ? hit.id : raw.trim();
}

function matchesStatus(article: FilterableArticle, status: ArticleFilterStatus): boolean {
  if (status === "scheduled") {
    return article.status === "draft" && Boolean(article.scheduledAt);
  }
  return article.status === status;
}

function articleTimestampMs(
  article: FilterableArticle,
  dateField: ArticleDateField,
  preferScheduledInAuto: boolean,
): number {
  let raw: string | null | undefined;
  switch (dateField) {
    case "published":
      raw = article.publishedAt;
      break;
    case "updated":
      raw = article.updatedAt;
      break;
    case "scheduled":
      raw = article.scheduledAt;
      break;
    case "auto":
      if (preferScheduledInAuto && article.scheduledAt) {
        raw = article.scheduledAt;
      } else if (article.status === "published") {
        raw = article.publishedAt ?? article.updatedAt;
      } else {
        raw = article.publishedAt ?? article.updatedAt;
      }
      break;
  }
  if (!raw) return Number.NaN;
  return Date.parse(raw);
}

export function filterArticles<T extends FilterableArticle>(
  allArticles: readonly T[],
  input: ListAllArticlesInput,
  options: {
    topics?: readonly TaxonomyRef[];
    tags?: readonly TaxonomyRef[];
    now?: Date;
  } = {},
) {
  if (input.min_views !== undefined && input.max_views !== undefined && input.min_views > input.max_views) {
    throw new Error(`Invalid views range: min_views (${input.min_views}) cannot be greater than max_views (${input.max_views}).`);
  }
  if (input.min_words !== undefined && input.max_words !== undefined && input.min_words > input.max_words) {
    throw new Error(`Invalid words range: min_words (${input.min_words}) cannot be greater than max_words (${input.max_words}).`);
  }

  const dateWindow = resolveArticleDateWindow(input, options.now);

  const wantedStatuses = new Set<ArticleFilterStatus>();
  if (input.status) wantedStatuses.add(input.status);
  if (input.statuses) {
    for (const s of input.statuses) wantedStatuses.add(s);
  }

  const preferScheduledInAuto =
    input.scheduled === true || (wantedStatuses.size === 1 && wantedStatuses.has("scheduled"));

  const q = input.q?.trim().toLowerCase() ?? "";
  const writer = input.writer?.trim().toLowerCase() ?? "";
  const resolvedTopicId = resolveTaxonomyId(input.topic_id ?? input.topic, options.topics ?? []);
  const resolvedTagId = resolveTaxonomyId(input.tag_id ?? input.tag, options.tags ?? []);

  let filtered = allArticles.filter((article) => {
    if (input.article_type === "special" && article.articleType !== "special") return false;
    if (input.article_type === "regular" && article.articleType === "special") return false;

    if (wantedStatuses.size > 0) {
      let ok = false;
      for (const st of wantedStatuses) {
        if (matchesStatus(article, st)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    if (input.scheduled === true && !article.scheduledAt) return false;
    if (input.scheduled === false && Boolean(article.scheduledAt)) return false;

    if (resolvedTopicId) {
      const ids = article.topicIds ?? (article.categoryId ? [article.categoryId] : []);
      if (!ids.includes(resolvedTopicId)) return false;
    }

    if (resolvedTagId) {
      const ids = article.tagIds ?? [];
      if (!ids.includes(resolvedTagId)) return false;
    }

    if (writer) {
      if (!(article.authorName ?? "").toLowerCase().includes(writer)) return false;
    }

    if (q) {
      const hayTitle = (article.title ?? "").toLowerCase();
      const haySlug = (article.slug ?? "").toLowerCase();
      const hayExcerpt = (article.excerpt ?? "").toLowerCase();
      if (!hayTitle.includes(q) && !haySlug.includes(q) && !hayExcerpt.includes(q)) return false;
    }

    if (input.featured !== undefined && Boolean(article.featured) !== input.featured) return false;
    if (input.has_cover !== undefined && Boolean(article.hasCover) !== input.has_cover) return false;
    if (input.ai_edit_allowed !== undefined && Boolean(article.aiEditAllowed) !== input.ai_edit_allowed) return false;
    if (input.topic_review !== undefined && Boolean(article.topicReview) !== input.topic_review) return false;

    const views = typeof article.views === "number" ? article.views : 0;
    if (input.min_views !== undefined && views < input.min_views) return false;
    if (input.max_views !== undefined && views > input.max_views) return false;

    const words = typeof article.words === "number" ? article.words : 0;
    if (input.min_words !== undefined && words < input.min_words) return false;
    if (input.max_words !== undefined && words > input.max_words) return false;

    if (dateWindow) {
      const ts = articleTimestampMs(article, dateWindow.dateField, preferScheduledInAuto);
      if (Number.isNaN(ts)) return false;
      if (dateWindow.fromMs !== null && ts < dateWindow.fromMs) return false;
      if (dateWindow.toMs !== null && ts > dateWindow.toMs) return false;
    }

    return true;
  });

  const sortField: ArticleSortField = input.sort ?? "updated";
  const sortOrder: "asc" | "desc" =
    input.sort_order ?? (sortField === "title" || sortField === "scheduled" ? "asc" : "desc");
  const dir = sortOrder === "asc" ? 1 : -1;

  filtered = [...filtered].sort((a, b) => {
    switch (sortField) {
      case "title":
        return a.title.localeCompare(b.title) * dir;
      case "views":
        return ((a.views ?? 0) - (b.views ?? 0)) * dir;
      case "words":
        return ((a.words ?? 0) - (b.words ?? 0)) * dir;
      case "published": {
        const ta = Date.parse(a.publishedAt ?? "");
        const tb = Date.parse(b.publishedAt ?? "");
        if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
        if (Number.isNaN(ta)) return 1;
        if (Number.isNaN(tb)) return -1;
        return (ta - tb) * dir;
      }
      case "scheduled": {
        const ta = Date.parse(a.scheduledAt ?? "");
        const tb = Date.parse(b.scheduledAt ?? "");
        if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
        if (Number.isNaN(ta)) return 1;
        if (Number.isNaN(tb)) return -1;
        return (ta - tb) * dir;
      }
      case "updated":
      default: {
        const ta = Date.parse(a.updatedAt ?? "");
        const tb = Date.parse(b.updatedAt ?? "");
        if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
        if (Number.isNaN(ta)) return 1;
        if (Number.isNaN(tb)) return -1;
        return (ta - tb) * dir;
      }
    }
  });

  const total = filtered.length;
  const counts = {
    all: total,
    draft: filtered.filter((a) => a.status === "draft").length,
    published: filtered.filter((a) => a.status === "published").length,
    unpublished: filtered.filter((a) => a.status === "unpublished").length,
    scheduled: filtered.filter((a) => a.status === "draft" && Boolean(a.scheduledAt)).length,
  };

  const offset = input.offset ?? 0;
  const paged = input.limit !== undefined ? filtered.slice(offset, offset + input.limit) : filtered.slice(offset);

  const appliedFilters: Record<string, unknown> = {
    sort: sortField,
    sortOrder,
  };
  if (q) appliedFilters.q = input.q;
  if (wantedStatuses.size > 0) appliedFilters.statuses = [...wantedStatuses];
  if (input.scheduled !== undefined) appliedFilters.scheduled = input.scheduled;
  if (resolvedTopicId) appliedFilters.topicId = resolvedTopicId;
  if (resolvedTagId) appliedFilters.tagId = resolvedTagId;
  if (writer) appliedFilters.writer = input.writer;
  if (input.article_type) appliedFilters.articleType = input.article_type;
  if (input.featured !== undefined) appliedFilters.featured = input.featured;
  if (input.has_cover !== undefined) appliedFilters.hasCover = input.has_cover;
  if (input.ai_edit_allowed !== undefined) appliedFilters.aiEditAllowed = input.ai_edit_allowed;
  if (input.topic_review !== undefined) appliedFilters.topicReview = input.topic_review;
  if (input.min_views !== undefined) appliedFilters.minViews = input.min_views;
  if (input.max_views !== undefined) appliedFilters.maxViews = input.max_views;
  if (input.min_words !== undefined) appliedFilters.minWords = input.min_words;
  if (input.max_words !== undefined) appliedFilters.maxWords = input.max_words;
  if (dateWindow) {
    appliedFilters.dateRange = {
      period: dateWindow.period,
      from: dateWindow.fromIso,
      to: dateWindow.toIso,
      timezone: dateWindow.timezone,
      dateField: dateWindow.dateField,
    };
  }

  return {
    articles: paged,
    total,
    returned: paged.length,
    offset,
    limit: input.limit ?? null,
    hasMore: offset + paged.length < total,
    counts,
    appliedFilters,
  };
}
