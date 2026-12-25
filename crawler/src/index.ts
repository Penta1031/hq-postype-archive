import { sendDiscord } from "./discord.js";
import { classificationRow, classifyPost, configureFilterTaxonomy } from "./classify.js";
import { collectPostLinks, createPostypeContext, extractPost, followNextPosts, isExcludedPost } from "./postype.js";
import { buildSeriesCatalog, continuedSeriesPatch, matchKnownSeries, seriesToFollow, titleSeriesPatch } from "./series.js";
import type { KnownSeries } from "./series.js";
import { backfillUnreviewedTitleSeries, createRun, finishRun, getEnabledSources, getExistingArchive, getFilterConfig, getSeriesRows, getUnreviewedAiCandidates, insertArchiveRow, markSourceChecked, updateArchiveRow } from "./supabase.js";
import type { RunSummary } from "./types.js";
import { normalizePostUrl, optionalEnv, postypePostIdFromUrl, truthyEnv, uniqueBy } from "./utils.js";

type ProcessTarget = {
  url: string;
  postypePostId: number | null;
  sourceUrl: string;
  targetEvidence: string;
};

const SERIES_FOLLOW_SOURCE = "series-follow";

async function main() {
  const runId = await createRun();
  const seriesBackfill = await backfillUnreviewedTitleSeries();
  console.log(`TITLE_SERIES_BACKFILL ${JSON.stringify(seriesBackfill)}`);
  const summary: RunSummary = {
    status: "success",
    foundCount: 0,
    insertedCount: 0,
    reviewPendingCount: 0,
    failedCount: 0,
    publishedCount: 0,
    newPosts: [],
  };

  const { browser, context } = await createPostypeContext();
  try {
    configureFilterTaxonomy(await getFilterConfig());
    const catalog = buildSeriesCatalog(await getSeriesRows());
    const autoPublish = truthyEnv("SERIES_AUTO_PUBLISH", true);
    const runFullAiBackfill = truthyEnv("AI_BACKFILL_UNREVIEWED");
    const retryFailedAi = truthyEnv("RETRY_FAILED_AI", true);
    if (runFullAiBackfill || retryFailedAi) {
      const result = await classifyExistingUnreviewed(context, runFullAiBackfill, catalog);
      summary.reviewPendingCount += result.classifiedCount;
      summary.failedCount += result.failedCount;
      console.log(`AI_BACKFILL ${JSON.stringify(result)}`);
    }

    const manualPostUrl = optionalEnv("MANUAL_POST_URL");
    const links: ProcessTarget[] = manualPostUrl
      ? manualPostUrl.split(/[\s,]+/).map((url) => url.trim()).filter(Boolean).map(manualPostLink)
      : [...await collectConfiguredSourceLinks(context), ...await collectSeriesEpisodes(context, catalog)];

    const candidates = uniqueBy(links, (item) => item.postypePostId ? String(item.postypePostId) : item.url);
    const newLinks: ProcessTarget[] = [];
    const restoredUrls = new Set<string>();
    for (const link of candidates) {
      const existing = await getExistingArchive(link.url, link.postypePostId);
      // Following a series must not bring back an episode an admin deleted.
      if (existing?.deleted_at && link.sourceUrl === SERIES_FOLLOW_SOURCE) continue;
      if (existing?.deleted_at) restoredUrls.add(link.url);
      if (!existing || existing.deleted_at) newLinks.push(link);
    }

    summary.foundCount = newLinks.length;

    for (const link of newLinks) {
      const post = await extractPost(context, link);
      try {
        if (isExcludedPost(post)) {
          summary.foundCount = Math.max(0, summary.foundCount - 1);
          continue;
        }
        const mayPublish = autoPublish && !restoredUrls.has(link.url);
        if (post.crawlStatus !== "success") {
          const match = post.crawlStatus === "purchase_required" ? matchKnownSeries(post.title, post, catalog) : null;
          if (match) {
            const patch = continuedSeriesPatch(post.title, match, mayPublish);
            const inserted = await insertArchiveRow(post, {
              ai_status: "skipped",
              ai_note: "유료 회차로 AI 분류 생략, 시리즈 정보 이어받음",
              ...patch,
            });
            recordInserted(summary, inserted, post, patch.admin_reviewed === true);
            continue;
          }
          await insertArchiveRow(post, {
            ai_status: "skipped",
            ai_note: "본문 접근 불가로 AI 분류 생략",
            admin_reviewed: false,
            ...titleSeriesPatch(post.title),
          });
          summary.failedCount += 1;
          continue;
        }

        let aiPatch: Record<string, unknown>;
        let aiSucceeded = false;
        try {
          aiPatch = classificationRow(await classifyPost(post));
          aiSucceeded = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          aiPatch = { ai_status: "failed", ai_note: `AI 분류 실패: ${message}`.slice(0, 500) };
          summary.failedCount += 1;
        }
        const match = matchKnownSeries(post.title, post, catalog, String(aiPatch.series_name || ""));
        const seriesPatch = match ? continuedSeriesPatch(post.title, match, mayPublish && aiSucceeded) : {};
        const row = { ...aiPatch, admin_reviewed: false, ...seriesPatch };
        const inserted = await insertArchiveRow(post, row);
        recordInserted(summary, inserted, post, row.admin_reviewed === true);
      } catch (error) {
        summary.failedCount += 1;
        const message = error instanceof Error ? error.message : String(error);
        await insertArchiveRow(
          { ...post, crawlStatus: "error", crawlError: message },
          { ai_status: "failed", ai_note: `수집 또는 AI 분류 실패: ${message}`.slice(0, 500), admin_reviewed: false, ...titleSeriesPatch(post.title) },
        ).catch(() => undefined);
      }
    }

    summary.status = summary.failedCount > 0 ? "partial_success" : "success";
    await finishRun(runId, {
      status: summary.status,
      found_count: summary.foundCount,
      inserted_count: summary.insertedCount,
      ai_review_count: summary.reviewPendingCount,
      failed_count: summary.failedCount,
    });
  } catch (error) {
    summary.status = "failed";
    summary.errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`CRAWL_FAILED ${summary.errorMessage}`);
    await finishRun(runId, {
      status: "failed",
      found_count: summary.foundCount,
      inserted_count: summary.insertedCount,
      ai_review_count: summary.reviewPendingCount,
      failed_count: summary.failedCount,
      error_message: summary.errorMessage,
    }).catch(() => undefined);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }

  await sendDiscord(summary);
}

async function classifyExistingUnreviewed(
  context: Awaited<ReturnType<typeof createPostypeContext>>["context"],
  includeSkipped: boolean,
  catalog: KnownSeries[],
) {
  const limit = Number(optionalEnv("AI_BACKFILL_LIMIT", "5000"));
  const delayMs = Math.max(0, Number(optionalEnv("AI_BACKFILL_DELAY_MS", "800")) || 0);
  const candidates = await getUnreviewedAiCandidates(includeSkipped, limit);
  let classifiedCount = 0;
  let failedCount = 0;

  for (const [index, row] of candidates.entries()) {
    const target: ProcessTarget = {
      url: row.link,
      postypePostId: row.postype_post_id,
      sourceUrl: row.source_url || "ai-backfill",
      targetEvidence: "",
    };
    try {
      const post = await extractPost(context, target);
      if (post.crawlStatus !== "success") {
        throw new Error(post.crawlError || `본문 접근 불가: ${post.crawlStatus}`);
      }
      if (isExcludedPost(post)) {
        await updateArchiveRow(row.id, { ai_status: "excluded", ai_note: "제외 대상 글로 AI 분류 생략" });
        continue;
      }
      const classified = classificationRow(await classifyPost(post));
      const match = matchKnownSeries(post.title, post, catalog, classified.series_name);
      // Older private posts keep waiting for the admin; only their series info is filled in.
      await updateArchiveRow(row.id, {
        ...classified,
        ...(match ? continuedSeriesPatch(post.title, match, false) : {}),
        crawled_at: new Date().toISOString(),
        crawl_status: "success",
        crawl_error: null,
      });
      classifiedCount += 1;
    } catch (error) {
      failedCount += 1;
      const message = error instanceof Error ? error.message : String(error);
      await updateArchiveRow(row.id, {
        ai_status: "failed",
        ai_note: `AI 재분류 실패: ${message}`.slice(0, 500),
      }).catch(() => undefined);
    }
    console.log(`AI_BACKFILL_PROGRESS ${index + 1}/${candidates.length} classified=${classifiedCount} failed=${failedCount}`);
    if (delayMs && index + 1 < candidates.length) await sleep(delayMs);
  }

  return { candidateCount: candidates.length, classifiedCount, failedCount };
}

function recordInserted(
  summary: RunSummary,
  inserted: { title: string; author: string; link: string },
  post: { title: string; author: string; link: string },
  published: boolean,
) {
  summary.insertedCount += 1;
  if (published) summary.publishedCount += 1;
  else summary.reviewPendingCount += 1;
  summary.newPosts.push({
    title: inserted.title || post.title,
    author: inserted.author || post.author,
    link: inserted.link || post.link,
    published,
  });
}

async function collectSeriesEpisodes(
  context: Awaited<ReturnType<typeof createPostypeContext>>["context"],
  catalog: KnownSeries[],
) {
  const budget = { pages: Math.max(0, Number(optionalEnv("SERIES_FOLLOW_MAX_PAGES", "400")) || 0) };
  const targets = seriesToFollow(catalog);
  const links: ProcessTarget[] = [];
  let checked = 0;
  let failed = 0;
  for (const series of targets) {
    if (budget.pages <= 0) break;
    try {
      const episodes = await followNextPosts(
        context,
        series.latest.link || "",
        (link) => matchKnownSeries(link.title, { author: series.latest.author, link: link.url }, [series]) !== null,
        budget,
      );
      links.push(...episodes.map((episode) => ({
        url: episode.url,
        postypePostId: postypePostIdFromUrl(episode.url),
        sourceUrl: SERIES_FOLLOW_SOURCE,
        targetEvidence: `혚쾌 시리즈 ${series.name}`,
      })));
      checked += 1;
    } catch (error) {
      // One unreachable series must not stop the daily sync.
      failed += 1;
      console.warn(`SERIES_FOLLOW_FAILED ${series.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  console.log(`SERIES_FOLLOW ${JSON.stringify({ series: targets.length, checked, failed, episodes: links.length, pagesLeft: budget.pages })}`);
  return links;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function collectConfiguredSourceLinks(context: Awaited<ReturnType<typeof createPostypeContext>>["context"]) {
  const sources = await getEnabledSources();
  if (!sources.length) throw new Error("No enabled postype_sources or POSTYPE_SOURCE_URLS configured.");

  const links: ProcessTarget[] = [];
  for (const source of sources) {
    const found = await collectPostLinks(context, source.source_url, async (link) => {
      const existing = await getExistingArchive(link.url, link.postypePostId);
      if (!existing) return "new";
      return existing.deleted_at ? "deleted" : "known";
    });
    links.push(...found);
    await markSourceChecked(source.source_url);
  }
  return links;
}

function manualPostLink(rawUrl: string): ProcessTarget {
  const url = normalizePostUrl(rawUrl, "https://www.postype.com");
  if (!url) throw new Error("MANUAL_POST_URL is not a valid URL.");
  const parsed = new URL(url);
  const isShortLink = parsed.hostname === "posty.pe";
  const isCanonicalPost = (parsed.hostname === "postype.com" || parsed.hostname.endsWith(".postype.com")) && /\/post\/\d+/.test(parsed.pathname);
  if (!isShortLink && !isCanonicalPost) {
    throw new Error("MANUAL_POST_URL must be a Postype post URL.");
  }
  return {
    url,
    postypePostId: postypePostIdFromUrl(url),
    sourceUrl: "manual-admin",
    targetEvidence: "",
  };
}

main().catch(async (error) => {
  await sendDiscord({
    status: "failed",
    foundCount: 0,
    insertedCount: 0,
    reviewPendingCount: 0,
    publishedCount: 0,
    failedCount: 1,
    errorMessage: error instanceof Error ? error.message : String(error),
    newPosts: [],
  }).catch(() => undefined);
  console.error(error);
  process.exit(1);
});
