export type Source = {
  id: number;
  source_type: string | null;
  source_url: string;
  enabled: boolean;
};

export type PostLink = {
  url: string;
  postypePostId: number | null;
  sourceUrl: string;
  // The source-page text that proves this link belongs to the target pairing.
  // It is used only while crawling and is never persisted to Supabase.
  targetEvidence: string;
};

export type CrawlStatus = "success" | "access_denied" | "purchase_required" | "error";

export type ExtractedPost = {
  postypePostId: number | null;
  sourceUrl: string;
  link: string;
  title: string;
  author: string;
  publishedDate: string | null;
  bodyText: string;
  // Adult posts show only the title and tags without a verified login.
  bodyLocked: boolean;
  preview: string;
  tags: string[];
  targetEvidence: string;
  isAdult: boolean;
  isPaid: boolean;
  crawlStatus: CrawlStatus;
  crawlError: string | null;
};

export type Classification = {
  genres: string[];
  keywords: string[];
  newGenres: string[];
  newKeywords: string[];
  top: string[];
  bottom: string[];
  isSeries: boolean;
  seriesName: string;
  seriesVolume: string;
  serializationStatus: "단편" | "연재중" | "완결";
  statusReason: string;
  isAdult: boolean;
  isPaid: boolean;
  endings: string[];
  confidence: number;
  note: string;
};

export type RunSummary = {
  status: "success" | "partial_success" | "failed";
  foundCount: number;
  insertedCount: number;
  reviewPendingCount: number;
  failedCount: number;
  errorMessage?: string;
  newPosts: Array<{ title: string; author: string; link: string }>;
};
