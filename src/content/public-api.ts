import { createServerFn } from "@tanstack/react-start";

async function requestOrigin(): Promise<string> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const request = getRequest();
    if (!request) return "";
    const { canonicalOriginFrom } = await import("@/lib/seo");
    return canonicalOriginFrom(request.url);
  } catch {
    return "";
  }
}

/** t148: live ads for this request (null = no ad markup anywhere, the plain site). */
/** t161: the certified consent tool's head code (empty when none is set). */
async function shellCmpHead(): Promise<string> {
  try {
    const { publicAdsSettings } = await import("@/lib/ads/ads.server");
    return (await publicAdsSettings()).consent.cmpHead.trim();
  } catch {
    return "";
  }
}

async function shellAds(): Promise<import("@/lib/ads/public").PublicAds | null> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const request = getRequest() as (Request & { cf?: { country?: string } }) | undefined;
    if (request && new URL(request.url).searchParams.get("noads") === "1") return null;
    const { publicAdsSettings } = await import("@/lib/ads/ads.server");
    const { buildPublicAds } = await import("@/lib/ads/public");
    const settings = await publicAdsSettings();
    const country = request?.cf?.country ?? request?.headers.get("cf-ipcountry") ?? null;
    return buildPublicAds(settings, Date.now(), { country, seed: Math.floor(Math.random() * 0xffffffff) });
  } catch (error) {
    console.error("[ads] disabled for this request.", error);
    return null;
  }
}

/** Seasonal event for this request; `?event=<id>` previews one from the Events tab. */
async function shellEvent(): Promise<import("@/lib/events").SiteEvent | null> {
  try {
    const { getRequest } = await import("@tanstack/react-start/server");
    const request = getRequest();
    const override = request ? new URL(request.url).searchParams.get("event") : null;
    const { readActiveEvent } = await import("./events.server");
    return await readActiveEvent(Date.now(), override);
  } catch {
    return null;
  }
}

export const getShell = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const { readShell } = await import("./repository.server");
    const [shell, ads, cmpHead, event] = await Promise.all([readShell(), shellAds(), shellCmpHead(), shellEvent()]);
    return { ...shell, ads, cmpHead, event };
  } catch (error) {
    // The site frame must always render, even if the content layer is broken.
    console.error("[shell] falling back to the built-in site config.", error);
    const { site } = await import("./site");
    return { site, trending: [] as import("./ticker").TickerEntry[], pages: [] as { slug: string; title: string }[], menuTopics: null as { slug: string; label: string; count: number }[] | null, storyCount: 0, ads: null as import("@/lib/ads/public").PublicAds | null, cmpHead: "", event: null as import("@/lib/events").SiteEvent | null };
  }
});

export const getHome = createServerFn({ method: "GET" }).handler(async () => {
  const { readHome } = await import("./repository.server");
  const [home, origin] = await Promise.all([readHome(), requestOrigin()]);
  return { ...home, origin };
});

export const getIndex = createServerFn({ method: "GET" })
  .validator((input: { page?: number } | undefined) => ({ page: input?.page ?? 1 }))
  .handler(async ({ data }) => {
    const { readIndex } = await import("./repository.server");
    const [result, origin] = await Promise.all([readIndex(data.page), requestOrigin()]);
    return result ? { ...result, origin } : null;
  });

export const getTopics = createServerFn({ method: "GET" }).handler(async () => {
  const { readTopics } = await import("./repository.server");
  const [topics, origin] = await Promise.all([readTopics(), requestOrigin()]);
  return { ...topics, origin };
});

export const getTopic = createServerFn({ method: "GET" })
  .validator((input: { slug: string; page?: number }) => input)
  .handler(async ({ data }) => {
    const { readTopic } = await import("./repository.server");
    const [result, origin] = await Promise.all([readTopic(data.slug, data.page ?? 1), requestOrigin()]);
    return result ? { ...result, origin } : result;
  });

export const getArticle = createServerFn({ method: "GET" })
  .validator((input: { slug: string }) => input)
  .handler(async ({ data }) => {
    const { readArticle, resolveRedirect } = await import("./repository.server");
    const [result, origin] = await Promise.all([readArticle(data.slug), requestOrigin()]);
    if (!result) {
      // t173: a special article's slug answers /articles/:slug with a 301 to /special/:slug.
      const { isPublishedSpecialSlug } = await import("./repository.server");
      if (await isPublishedSpecialSlug(data.slug)) return { redirectTo: data.slug, special: true as const };
      // t115: an old or merged slug answers with a 301 to its canonical story.
      const to = await resolveRedirect(data.slug);
      return to ? { redirectTo: to } : null;
    }
    return { ...result, origin };
  });

/** t173: /special/:slug — a published special article with its R2 body. */
export const getSpecialArticle = createServerFn({ method: "GET" })
  .validator((input: { slug: string }) => ({ slug: String(input?.slug ?? "").slice(0, 120) }))
  .handler(async ({ data }) => {
    const { readSpecialArticle } = await import("./special.server");
    const [result, origin] = await Promise.all([readSpecialArticle(data.slug), requestOrigin()]);
    if (!result) {
      const { resolveRedirect, isPublishedSpecialSlug } = await import("./repository.server");
      const to = await resolveRedirect(data.slug);
      if (to && (await isPublishedSpecialSlug(to))) return { redirectTo: to };
      return null;
    }
    return { ...result, origin };
  });

/** t173: /special/ archive (12 per page, optional ?topic=). */
export const getSpecialArchive = createServerFn({ method: "GET" })
  .validator((input: { page?: number; topic?: string }) => ({ page: Number(input?.page ?? 1) || 1, topic: typeof input?.topic === "string" ? input.topic.slice(0, 80) : undefined }))
  .handler(async ({ data }) => {
    const { readSpecialArchive } = await import("./repository.server");
    const [result, origin] = await Promise.all([readSpecialArchive(data.page, data.topic), requestOrigin()]);
    return result ? { ...result, origin } : null;
  });

/** t115: /search?q= — ranked FTS5 results with highlighted snippets (light payload). */
export const getSearch = createServerFn({ method: "GET" })
  .validator((input: { q?: string }) => ({ q: typeof input?.q === "string" ? input.q.slice(0, 120) : "" }))
  .handler(async ({ data }) => {
    const { searchArticles } = await import("./repository.server");
    try {
      const { query, results, meta } = await searchArticles(data.q);
      return {
        query,
        error: false,
        results: results.map(({ article, snippet }) => ({
          id: article.id,
          slug: article.slug,
          ...(article.articleType === "special" ? { special: true as const } : {}),
          title: article.title,
          publishedAt: article.publishedAt,
          coverMediaId: article.coverMediaId ?? null,
          coverAlt: article.coverAlt ?? null,
          coverImage: article.coverImage ?? null,
          snippet,
          topics: meta[article.id]?.topicLabels ?? [],
          minutes: meta[article.id]?.minutes ?? 1,
        })),
      };
    } catch (error) {
      console.error("[search]", error);
      return { query: data.q, error: true, results: [] };
    }
  });

/** t115: the contact form's Turnstile site key (null = not configured: the form fails closed). */
export const getContactConfig = createServerFn({ method: "GET" }).handler(async () => {
  const { getRequest } = await import("@tanstack/react-start/server");
  const { turnstileConfig } = await import("./contact.server");
  // A missing request context (build-time or a caller outside a request) must
  // not throw a 500. No host means no test-key fallback, so turnstileConfig()
  // reports "not configured" and the form fails closed, which is the intent.
  const request = getRequest();
  const host = request ? new URL(request.url).host : "";
  const cfg = await turnstileConfig(host);
  return { siteKey: cfg.siteKey };
});

export const getSitemapEntries = createServerFn({ method: "GET" }).handler(async () => {
  const { readSitemap } = await import("./repository.server");
  return readSitemap();
});

export const getPage = createServerFn({ method: "GET" })
  .validator((input: { slug: string }) => input)
  .handler(async ({ data }) => {
    const [{ readPage, readShell }, { standardPage }, { pageExcerpt }] = await Promise.all([
      import("./repository.server"),
      import("./pages-seed"),
      import("@/lib/pages"),
    ]);
    const [row, shell, origin] = await Promise.all([readPage(data.slug), readShell(), requestOrigin()]);
    if (!row) return null;
    const seed = standardPage(row.slug);
    return {
      site: shell.site,
      slug: row.slug,
      title: row.title,
      body: row.body,
      updatedAt: row.updated_at,
      description: seed?.description ?? pageExcerpt(row.body, row.title),
      origin,
    };
  });

/** Team page shell: origin + site + editorial team for SEO/meta. */
export const getTeam = createServerFn({ method: "GET" }).handler(async () => {
  const [{ readShell }, { readTeamSettings }] = await Promise.all([import("./repository.server"), import("./team.server")]);
  const [shell, team, origin] = await Promise.all([readShell(), readTeamSettings(), requestOrigin()]);
  return { site: shell.site, origin, team };
});
