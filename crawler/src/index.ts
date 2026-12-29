import { sendDiscord } from "./discord.js";
import { classificationRow, classifyPost, configureFilterTaxonomy } from "./classify.js";
import { collectChannelAdultLinks, collectPostLinks, createPostypeContext, extractPost, isExcludedPost } from "./postype.js";
import { titleSeriesPatch } from "./series.js";
import { archiveTitleKey, backfillUnreviewedTitleSeries, createRun, finishRun, getArchivedChannels, getEnabledSources, getExistingArchive, getFilterConfig, getUnreviewedAiCandidates, insertArchiveRow, markSourceChecked, updateArchiveRow } from "./supabase.js";
import type { RunSummary } from "./types.js";
import { normalizePostUrl, optionalEnv, postypePostIdFromUrl, truthyEnv, uniqueBy } from "./utils.js";

type ProcessTarget = {
  url: string;
  postypePostId: number | null;
  sourceUrl: string;
  targetEvidence: string;
};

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
    newPosts: [],
  };

  const { browser, context } = await createPostypeContext();
  try {
    configureFilterTaxonomy(await getFilterConfig());
    const runFullAiBackfill = truthyEnv("AI_BACKFILL_UNREVIEWED");
    const retryFailedAi = truthyEnv("RETRY_FAILED_AI", true);
    if (runFullAiBackfill || retryFailedAi) {
      const result = await classifyExistingUnreviewed(context, runFullAiBackfill);
      summary.reviewPendingCount += result.classifiedCount;
      summary.failedCount += result.failedCount;
      console.log(`AI_BACKFILL ${JSON.stringify(result)}`);
    }

    const manualPostUrl = optionalEnv("MANUAL_POST_URL");
    const links: ProcessTarget[] = manualPostUrl
      ? manualPostUrl.split(/[\s,]+/).map((url) => url.trim()).filter(Boolean).map(manualPostLink)
      : await collectConfiguredSourceLinks(context);

    const candidates = uniqueBy(links, (item) => item.postypePostId ? String(item.postypePostId) : item.url);
    const newLinks: ProcessTarget[] = [];
    for (const link of candidates) {
      const existing = await getExistingArchive(link.url, link.postypePostId);
      // A post an admin deleted stays deleted unless its link is entered by hand.
      if (!existing || (manualPostUrl && existing.deleted_at)) newLinks.push(link);
    }

    // Oldest first, so a final volume marks the earlier ones complete.
    newLinks.sort((a, b) => (a.postypePostId || 0) - (b.postypePostId || 0));

    summary.foundCount = newLinks.length;

    for (const link of newLinks) {
      const post = await extractPost(context, link);
      try {
        if (isExcludedPost(post)) {
          summary.foundCount = Math.max(0, summary.foundCount - 1);
          continue;
        }
        if (post.crawlStatus !== "success") {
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
        if (post.bodyLocked) {
          aiPatch = {
            ai_status: "skipped",
            ai_note: "성인 글이라 본문을 읽지 못해 AI 분류 생략",
            is_adult: true,
            ...titleSeriesPatch(post.title),
          };
        } else try {
          aiPatch = classificationRow(await classifyPost(post));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          aiPatch = { ai_status: "failed", ai_note: `AI 분류 실패: ${message}`.slice(0, 500) };
          summary.failedCount += 1;
        }
        const inserted = await insertArchiveRow(post, { ...aiPatch, admin_reviewed: false });
        summary.insertedCount += 1;
        summary.reviewPendingCount += 1;
        summary.newPosts.push({
          title: inserted.title || post.title,
          author: inserted.author || post.author,
          link: inserted.link || post.link,
        });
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
      // Nothing to classify until the Postype login is renewed.
      if (post.bodyLocked) continue;
      if (isExcludedPost(post)) {
        await updateArchiveRow(row.id, { ai_status: "excluded", ai_note: "제외 대상 글로 AI 분류 생략" });
        continue;
      }
      await updateArchiveRow(row.id, {
        ...classificationRow(await classifyPost(post)),
        is_paid: post.isPaid,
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
    }, truthyEnv("AI_BACKFILL_UNREVIEWED"));
    links.push(...found);
    await markSourceChecked(source.source_url);
  }
  const excludeWords = sources.flatMap((source) =>
    (new URL(source.source_url).searchParams.get("exclude_keywords") || "").split(/\s+/).filter(Boolean));
  links.push(...await collectNewChannelLinks(context, [...new Set(excludeWords)]));
  return links;
}

// Adult posts stopped arriving from search after this date.
const CHANNEL_SCAN_SINCE = "2026-08-28";
const CHANNEL_NEW_LIMIT = 60;

async function collectNewChannelLinks(
  context: Awaited<ReturnType<typeof createPostypeContext>>["context"],
  excludeWords: string[],
) {
  const channels = await getArchivedChannels();
  const found = await collectChannelAdultLinks(context, channels.map((item) => item.handle), excludeWords, CHANNEL_SCAN_SINCE);
  const fresh: ProcessTarget[] = [];
  for (const link of found) {
    // Known and admin-deleted posts are both left alone.
    if (await getExistingArchive(link.url, link.postypePostId)) continue;
    const titles = channels.find((item) => item.handle === link.handle)?.titles;
    if (titles?.has(archiveTitleKey(link.title))) continue;
    console.log(`CHANNEL_NEW ${link.handle} ${link.title}`);
    fresh.push(link);
  }
  if (fresh.length > CHANNEL_NEW_LIMIT) console.warn(`CHANNEL_CAPPED ${fresh.length} -> ${CHANNEL_NEW_LIMIT}`);
  return fresh.slice(0, CHANNEL_NEW_LIMIT);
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
    failedCount: 1,
    errorMessage: error instanceof Error ? error.message : String(error),
    newPosts: [],
  }).catch(() => undefined);
  console.error(error);
  process.exit(1);
});
