import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/news-sitemap.xml")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { readNewsSitemapArticles } = await import("@/content/repository.server");
        const { newsSitemapXml } = await import("@/lib/seo");
        const { site } = await import("@/content/site");
        // D1: only the last ~48 h of published articles (targeted query, no catalog load).
        const entries = { articles: await readNewsSitemapArticles() };
        const { canonicalOriginFrom } = await import("@/lib/seo");
        const origin = canonicalOriginFrom(request.url);
        const body = newsSitemapXml({
          origin,
          publicationName: site.name,
          articles: entries.articles.map((a) => ({
            slug: a.slug, ...(a.path.startsWith("/special/") ? { path: a.path } : {}), title: a.title, excerpt: a.excerpt, description: a.excerpt,
            publishedAt: a.publishedAt, updatedAt: a.updatedAt, topics: a.topics, coverMediaId: a.coverMediaId,
          })),
        });
        return new Response(body, {
          headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=900" },
        });
      },
    },
  },
});
