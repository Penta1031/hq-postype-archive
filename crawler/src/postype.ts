import type { BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import { compactText, normalizePostUrl, parseAuthState, postypePostIdFromUrl, todayIsoDate, uniqueBy } from "./utils.js";
import type { ExtractedPost, PostLink } from "./types.js";

export async function createPostypeContext() {
  const authState = process.env.POSTYPE_AUTH_STATE ? parseAuthState(process.env.POSTYPE_AUTH_STATE) : undefined;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    storageState: authState,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
  });
  return { browser, context };
}

type KnownState = "new" | "known" | "deleted";

// Postype search shows 12 posts per page, newest first. Keep turning pages
// until almost every recent post is already archived, so posts pushed to later
// pages while the crawler was off are still picked up.
const MAX_PAGES = 20;
const CAUGHT_UP_WINDOW = 24;
const CAUGHT_UP_KNOWN = 22;

export function isCaughtUp(states: KnownState[]) {
  const recent = states.slice(-CAUGHT_UP_WINDOW);
  return recent.length === CAUGHT_UP_WINDOW
    && recent.filter((state) => state !== "new").length >= CAUGHT_UP_KNOWN;
}

export function sourcePageUrl(sourceUrl: string, pageNumber: number) {
  if (pageNumber === 1) return sourceUrl;
  const url = new URL(sourceUrl);
  if (!url.pathname.startsWith("/search/post")) return "";
  url.searchParams.set("page", String(pageNumber));
  return url.toString();
}

export async function collectPostLinks(
  context: BrowserContext,
  sourceUrl: string,
  lookup: (link: PostLink) => Promise<KnownState>,
  fullScan = false,
) {
  const page = await context.newPage();
  const seen = new Set<string>();
  const states: KnownState[] = [];
  const postLinks: PostLink[] = [];
  let pages = 0;
  // Stays 0 when the saved login has expired, because search then hides adult posts.
  let adult = 0;
  let stopReason = "max_pages";
  try {
    for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
      const url = sourcePageUrl(sourceUrl, pageNumber);
      if (!url) { stopReason = "single_page"; break; }
      const fresh = (await openAndReadPostLinks(page, url, sourceUrl)).filter((link) => !seen.has(link.url));
      pages = pageNumber;
      for (const link of fresh) {
        seen.add(link.url);
        if (/(?:^|\s)성인(?:\s|$)/.test(link.targetEvidence)) adult += 1;
        const state = await lookup(link);
        states.push(state);
        // Posts an admin deleted must not come back.
        if (state === "deleted") continue;
        postLinks.push(link);
      }
      if (!fresh.length) { stopReason = "end_of_feed"; break; }
      if (!fullScan && isCaughtUp(states)) { stopReason = "caught_up"; break; }
    }
    console.log(`SOURCE_SCAN ${JSON.stringify({
      pages, stopReason, seen: seen.size, adult,
      new: states.filter((state) => state === "new").length,
      deleted: states.filter((state) => state === "deleted").length,
      sourceUrl,
    })}`);
    return postLinks;
  } finally {
    await page.close();
  }
}

async function openAndReadPostLinks(page: Page, url: string, sourceUrl: string) {
  // Postype occasionally navigates on its own while loading, which breaks the
  // read. One reload is enough to recover.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await settleAndScroll(page);
      return uniqueBy(await readPostLinks(page, sourceUrl), (item) => item.url);
    } catch (error) {
      if (attempt >= 3) throw error;
      console.warn(`SOURCE_RETRY ${attempt}: ${error instanceof Error ? error.message : String(error)}`);
      await page.waitForTimeout(3000);
    }
  }
}

export type ChannelCard = { href: string; title: string; text: string; date: string; adult: boolean };

// Search hides adult posts once the saved login expires, but an author's own
// channel still lists them. Only those posts are picked up here; everything
// else keeps coming from search.
export function selectChannelCards(cards: ChannelCard[], excludeWords: string[], since: string) {
  return cards.filter((card) => {
    if (!card.adult || !/\/post\/\d+/.test(card.href)) return false;
    const date = parsePostypeDate(card.date);
    // Recent posts show a relative time ("6일 전") instead of a date.
    if (date ? date < since : !card.date) return false;
    if (PROMOTION_MARKERS.test(card.text)) return false;
    if (excludeWords.some((word) => card.text.includes(word))) return false;
    return hasHyeopkwaeEvidence(card.text);
  });
}

export async function collectChannelAdultLinks(
  context: BrowserContext,
  handles: string[],
  excludeWords: string[],
  since: string,
) {
  const page = await context.newPage();
  const links: Array<PostLink & { title: string; handle: string }> = [];
  let failed = 0;
  let empty = 0;
  try {
    for (const handle of handles) {
      const channelUrl = `https://www.postype.com/${handle}?activity-type=post`;
      try {
        await page.goto(channelUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await page.locator("article a[href*='/post/']").first().waitFor({ timeout: 10_000 }).catch(() => undefined);
        await page.waitForTimeout(500);
        const cards: ChannelCard[] = await page.locator("article").evaluateAll((articles) => articles.map((article) => {
          const heading = article.querySelector("a[href*='/post/']") as HTMLAnchorElement | null;
          return {
            href: heading?.href || "",
            title: (article.querySelector("h2")?.textContent || "").trim(),
            text: (article as HTMLElement).innerText || "",
            date: (article.querySelector("time")?.textContent || "").trim(),
            adult: Array.from(article.querySelectorAll("*"))
              .some((node) => !node.children.length && (node.textContent || "").trim() === "성인"),
          };
        }));
        if (!cards.length) empty += 1;
        for (const card of selectChannelCards(cards, excludeWords, since)) {
          const url = normalizePostUrl(card.href, channelUrl);
          links.push({
            url,
            postypePostId: postypePostIdFromUrl(url),
            sourceUrl: channelUrl,
            targetEvidence: compactText(card.text, 2_500),
            title: card.title,
            handle,
          });
        }
      } catch (error) {
        failed += 1;
        console.warn(`CHANNEL_FAILED ${handle}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    console.log(`CHANNEL_SCAN ${JSON.stringify({ channels: handles.length, failed, empty, adultPosts: links.length })}`);
    return uniqueBy(links, (item) => item.url);
  } finally {
    await page.close();
  }
}

async function settleAndScroll(page: Page) {
  await page.waitForTimeout(1500);
  for (let index = 0; index < 4; index += 1) {
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(900);
  }
}

async function readPostLinks(page: Page, sourceUrl: string) {
  const candidates = await page.locator("a[href]").evaluateAll((links) =>
    links.map((link) => {
      const anchor = link as HTMLAnchorElement;
      let cardText = (anchor.innerText || anchor.textContent || "").trim();
      let parent = anchor.parentElement;
      for (let depth = 0; depth < 5 && parent; depth += 1, parent = parent.parentElement) {
        const text = (parent.innerText || "").trim();
        if (text.length >= cardText.length && text.length <= 1600) cardText = text;
        if (parent.matches("article, li")) break;
      }
      const sectionText = (anchor.closest("section")?.textContent || "").trim();
      return {
        href: anchor.href,
        contextText: [cardText, sectionText.length <= 2500 ? sectionText : ""].filter(Boolean).join("\n"),
      };
    })
  );
  const postLinks: PostLink[] = [];
  for (const candidate of candidates) {
    const url = normalizePostUrl(candidate.href, sourceUrl);
    if (!url || !/\/post\/\d+/.test(url) || isPromotionalCandidate(url, candidate.contextText)) continue;
    // A source feed can include recommended or unrelated links. Only keep a
    // link when the card/source context explicitly identifies it as 혚쾌.
    if (!hasHyeopkwaeEvidence(candidate.contextText)) continue;
    postLinks.push({
      url,
      postypePostId: postypePostIdFromUrl(url),
      sourceUrl,
      targetEvidence: compactText(candidate.contextText, 2_500),
    });
  }
  return uniqueBy(postLinks, (item) => item.url);
}

const PROMOTION_MARKERS = /(?:^|\s)광고(?:\s|$)|프로모션|협찬|제휴|공동\s*구매|공구|굿즈\s*(?:판매|공구|예약|출시)|(?:판매|모집)\s*(?:공지|안내)|포스타입\s*(?:공식|이벤트|프로모션|포인트)|포인트\s*충전|보너스\s*코인|세계관\s*메이커|오픈\s*채널\s*랭킹|공식\s*커뮤니티|재방문\s*많은\s*리퀘스트|좋아서\s*또\s*왔어요|바라바라/iu;
const FEED_SECTION_MARKERS = /이\s*채널(?:의)?\s*(?:글|포스트|인기글|추천)|채널\s*(?:추천|랭킹)|추천\s*(?:글|포스트|작품)|함께\s*보면\s*좋은\s*글|이런\s*글은\s*어때요|지금\s*뜨는\s*글|실시간\s*인기/iu;
const HYEOPKWAE_MARKER = /[혚혜]\s*쾌/iu;
const SEUNGHYUB_MARKER = /이\s*승\s*협/iu;
const HWESEUNG_MARKER = /유\s*회\s*승/iu;

function isPromotionalCandidate(url: string, contextText: string) {
  const pathname = new URL(url).pathname.toLowerCase();
  if (/\/@(?:postype|postype_official|barabara[^/]*)(?:\/|$)/.test(pathname)) return true;
  return PROMOTION_MARKERS.test(contextText) || FEED_SECTION_MARKERS.test(contextText);
}

function hasHyeopkwaeEvidence(value: string) {
  return HYEOPKWAE_MARKER.test(value) || (SEUNGHYUB_MARKER.test(value) && HWESEUNG_MARKER.test(value));
}

export function isExcludedPost(post: ExtractedPost) {
  const pathname = new URL(post.link).pathname.toLowerCase();
  if (/\/@(?:postype|postype_official|barabara[^/]*)(?:\/|$)/.test(pathname)) return true;
  const author = cleanAuthor(post.author).toLowerCase();
  if (["포스타입", "postype"].includes(author) || author.includes("바라바라")) return true;
  const metadata = [post.title, post.author, post.tags.join(" "), post.targetEvidence].join("\n");
  if (PROMOTION_MARKERS.test(metadata)) return true;
  // Re-check after opening the post. The pairing must be explicitly visible
  // either in its own metadata/body or in the source-card evidence.
  return !hasHyeopkwaeEvidence([metadata, post.bodyText].join("\n"));
}

export async function extractPost(context: BrowserContext, link: PostLink): Promise<ExtractedPost> {
  const page = await context.newPage();
  try {
    const response = await page.goto(link.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(1500);
    const status = response?.status() || 0;
    if (status >= 400) return deniedPost(link, "error", `HTTP ${status}`);
    const resolvedLink = normalizePostUrl(page.url(), link.url) || link.url;
    const resolvedPostId = link.postypePostId || postypePostIdFromUrl(resolvedLink);

    const rawText = compactText(await page.locator("body").innerText({ timeout: 10_000 }).catch(() => ""), 6000);
    const accessStatus = accessProblem(rawText);
    const bodyText = await extractBodyText(page);

    if (accessStatus && bodyText.length < 500) {
      return deniedPost(link, accessStatus, accessStatus === "purchase_required" ? "구매 또는 유료 열람이 필요합니다." : "현재 로그인 세션으로 열람할 수 없습니다.");
    }

    const structured = await extractStructuredMetadata(page);
    const title = structured.title || await firstText(page, [
      "h1",
      "meta[property='og:title']",
      "meta[name='twitter:title']",
      "[class*='title']",
    ], "content");
    const author = structured.author || await extractAuthor(page, title);
    const publishedDate = structured.publishedDate || await extractPublishedDate(page);
    const tags = await page.locator("a[href*='tag'], a[href*='keyword'], a[href*='search']").evaluateAll((nodes) =>
      nodes
        .map((node) => (node.textContent || "").trim())
        .filter((text) => text && text.length <= 30)
        .slice(0, 30)
    ).catch(() => []);

    return {
      postypePostId: resolvedPostId,
      sourceUrl: link.sourceUrl,
      link: resolvedLink,
      title: cleanTitle(title) || `포스타입 글 ${resolvedPostId || ""}`.trim(),
      author: cleanAuthor(author),
      publishedDate: parsePostypeDate(publishedDate) || todayIsoDate(publishedDate),
      bodyText,
      bodyLocked: isAdultLocked(rawText),
      preview: "",
      tags: [...new Set(tags)],
      targetEvidence: link.targetEvidence,
      isAdult: await extractAdultStatus(page, resolvedPostId),
      isPaid: await extractPaidStatus(page, resolvedPostId, accessStatus === "purchase_required"),
      crawlStatus: "success",
      crawlError: null,
    };
  } catch (error) {
    return deniedPost(link, "error", error instanceof Error ? error.message : String(error));
  } finally {
    await page.close();
  }
}

async function extractAdultStatus(page: Page, postypePostId: number | null) {
  const scripts = await page.locator("script").allTextContents().catch(() => []);
  const structuredValue = adultStatusFromSerialized(scripts.join("\n"), postypePostId);
  if (structuredValue !== null) return structuredValue;

  // Postype renders a short, standalone "성인" badge next to the post
  // heading when structured state is unavailable. Do not scan the whole page:
  // navigation/footer copy and the post body can legitimately contain the word.
  return page.locator("main, article").first().evaluate((root) =>
    Array.from(root.querySelectorAll("span, strong, em, small, [aria-label], [title]"))
      .some((element) => {
        const visibleText = (element.textContent || "").trim();
        const label = `${element.getAttribute("aria-label") || ""} ${element.getAttribute("title") || ""}`.trim();
        return visibleText === "성인" || /^(?:성인|19세|19금|adult)$/i.test(label);
      })
  ).catch(() => false);
}

export function adultStatusFromSerialized(serialized: string, postypePostId: number | null) {
  const normalized = serialized.replace(/\\"/g, '"');
  const start = postypePostId
    ? normalized.indexOf(`"postId":${postypePostId}`)
    : 0;
  if (start < 0) return null;
  const match = normalized.slice(start, start + 20_000).match(/"adult"\s*:\s*(true|false)/i);
  return match ? match[1].toLowerCase() === "true" : null;
}

async function extractPaidStatus(page: Page, postypePostId: number | null, fallback: boolean) {
  const scripts = await page.locator("script").allTextContents().catch(() => []);
  return paidStatusFromSerialized(scripts.join("\n"), postypePostId) ?? fallback;
}

// Free posts also show a donation button and prices of other posts, so only the
// price stored with this post counts.
export function paidStatusFromSerialized(serialized: string, postypePostId: number | null) {
  if (!postypePostId) return null;
  const normalized = serialized.replace(/\\"/g, '"');
  const start = normalized.indexOf(`"postId":${postypePostId}`);
  if (start < 0) return null;
  const match = normalized.slice(start, start + 20_000).match(/"price"\s*:\s*(\d+)/);
  return match ? Number(match[1]) > 0 : null;
}

async function extractStructuredMetadata(page: Page) {
  const scripts = await page.locator("script[type='application/ld+json']").allTextContents().catch(() => []);
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const post = items.find((item) => item && ["BlogPosting", "Article"].includes(item["@type"]));
      if (!post) continue;
      return {
        title: String(post.headline || post.name || "").trim(),
        author: String(post.author?.name || "").trim(),
        publishedDate: String(post.datePublished || "").trim(),
      };
    } catch (_) {
      // Ignore unrelated or malformed structured-data blocks.
    }
  }
  return { title: "", author: "", publishedDate: "" };
}

async function extractBodyText(page: Page) {
  const paragraphText = await page.locator("article p, main p").evaluateAll((nodes) =>
    nodes.map((node) => (node.textContent || "").trim()).filter(Boolean).join("\n\n")
  ).catch(() => "");
  const compactedParagraphs = compactText(paragraphText, 40_000);
  if (compactedParagraphs.length > 300) return compactedParagraphs;

  for (const selector of ["article", "main", "[class*='content']", "[class*='post']", "body"]) {
    const text = await page.locator(selector).first().innerText({ timeout: 4000 }).catch(() => "");
    const compacted = compactText(text, 40_000);
    if (compacted.length > 300) return compacted;
  }
  return "";
}

async function extractAuthor(page: Page, title: string) {
  const bodyText = await page.locator("body").innerText({ timeout: 4000 }).catch(() => "");
  const lines = bodyText.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const titleLine = cleanTitle(title);
  const titleIndex = lines.findIndex((line) => cleanTitle(line) === titleLine);
  const searchStart = titleIndex >= 0 ? titleIndex + 1 : 0;
  const candidates = lines.slice(searchStart, searchStart + 8);
  const dateIndex = candidates.findIndex((line) => /\d{4}\.\s*\d{1,2}\.\s*\d{1,2}/.test(line));
  const beforeDate = dateIndex >= 0 ? candidates.slice(0, dateIndex) : candidates;
  const author = beforeDate
    .filter((line) => line !== titleLine)
    .filter((line) => !/조회|댓글|좋아요|구독|공유|설정|^\W+$/.test(line))
    .filter((line) => line.length <= 30)
    .at(-1);

  if (author) return author;

  return firstText(page, [
    "meta[name='author']",
    "meta[property='article:author']",
    "meta[name='twitter:creator']",
  ], "content");
}

async function extractPublishedDate(page: Page) {
  const datetime = await firstText(page, ["time[datetime]", "time"], "datetime");
  if (datetime) return datetime;
  const text = await page.locator("body").innerText({ timeout: 4000 }).catch(() => "");
  const match = text.match(/\d{4}\.\s*\d{1,2}\.\s*\d{1,2}\.?/);
  return match ? match[0] : "";
}

async function firstText(page: Page, selectors: string[], attr?: string) {
  for (const selector of selectors) {
    const locator = page.locator(selector).first();
    const value = attr ? await locator.getAttribute(attr).catch(() => "") : "";
    if (value?.trim()) return value.trim();
    const text = await locator.innerText({ timeout: 2000 }).catch(() => "");
    if (text?.trim()) return text.trim();
  }
  return "";
}

export function isAdultLocked(text: string) {
  return /성인\s*콘텐츠는\s*본인\s*인증/.test(text);
}

function accessProblem(text: string) {
  if (/구매해야|구매 후|유료 글|결제가 필요|판매 중지/.test(text)) return "purchase_required" as const;
  if (/로그인이 필요|열람할 수 없|접근할 수 없|권한이 없|비공개/.test(text)) return "access_denied" as const;
  return null;
}

function deniedPost(link: PostLink, status: ExtractedPost["crawlStatus"], message: string): ExtractedPost {
  return {
    postypePostId: link.postypePostId,
    sourceUrl: link.sourceUrl,
    link: link.url,
    title: `접근 불가 글 ${link.postypePostId || ""}`.trim(),
    author: "",
    publishedDate: null,
    bodyText: "",
    bodyLocked: false,
    preview: "",
    tags: [],
    targetEvidence: link.targetEvidence,
    isAdult: false,
    isPaid: status === "purchase_required",
    crawlStatus: status,
    crawlError: message,
  };
}

function cleanTitle(value: string) {
  return value
    .replace(/\s*-\s*Postype.*$/i, "")
    .replace(/\s*[:•|]\s*[^:•|]+$/u, "")
    .trim();
}

function cleanAuthor(value: string) {
  return value.replace(/^@/, "").replace(/^작성자\s*/u, "").trim();
}

function parsePostypeDate(value: string) {
  const match = value.match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})/);
  if (!match) return null;
  const [, year, month, day] = match;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}
