import { test } from "node:test";
import assert from "node:assert/strict";
import { FULL_SCAN_MIN_IDS, byUpdatedDesc, linkRows, sitemapArticlesFrom, type SitemapRow } from "./targeted-reads.ts";

function recordingSql(rows: Record<string, unknown>[]) {
  const calls: { text: string; params: unknown[] }[] = [];
  const sql = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      if (/ in \(/.test(text)) return rows.filter((r) => params.includes(r.article_id));
      return rows;
    },
  };
  return { sql: sql as never, calls };
}

test("linkRows: batched IN (...) of at most 50 ids below the threshold", async () => {
  const ids = Array.from({ length: 60 }, (_, i) => `a${i}`);
  const { sql, calls } = recordingSql([{ article_id: "a1", category_id: "x" }, { article_id: "zz", category_id: "y" }]);
  const out = await linkRows(sql, ids, "article_id", (p) => `select article_id, category_id from article_topics where article_id in (${p})`, "select article_id, category_id from article_topics");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.length, 50);
  assert.equal(calls[1].params.length, 10);
  assert.ok(calls.every((c) => !/select \*/i.test(c.text)));
  assert.deepEqual(out, [{ article_id: "a1", category_id: "x" }]);
});

test("linkRows: one table scan filtered to the wanted ids from the threshold up; nothing for no ids", async () => {
  const ids = Array.from({ length: FULL_SCAN_MIN_IDS }, (_, i) => `a${i}`);
  const { sql, calls } = recordingSql([{ article_id: "a5", tag_id: "t" }, { article_id: "draft-x", tag_id: "t" }]);
  const out = await linkRows(sql, ids, "article_id", (p) => `select article_id, tag_id from article_tags where article_id in (${p})`, "select article_id, tag_id from article_tags order by article_id, tag_id");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, "select article_id, tag_id from article_tags order by article_id, tag_id");
  assert.deepEqual(out, [{ article_id: "a5", tag_id: "t" }]);
  const empty = recordingSql([]);
  assert.deepEqual(await linkRows(empty.sql, [], "article_id", (p) => p, "x"), []);
  assert.equal(empty.calls.length, 0);
});

const row = (over: Partial<SitemapRow>): SitemapRow => ({
  id: "id", slug: "s", title: "T", excerpt: "E", status: "published", published_at: "2026-12-10T10:00:00.000Z",
  updated_at: "2026-12-10T10:00:00.000Z", category_id: "c1", cover_media_id: null, article_type: "regular", author_name: null, ...over,
});

test("sitemapArticlesFrom: published() order and filter, primary topic first, special path type, byline", () => {
  const rows = [
    row({ id: "u1", slug: "older-but-updated", published_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-14T00:00:00.000Z", author_name: "  Ana  " }),
    row({ id: "d1", slug: "draft", status: "draft", updated_at: "2026-12-13T00:00:00.000Z" }),
    row({ id: "n1", slug: "newest", published_at: "2026-12-12T00:00:00.000Z", updated_at: "2026-12-12T00:00:00.000Z", article_type: "special", cover_media_id: "m1" }),
    row({ id: "x1", slug: "no-date", published_at: null }),
  ].sort(byUpdatedDesc);
  const topics = new Map([["n1", ["c2", "c1"]], ["u1", []]]);
  const out = sitemapArticlesFrom(rows, topics);
  assert.deepEqual(out.map((a) => a.slug), ["newest", "older-but-updated"]);
  assert.equal(out[0].articleType, "special");
  assert.deepEqual(out[0].topicIds, ["c1", "c2"]); // primary leads, insertion order kept
  assert.deepEqual(out[1].topicIds, ["c1"]); // no links -> primary only
  assert.equal(out[1].authorName, "Ana");
  assert.equal(out[1].articleType, undefined);
  assert.equal(out[0].coverMediaId, "m1");
  // Without topics (news sitemap) the list stays empty.
  assert.deepEqual(sitemapArticlesFrom(rows, null)[0].topicIds, []);
});

test("sitemapArticlesFrom: equal publish dates keep catalog (updated_at desc) order", () => {
  const rows = [
    row({ id: "a", slug: "a", updated_at: "2026-12-10T09:00:00.000Z" }),
    row({ id: "b", slug: "b", updated_at: "2026-12-10T11:00:00.000Z" }),
  ].sort(byUpdatedDesc);
  assert.deepEqual(sitemapArticlesFrom(rows, null).map((a) => a.slug), ["b", "a"]);
});

test("applyCovers fills exactly the fields the full catalog filled", async () => {
  const { applyCovers, coverIdsIn } = await import("./targeted-reads.ts");
  const image = { v: "abc", w: 1200, h: 630, c: "#112233" };
  const withImage = { id: "a1", coverMediaId: "m1", coverAlt: null, blocks: [{ coverMediaId: "x", coverAlt: null }] } as Record<string, unknown>;
  const noImage = { id: "a2", coverMediaId: "m2", coverAlt: null } as Record<string, unknown>;
  const missing = { id: "a3", coverMediaId: "m9", coverAlt: null } as Record<string, unknown>;
  const none = { id: "a4", coverMediaId: null, coverAlt: null } as Record<string, unknown>;
  const card = { id: "a1", coverMediaId: "m1", coverAlt: null, coverImage: null };
  const cardMissing = { id: "a3", coverMediaId: "m9", coverAlt: null, coverImage: null };
  const payload = { article: withImage, list: [noImage, missing, none], sidebar: [{ cards: [card, cardMissing] }], site: { logo: { coverMediaId: "s", coverAlt: "" } } };
  assert.deepEqual(coverIdsIn(payload).sort(), ["m1", "m2", "m9"]);
  const covers = new Map([["m1", { alt: "Alt one", image }], ["m2", { alt: null, image: null }], ["m9", null]]);
  applyCovers(payload, covers);
  assert.equal(withImage.coverAlt, "Alt one");
  assert.deepEqual(withImage.coverImage, image);
  assert.equal(noImage.coverAlt, null);
  assert.equal(Object.prototype.hasOwnProperty.call(noImage, "coverImage"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(missing, "coverImage"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(none, "coverImage"), false);
  assert.deepEqual(card, { id: "a1", coverMediaId: "m1", coverAlt: "Alt one", coverImage: image });
  assert.deepEqual(cardMissing, { id: "a3", coverMediaId: "m9", coverAlt: null, coverImage: null });
  // article bodies and site config are not touched
  assert.equal((withImage.blocks as Array<Record<string, unknown>>)[0].coverAlt, null);
  assert.equal(payload.site.logo.coverAlt, "");
  // idempotent
  applyCovers(payload, covers);
  assert.deepEqual(card.coverImage, image);
  assert.equal(Object.prototype.hasOwnProperty.call(noImage, "coverImage"), false);
});
