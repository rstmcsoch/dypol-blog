import assert from "node:assert/strict";
import test from "node:test";
import { zodToMcpInputSchema } from "../json-schema.ts";
import {
  filterArticles,
  listAllArticlesSchema,
  resolveArticleDateWindow,
  type FilterableArticle,
  type TaxonomyRef,
} from "./article-filter.ts";

const TOPICS: TaxonomyRef[] = [
  { id: "cat-ai", slug: "ai", label: "Artificial Intelligence" },
  { id: "cat-policy", slug: "policy", label: "Tech Policy" },
];

const TAGS: TaxonomyRef[] = [
  { id: "tag-llm", slug: "llm", label: "LLM" },
  { id: "tag-breaking", slug: "breaking", label: "Breaking" },
];

// Fixed reference "now": 2026-12-24T10:00:00Z (15:30 IST on 2026-12-24)
const NOW = new Date("2026-12-24T10:00:00.000Z");

const ARTICLES: FilterableArticle[] = [
  {
    id: "a1",
    slug: "ai-agents-2026",
    title: "AI Agents in 2026",
    excerpt: "Deep dive into autonomous agents.",
    status: "published",
    publishedAt: "2026-12-24T04:30:00.000Z", // 10:00 IST on 2026-12-24
    updatedAt: "2026-12-24T05:00:00.000Z",
    scheduledAt: null,
    authorName: "Aarav Sharma",
    categoryId: "cat-ai",
    topicIds: ["cat-ai"],
    tagIds: ["tag-llm"],
    featured: true,
    hasCover: true,
    aiEditAllowed: true,
    topicReview: false,
    views: 1200,
    words: 1500,
  },
  {
    id: "a2",
    slug: "midnight-ist-post",
    title: "Late Night IST Publish",
    excerpt: "Published at 23:45 IST on Dec 23.",
    status: "published",
    publishedAt: "2026-12-23T18:15:00.000Z", // 23:45 IST on 2026-12-23 (still Dec 23 in IST and UTC)
    updatedAt: "2026-12-23T18:15:00.000Z",
    scheduledAt: null,
    authorName: "Meera Nair",
    categoryId: "cat-policy",
    topicIds: ["cat-policy"],
    tagIds: ["tag-breaking"],
    featured: false,
    hasCover: true,
    aiEditAllowed: false,
    topicReview: false,
    views: 450,
    words: 800,
  },
  {
    id: "a3",
    slug: "early-morning-ist",
    title: "Early Morning IST Post",
    excerpt: "Published at 00:30 IST on Dec 24 (19:00 UTC on Dec 23).",
    status: "published",
    publishedAt: "2026-12-23T19:00:00.000Z", // 00:30 IST on 2026-12-24, but Dec 23 in UTC!
    updatedAt: "2026-12-23T19:00:00.000Z",
    scheduledAt: null,
    authorName: "Aarav Sharma",
    categoryId: "cat-ai",
    topicIds: ["cat-ai", "cat-policy"],
    tagIds: ["tag-llm", "tag-breaking"],
    featured: false,
    hasCover: false,
    aiEditAllowed: false,
    topicReview: false,
    views: 90,
    words: 400,
    articleType: "special",
  },
  {
    id: "a4",
    slug: "unscheduled-draft",
    title: "Unscheduled Draft Piece",
    excerpt: "Still working on this draft.",
    status: "draft",
    publishedAt: null,
    updatedAt: "2026-12-20T09:00:00.000Z",
    scheduledAt: null,
    authorName: "Rohan Verma",
    categoryId: "cat-ai",
    topicIds: ["cat-ai"],
    tagIds: [],
    featured: false,
    hasCover: false,
    aiEditAllowed: true,
    topicReview: true,
    views: 0,
    words: 620,
  },
  {
    id: "a5",
    slug: "scheduled-christmas-drop",
    title: "Scheduled Christmas Drop",
    excerpt: "Goes live on Dec 25.",
    status: "draft",
    publishedAt: null,
    updatedAt: "2026-12-22T12:00:00.000Z",
    scheduledAt: "2026-12-25T03:30:00.000Z", // 09:00 IST on 2026-12-25
    authorName: "Meera Nair",
    categoryId: "cat-policy",
    topicIds: ["cat-policy"],
    tagIds: ["tag-breaking"],
    featured: true,
    hasCover: true,
    aiEditAllowed: false,
    topicReview: false,
    views: 0,
    words: 1100,
  },
  {
    id: "a6",
    slug: "archived-november-story",
    title: "Archived November Story",
    excerpt: "Taken down after review.",
    status: "unpublished",
    publishedAt: "2026-11-15T10:00:00.000Z",
    updatedAt: "2026-11-20T10:00:00.000Z",
    scheduledAt: null,
    authorName: null,
    categoryId: "cat-policy",
    topicIds: ["cat-policy"],
    tagIds: [],
    featured: false,
    hasCover: false,
    aiEditAllowed: false,
    topicReview: false,
    views: 300,
    words: 950,
  },
];

test("filters by single status including draft, published, unpublished, and scheduled", () => {
  const drafts = filterArticles(ARTICLES, { status: "draft" }, { now: NOW });
  assert.deepEqual(drafts.articles.map((a) => a.id), ["a5", "a4"]);
  assert.equal(drafts.counts.draft, 2);
  assert.equal(drafts.counts.scheduled, 1);

  const published = filterArticles(ARTICLES, { status: "published" }, { now: NOW });
  assert.deepEqual(published.articles.map((a) => a.id), ["a1", "a3", "a2"]);

  const unpublished = filterArticles(ARTICLES, { status: "unpublished" }, { now: NOW });
  assert.deepEqual(unpublished.articles.map((a) => a.id), ["a6"]);

  const scheduled = filterArticles(ARTICLES, { status: "scheduled" }, { now: NOW });
  assert.deepEqual(scheduled.articles.map((a) => a.id), ["a5"]);

  const unscheduledDrafts = filterArticles(ARTICLES, { status: "draft", scheduled: false }, { now: NOW });
  assert.deepEqual(unscheduledDrafts.articles.map((a) => a.id), ["a4"]);
});

test("filters by multiple statuses with statuses array", () => {
  const res = filterArticles(ARTICLES, { statuses: ["draft", "unpublished"] }, { now: NOW });
  assert.deepEqual(res.articles.map((a) => a.id), ["a5", "a4", "a6"]);
  assert.equal(res.total, 3);
});

test("filters by particular single date inclusive of the full day and respects timezone", () => {
  // In Asia/Kolkata (default): Dec 24 includes a1 (10:00 IST) and a3 (00:30 IST = Dec 23 19:00 UTC)
  const dec24Ist = filterArticles(ARTICLES, { date: "2026-12-24" }, { now: NOW });
  assert.deepEqual(dec24Ist.articles.map((a) => a.id), ["a1", "a3"]);

  // In UTC: Dec 24 includes ONLY a1 (04:30 UTC); a3 (Dec 23 19:00 UTC) falls on Dec 23 UTC
  const dec24Utc = filterArticles(ARTICLES, { date: "2026-12-24", timezone: "UTC" }, { now: NOW });
  assert.deepEqual(dec24Utc.articles.map((a) => a.id), ["a1"]);

  const dec23Utc = filterArticles(ARTICLES, { date: "2026-12-23", timezone: "UTC" }, { now: NOW });
  assert.deepEqual(dec23Utc.articles.map((a) => a.id), ["a3", "a2"]);
});

test("custom date range (from/to YYYY-MM-DD) is inclusive of the entire 'to' day", () => {
  // Regression test: previously Date.parse("2026-12-24") cut off everything after 00:00:00Z!
  const sameDayRange = filterArticles(ARTICLES, { from: "2026-12-24", to: "2026-12-24" }, { now: NOW });
  assert.deepEqual(sameDayRange.articles.map((a) => a.id), ["a1", "a3"]);

  const multiDay = filterArticles(ARTICLES, { from: "2026-12-20", to: "2026-12-23", timezone: "UTC" }, { now: NOW });
  assert.deepEqual(multiDay.articles.map((a) => a.id), ["a3", "a2", "a5", "a4"]);

  const openEndedFrom = filterArticles(ARTICLES, { from: "2026-12-23T18:30:00Z" }, { now: NOW });
  assert.deepEqual(openEndedFrom.articles.map((a) => a.id), ["a1", "a3"]);

  const openEndedTo = filterArticles(ARTICLES, { to: "2026-11-30" }, { now: NOW });
  assert.deepEqual(openEndedTo.articles.map((a) => a.id), ["a6"]);
});

test("preset periods (today, yesterday, last-7, this-month, last-month) resolve cleanly", () => {
  const today = filterArticles(ARTICLES, { period: "today" }, { now: NOW });
  assert.deepEqual(today.articles.map((a) => a.id), ["a1", "a3"]);

  const yesterday = filterArticles(ARTICLES, { period: "yesterday" }, { now: NOW });
  assert.deepEqual(yesterday.articles.map((a) => a.id), ["a2"]);

  const last7 = filterArticles(ARTICLES, { period: "last-7" }, { now: NOW });
  assert.deepEqual(last7.articles.map((a) => a.id), ["a1", "a3", "a2", "a5", "a4"]);

  const lastMonth = filterArticles(ARTICLES, { period: "last-month" }, { now: NOW });
  assert.deepEqual(lastMonth.articles.map((a) => a.id), ["a6"]);
});

test("date_field switches between auto, published, updated, and scheduled", () => {
  // scheduled date_field matches a5 scheduled for Dec 25
  const schedDec25 = filterArticles(ARTICLES, { date: "2026-12-25", date_field: "scheduled" }, { now: NOW });
  assert.deepEqual(schedDec25.articles.map((a) => a.id), ["a5"]);

  // status: "scheduled" with auto date_field also uses scheduledAt
  const schedAuto = filterArticles(ARTICLES, { status: "scheduled", date: "2026-12-25" }, { now: NOW });
  assert.deepEqual(schedAuto.articles.map((a) => a.id), ["a5"]);

  // published date_field excludes drafts (which have publishedAt: null)
  const pubDec = filterArticles(ARTICLES, { from: "2026-12-01", to: "2026-12-31", date_field: "published" }, { now: NOW });
  assert.deepEqual(pubDec.articles.map((a) => a.id), ["a1", "a3", "a2"]);

  // updated date_field catches a6 updated on Nov 20 (even though publishedAt was Nov 15)
  const updNov20 = filterArticles(ARTICLES, { date: "2026-11-20", date_field: "updated" }, { now: NOW });
  assert.deepEqual(updNov20.articles.map((a) => a.id), ["a6"]);
});

test("filters by writer, topic/tag (id, slug, or label), q (including excerpt), type, booleans, and numeric bounds", () => {
  const byWriter = filterArticles(ARTICLES, { writer: "aarav" }, { now: NOW });
  assert.deepEqual(byWriter.articles.map((a) => a.id), ["a1", "a3"]);

  const byTopicSlug = filterArticles(ARTICLES, { topic: "ai" }, { topics: TOPICS, tags: TAGS, now: NOW });
  assert.deepEqual(byTopicSlug.articles.map((a) => a.id), ["a1", "a3", "a4"]);

  const byTopicLabel = filterArticles(ARTICLES, { topic_id: "Tech Policy" }, { topics: TOPICS, tags: TAGS, now: NOW });
  assert.deepEqual(byTopicLabel.articles.map((a) => a.id), ["a3", "a2", "a5", "a6"]);

  const byTagSlug = filterArticles(ARTICLES, { tag: "breaking" }, { topics: TOPICS, tags: TAGS, now: NOW });
  assert.deepEqual(byTagSlug.articles.map((a) => a.id), ["a3", "a2", "a5"]);

  const byExcerpt = filterArticles(ARTICLES, { q: "autonomous" }, { now: NOW });
  assert.deepEqual(byExcerpt.articles.map((a) => a.id), ["a1"]);

  const specialOnly = filterArticles(ARTICLES, { article_type: "special" }, { now: NOW });
  assert.deepEqual(specialOnly.articles.map((a) => a.id), ["a3"]);

  const featuredWithCover = filterArticles(ARTICLES, { featured: true, has_cover: true }, { now: NOW });
  assert.deepEqual(featuredWithCover.articles.map((a) => a.id), ["a1", "a5"]);

  const topicReview = filterArticles(ARTICLES, { topic_review: true }, { now: NOW });
  assert.deepEqual(topicReview.articles.map((a) => a.id), ["a4"]);

  const viewsRange = filterArticles(ARTICLES, { min_views: 100, max_views: 500 }, { now: NOW });
  assert.deepEqual(viewsRange.articles.map((a) => a.id), ["a2", "a6"]);

  const wordsRange = filterArticles(ARTICLES, { min_words: 1000 }, { now: NOW });
  assert.deepEqual(wordsRange.articles.map((a) => a.id), ["a1", "a5"]);
});

test("sorts by views, words, title, published, scheduled and paginates with total/hasMore", () => {
  const byViews = filterArticles(ARTICLES, { sort: "views", limit: 2, offset: 0 }, { now: NOW });
  assert.deepEqual(byViews.articles.map((a) => a.id), ["a1", "a2"]);
  assert.equal(byViews.total, 6);
  assert.equal(byViews.returned, 2);
  assert.equal(byViews.hasMore, true);

  const page2 = filterArticles(ARTICLES, { sort: "views", limit: 2, offset: 4 }, { now: NOW });
  assert.equal(page2.returned, 2);
  assert.equal(page2.hasMore, false);

  const byTitleAsc = filterArticles(ARTICLES, { sort: "title", sort_order: "asc" }, { now: NOW });
  assert.equal(byTitleAsc.articles[0]!.id, "a1");
  assert.equal(byTitleAsc.articles[byTitleAsc.articles.length - 1]!.id, "a4");

  // Sorting by published keeps drafts with null publishedAt at the end
  const byPub = filterArticles(ARTICLES, { sort: "published", sort_order: "desc" }, { now: NOW });
  assert.deepEqual(byPub.articles.slice(0, 4).map((a) => a.id), ["a1", "a3", "a2", "a6"]);
});

test("rejects invalid dates, impossible calendar dates, reversed ranges, and conflicting date args with actionable errors", () => {
  assert.throws(() => resolveArticleDateWindow({ date: "24/12/2026" }, NOW), /YYYY-MM-DD/);
  assert.throws(() => resolveArticleDateWindow({ date: "2026-02-30" }, NOW), /calendar date/);
  assert.throws(() => resolveArticleDateWindow({ from: "2026-12-25", to: "2026-12-20" }, NOW), /must be on or before/);
  assert.throws(() => resolveArticleDateWindow({ date: "2026-12-24", from: "2026-12-20" }, NOW), /not both/);
  assert.throws(() => resolveArticleDateWindow({ period: "custom" }, NOW), /provide 'from', 'to', or 'date'/);
  assert.throws(() => filterArticles(ARTICLES, { min_views: 500, max_views: 100 }, { now: NOW }), /min_views/);
  assert.throws(() => filterArticles(ARTICLES, { min_words: 500, max_words: 100 }, { now: NOW }), /min_words/);
});

test("listAllArticlesSchema converts to valid MCP JSON Schema with descriptions", () => {
  const schema = zodToMcpInputSchema(listAllArticlesSchema);
  assert.equal(schema.type, "object");
  const props = schema.properties as Record<string, { description?: string }>;
  for (const key of ["status", "statuses", "date", "period", "from", "to", "date_field", "timezone", "writer", "topic", "tag", "limit", "offset"]) {
    assert.ok(props[key], `missing schema property: ${key}`);
    assert.ok(typeof props[key]!.description === "string" && props[key]!.description!.length > 10, `missing description on ${key}`);
  }
});
