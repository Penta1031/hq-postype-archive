// Read-only check of the collab channel. Writes nothing.
import { createPostypeContext, extractPost } from "./postype.js";
import { supabase } from "./supabase.js";
const { browser, context } = await createPostypeContext();
const { data } = await supabase.from("postype_archive").select("id,title,link,published_date,is_paid,is_adult,category")
  .is("deleted_at", null).like("link", "%/@hq-collab9295/%").lt("published_date", "2026-12-01").order("id");
console.log(`CHECK_ROWS ${data?.length}`);
for (const r of data || []) {
  const p = await extractPost(context, { url: r.link, postypePostId: Number(r.link.match(/post\/(\d+)/)?.[1]), sourceUrl: "", targetEvidence: "" });
  const page = await context.newPage();
  await page.goto(r.link, { waitUntil: "domcontentloaded" }).catch(() => undefined);
  await page.waitForTimeout(1200);
  const series = await page.locator("h4").first().innerText({ timeout: 3000 }).catch(() => "");
  await page.close();
  console.log(`CHECK_ROW ${JSON.stringify([r.id, r.title.slice(0, 30), p.crawlStatus, series, r.category, "paid", r.is_paid, p.isPaid, "adult", r.is_adult, p.isAdult, r.published_date, p.publishedDate])}`);
}
await browser.close();
