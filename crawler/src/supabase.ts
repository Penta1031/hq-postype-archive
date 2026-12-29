import { createClient } from "@supabase/supabase-js";
import { inferSeriesFromTitle, titleSeriesPatch } from "./series.js";
import { optionalEnv, requiredEnv, uniqueBy } from "./utils.js";
import type { ExtractedPost, Source } from "./types.js";

const supabaseUrl = requiredEnv("SUPABASE_URL");
const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
export const tableName = optionalEnv("SUPABASE_TABLE", "postype_archive");

export const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false },
});

export async function getEnabledSources() {
  const { data, error } = await supabase
    .from("postype_sources")
    .select("id, source_type, source_url, enabled")
    .eq("enabled", true)
    .order("id", { ascending: true });

  if (error) throw error;
  const sources = (data || []) as Source[];
  const fallback = process.env.POSTYPE_SOURCE_URLS?.split(/\s*,\s*/).filter(Boolean) || [];
  return sources.length ? sources : fallback.map((source_url, index) => ({
    id: index + 1,
    source_type: "env",
    source_url,
    enabled: true,
  }));
}

export async function getFilterConfig() {
  const { data, error } = await supabase
    .from("postype_filter_config")
    .select("group_name, options")
    .order("group_name", { ascending: true });
  if (error) {
    console.warn(`Filter config unavailable; using built-in options: ${error.message}`);
    return [];
  }
  return (data || []) as Array<{ group_name: string; options: unknown }>;
}

export function archiveTitleKey(title: string) {
  return title.replace(/^\s*\[[^\]]{1,20}\]\s*/, "").replace(/\s+/g, "").toLowerCase();
}

// Channels of authors with at least one published post, plus the titles already
// archived per author. Some rows only have a posty.pe short link, so the title
// is needed to avoid adding the same post twice.
export async function getArchivedChannels() {
  const handles = new Map<string, Set<string>>();
  const titlesByAuthor = new Map<string, Set<string>>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from(tableName)
      .select("title, author, link, admin_reviewed")
      .is("deleted_at", null)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    for (const row of data || []) {
      const author = String(row.author || "").trim();
      if (!titlesByAuthor.has(author)) titlesByAuthor.set(author, new Set());
      titlesByAuthor.get(author)?.add(archiveTitleKey(String(row.title || "")));
      const handle = String(row.link || "").match(/postype\.com\/(@[^/?#]+)/)?.[1];
      if (!handle || !row.admin_reviewed) continue;
      if (!handles.has(handle)) handles.set(handle, new Set());
      handles.get(handle)?.add(author);
    }
    if ((data || []).length < 1000) break;
  }
  return [...handles].map(([handle, authors]) => ({
    handle,
    titles: new Set([...authors].flatMap((author) => [...(titlesByAuthor.get(author) || [])])),
  }));
}

export async function markSourceChecked(sourceUrl: string) {
  await supabase
    .from("postype_sources")
    .update({ last_checked_at: new Date().toISOString() })
    .eq("source_url", sourceUrl);
}

export async function createRun() {
  const { data, error } = await supabase
    .from("crawl_runs")
    .insert({ status: "running", started_at: new Date().toISOString() })
    .select("id")
    .single();
  if (error) throw error;
  return data.id as number;
}

export async function finishRun(runId: number, patch: Record<string, unknown>) {
  const { error } = await supabase
    .from("crawl_runs")
    .update({ ...patch, finished_at: new Date().toISOString() })
    .eq("id", runId);
  if (error) throw error;
}

export async function postAlreadyExists(link: string, postypePostId: number | null) {
  return Boolean(await getExistingArchive(link, postypePostId));
}

export async function getExistingArchive(link: string, postypePostId: number | null) {
  if (postypePostId) {
    const { data, error } = await supabase
      .from(tableName)
      .select("id, title, author, link, ai_status, crawl_status, admin_reviewed, deleted_at")
      .eq("postype_post_id", postypePostId)
      .limit(1);
    if (error) throw error;
    if (data?.length) return data[0];
  }

  const { data, error } = await supabase
    .from(tableName)
    .select("id, title, author, link, ai_status, crawl_status, admin_reviewed, deleted_at")
    .eq("link", link)
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

export async function insertArchiveRow(post: ExtractedPost, extra: Record<string, unknown>) {
  const row: Record<string, unknown> = {
    source_row_number: post.postypePostId ? `postype-${post.postypePostId}` : `postype-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    postype_post_id: post.postypePostId,
    title: post.title || `포스타입 글 ${post.postypePostId || post.link}`,
    author: post.author || "",
    published_date: post.publishedDate,
    link: post.link,
    source_url: post.sourceUrl,
    category: "글",
    is_paid: post.isPaid,
    is_adult: post.isAdult,
    preview: post.preview,
    crawl_status: post.crawlStatus,
    crawl_error: post.crawlError,
    crawled_at: new Date().toISOString(),
    discovered_at: new Date().toISOString(),
    admin_reviewed: false,
    deleted_at: null,
    ...extra,
  };

  const { data, error } = await supabase
    .from(tableName)
    .upsert(row, { onConflict: "link" })
    .select("id, title, author, link, ai_status")
    .single();

  if (error) throw error;
  if (row.serialization_status === "완결" && typeof row.series_name === "string" && row.series_name.trim()) {
    await markSeriesComplete(row.series_name, String(row.author || ""));
  }
  return data;
}

// Different authors can use the same series name.
async function markSeriesComplete(seriesName: string, author: string) {
  if (!author.trim()) return 0;
  const { data, error } = await supabase
    .from(tableName)
    .update({ serialization_status: "완결" })
    .eq("series_name", seriesName.trim())
    .eq("author", author.trim())
    .is("deleted_at", null)
    .select("id");
  if (error) throw error;
  return (data || []).length;
}

export async function updateArchiveRow(id: number, patch: Record<string, unknown>) {
  const { data, error } = await supabase
    .from(tableName)
    .update(patch)
    .eq("id", id)
    .select("id, title, author, link, ai_status")
    .single();

  if (error) throw error;
  return data;
}

export async function getUnreviewedAiCandidates(includeSkipped: boolean, limit: number) {
  const { data, error } = await supabase
    .from(tableName)
    .select("id, postype_post_id, link, source_url, ai_status")
    .eq("admin_reviewed", false)
    .or("crawl_status.eq.success,crawl_status.is.null")
    .not("link", "is", null)
    .is("deleted_at", null)
    .order("id", { ascending: true })
    .limit(Math.max(1, Math.min(limit, 5000)));
  if (error) throw error;
  const retryable = includeSkipped ? new Set(["", "pending", "skipped", "failed"]) : new Set(["failed"]);
  return (data || []).filter((row) => String(row.link || "").trim() && retryable.has(String(row.ai_status || ""))) as Array<{
    id: number;
    postype_post_id: number | null;
    link: string;
    source_url: string | null;
    ai_status: string | null;
  }>;
}

type UnreviewedSeriesCandidate = {
  id: number;
  title: string;
  author: string | null;
  is_series: boolean | null;
  serialization_status: string | null;
};

export async function backfillUnreviewedTitleSeries() {
  const { data, error } = await supabase
    .from(tableName)
    .select("id, title, author, is_series, serialization_status")
    .eq("admin_reviewed", false)
    .is("deleted_at", null)
    .order("id", { ascending: true })
    .limit(5000);
  if (error) throw error;

  const inferredRows = ((data || []) as UnreviewedSeriesCandidate[])
    .map((row) => ({ row, inferred: inferSeriesFromTitle(row.title) }))
    .filter((item) => Boolean(item.inferred));
  const candidates = inferredRows
    .filter(({ row, inferred }) => Boolean(inferred) && (
      !row.is_series
      || (inferred?.seriesVolume === "下" && row.serialization_status !== "완결")
    ));

  for (const { row } of candidates) {
    const { error: updateError } = await supabase
      .from(tableName)
      .update(titleSeriesPatch(row.title))
      .eq("id", row.id)
      .eq("admin_reviewed", false)
      .is("deleted_at", null);
    if (updateError) throw updateError;
  }

  const completedSeries = uniqueBy(inferredRows
    .filter(({ inferred }) => inferred?.seriesVolume === "下" && inferred.seriesName)
    .map(({ row, inferred }) => ({ seriesName: inferred?.seriesName || "", author: String(row.author || "") })),
    (item) => JSON.stringify(item));
  const completedSeriesNames = completedSeries.map((item) => item.seriesName);
  let completedRows = 0;
  for (const { seriesName, author } of completedSeries) {
    completedRows += await markSeriesComplete(seriesName, author);
  }

  return {
    scannedCount: (data || []).length,
    updatedCount: candidates.length,
    completedSeriesCount: completedSeriesNames.length,
    completedRows,
    completedSeriesNames,
    updated: candidates.map(({ row, inferred }) => ({
      id: row.id,
      title: row.title,
      seriesName: inferred?.seriesName || "",
      seriesVolume: inferred?.seriesVolume || "",
      serializationStatus: inferred?.serializationStatus || "",
    })),
  };
}

type SeriesFilters = {
  genres: string;
  keywords: string;
  top_tags: string;
  bottom_tags: string;
};

type SeriesFilterRow = SeriesFilters & {
  id: number;
  admin_reviewed: boolean;
  updated_at: string;
};

export async function unifySeriesFilters(seriesName: string) {
  const normalizedName = seriesName.trim();
  if (!normalizedName) return null;
  const { data, error } = await supabase
    .from(tableName)
    .select("id, genres, keywords, top_tags, bottom_tags, admin_reviewed, updated_at")
    .eq("series_name", normalizedName)
    .is("deleted_at", null)
    .order("admin_reviewed", { ascending: false })
    .order("updated_at", { ascending: false });
  if (error) throw error;
  const rows = (data || []) as SeriesFilterRow[];
  if (!rows.length) return null;

  const reviewed = rows.find((row) => row.admin_reviewed);
  const canonical: SeriesFilters = reviewed
    ? {
      genres: String(reviewed.genres || ""),
      keywords: String(reviewed.keywords || ""),
      top_tags: String(reviewed.top_tags || ""),
      bottom_tags: String(reviewed.bottom_tags || ""),
    }
    : {
      genres: mergeSeriesTags(rows, "genres", 8),
      keywords: mergeSeriesTags(rows, "keywords", 12),
      top_tags: mergeSeriesTags(rows, "top_tags", 8),
      bottom_tags: mergeSeriesTags(rows, "bottom_tags", 8),
    };

  const { error: updateError } = await supabase
    .from(tableName)
    .update({
      ...canonical,
      series_columns_unified: true,
      series_columns_unified_note: reviewed
        ? "관리자 검수 회차 기준으로 시리즈 필터 자동 통일"
        : "동일 시리즈 회차의 필터를 자동 통합해 통일",
    })
    .eq("series_name", normalizedName)
    .is("deleted_at", null);
  if (updateError) throw updateError;
  return canonical;
}

function mergeSeriesTags(rows: SeriesFilterRow[], field: keyof SeriesFilters, limit: number) {
  const values = rows.flatMap((row) => String(row[field] || "").split(/[,，、\n]/));
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].slice(0, limit).join(", ");
}
