import { compactText } from "./utils.js";

export type TitleSeriesInference = {
  isSeries: true;
  seriesName: string;
  seriesVolume: string;
  serializationStatus: "연재중" | "완결";
  statusReason: string;
};

export function inferSeriesFromTitle(title: string): TitleSeriesInference | null {
  const normalizedTitle = compactText(title).replace(/\s+/g, " ").trim();
  if (!normalizedTitle) return null;

  const completionSuffix = /\s*(?:[\[(]\s*(?:完|완결|final)\s*[\])]|(?:완결|final))\s*$/i;
  const isComplete = completionSuffix.test(normalizedTitle);
  const titleWithoutCompletion = normalizedTitle.replace(completionSuffix, "").trim();
  const markerMatch = titleWithoutCompletion.match(/^(.*?)(?:\s*[-–—_:.,]?\s*)(?:[\[(]\s*)?(上|中|下)(?:\s*[\])])?\s*$/);
  const numberedMatch = titleWithoutCompletion.match(
    /^(.*?)(?:\s*[-–—_:.,]?\s*)(?:(?:ep(?:isode)?|chapter|chap|ch|part)\.?\s*)?(?:[\[(]\s*)?(\d{1,3})(?:\s*[\])])?\s*[-–—]?\s*$/i,
  );
  const match = markerMatch || numberedMatch;
  if (!match) return null;

  const volume = String(match[2] || "").trim();
  let seriesName = String(match[1] || "")
    .replace(/^\s*\[[^\]]{1,20}\]\s*/, "")
    .replace(/[\s\-_–—:.,]+$/, "")
    .trim();
  if (!seriesName || /^(?:ep(?:isode)?|chapter|chap|ch|part)$/i.test(seriesName)) seriesName = "";
  if (numberedMatch && /^\d+$/.test(titleWithoutCompletion)) return null;

  return {
    isSeries: true,
    seriesName,
    seriesVolume: volume,
    serializationStatus: isComplete || volume === "下" ? "완결" : "연재중",
    statusReason: `제목의 회차 표기(${volume})를 기준으로 자동 판정`,
  };
}

export function titleSeriesPatch(title: string) {
  const inferred = inferSeriesFromTitle(title);
  if (!inferred) return {};
  return {
    is_series: true,
    series_name: inferred.seriesName || null,
    series_volume: inferred.seriesVolume,
    serialization_status: inferred.serializationStatus,
    status_reason: inferred.statusReason,
  };
}

export type SeriesRow = {
  title: string | null;
  author: string | null;
  link: string | null;
  published_date: string | null;
  series_name: string | null;
  series_volume?: string | null;
  serialization_status: string | null;
  admin_reviewed: boolean | null;
  updated_at?: string | null;
  genres: string | null;
  keywords: string | null;
  top_tags: string | null;
  bottom_tags: string | null;
};

export type KnownSeries = {
  key: string;
  name: string;
  authors: Set<string>;
  isComplete: boolean;
  // Set only when an admin has already published an episode of this series.
  publishedReference: SeriesRow | null;
  latest: SeriesRow;
};

type AuthorSource = { author: string | null; link: string | null };

export function seriesKey(value: string) {
  return String(value || "")
    .replace(/^\s*\[[^\]]{1,20}\]\s*/, "")
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .toLowerCase();
}

// A pen name can change, but the channel stays the same, so either one counts.
export function authorIds(source: AuthorSource) {
  const ids: string[] = [];
  const author = seriesKey(source.author || "");
  if (author) ids.push(author);
  try {
    const url = new URL(source.link || "");
    const handle = url.pathname.match(/^\/@([^/]+)/)?.[1] || url.hostname.match(/^(?!www\.)(.+)\.postype\.com$/)?.[1];
    if (handle) ids.push(`@${handle.toLowerCase()}`);
  } catch {
    // Rows without a usable link are matched by author name only.
  }
  return ids;
}

export function buildSeriesCatalog(rows: SeriesRow[]): KnownSeries[] {
  const catalog: KnownSeries[] = [];
  const newestFirst = [...rows].sort((a, b) => String(b.published_date || "").localeCompare(String(a.published_date || "")));
  for (const row of newestFirst) {
    const name = String(row.series_name || "").trim();
    const key = seriesKey(name);
    const ids = authorIds(row);
    if (!key || !ids.length) continue;
    let series = catalog.find((item) => item.key === key && ids.some((id) => item.authors.has(id)));
    if (!series) {
      series = { key, name, authors: new Set(), isComplete: false, publishedReference: null, latest: row };
      catalog.push(series);
    }
    ids.forEach((id) => series.authors.add(id));
    if (row.serialization_status === "완결") series.isComplete = true;
    if (row.admin_reviewed && !series.publishedReference) {
      series.publishedReference = row;
      series.name = name;
    }
  }
  return catalog;
}

const EPISODE_SUFFIX = /^(?:(?:시즌|season)?(\d{1,2})(?:기|부))?(?:ep|episode|chapter|chap|ch|part)?(\d{1,3}|(?:上|中|下|외전|번외|에필로그|프롤로그|특별편|epilogue|prologue|상|중|하)\d{0,2})?(?:화|편|회)?(?:完|완|완결|final)?$/iu;

// A name ending in digits is skipped, because "261" + "102" may just be a date.
// Finds the archived series a title continues: same author, and a title that is
// the series name followed only by an episode marker.
export function matchKnownSeries(title: string, source: AuthorSource, catalog: KnownSeries[], suggestedName = "") {
  const titleKey = seriesKey(title);
  const suggestedKey = seriesKey(suggestedName);
  const ids = authorIds(source);
  const matches = catalog
    .filter((series) => ids.some((id) => series.authors.has(id)))
    .flatMap((series) => {
      const suffix = titleKey.startsWith(series.key) && !/\d$/.test(series.key) ? titleKey.slice(series.key.length).match(EPISODE_SUFFIX) : null;
      const isEpisode = Boolean(suffix && suffix[0]);
      if (!isEpisode && suggestedKey !== series.key) return [];
      const volume = isEpisode && suffix
        ? [suffix[1] ? `${suffix[1]}기` : "", suffix[2] || ""].filter(Boolean).join(" ")
        : "";
      return [{ series, volume }];
    });
  return matches.sort((a, b) => b.series.key.length - a.series.key.length)[0] || null;
}

export function continuedSeriesPatch(
  title: string,
  match: NonNullable<ReturnType<typeof matchKnownSeries>>,
  publish: boolean,
): Record<string, unknown> {
  const { series, volume } = match;
  const reference = series.publishedReference;
  const inferred = inferSeriesFromTitle(title);
  const seriesVolume = volume || inferred?.seriesVolume || "";
  const complete = series.isComplete || inferred?.serializationStatus === "완결" || seriesVolume === "하";
  return {
    is_series: true,
    series_name: series.name,
    ...(seriesVolume ? { series_volume: seriesVolume } : {}),
    serialization_status: complete ? "완결" : "연재중",
    ...(reference ? {
      genres: reference.genres || "",
      keywords: reference.keywords || "",
      top_tags: reference.top_tags || "",
      bottom_tags: reference.bottom_tags || "",
    } : {}),
    ...(reference && publish ? {
      admin_reviewed: true,
      admin_reviewed_at: new Date().toISOString(),
      status_reason: "이미 공개된 시리즈의 새 회차로 자동 연결·공개",
      // AI-guessed endings are spoilers nobody has checked yet. They stay in
      // ai_suggested_endings for the admin.
      endings: "",
    } : {}),
  };
}

// Series worth checking for new episodes, newest first.
export function seriesToFollow(catalog: KnownSeries[], today = new Date()) {
  const daysSince = (date: string | null) => (today.getTime() - Date.parse(date || "")) / 86_400_000;
  return catalog.filter((series) => {
    if (!series.publishedReference || !series.latest.link) return false;
    return daysSince(series.latest.published_date) <= (series.isComplete ? 180 : 730);
  });
}
