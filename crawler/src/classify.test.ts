import assert from "node:assert/strict";
import { buildSeriesCatalog, continuedSeriesPatch, inferSeriesFromTitle, matchKnownSeries, seriesToFollow } from "./series.js";
import type { SeriesRow } from "./series.js";
import { adultStatusFromSerialized } from "./postype.js";

const cases = [
  ["폭망(I Like You) 上", "폭망(I Like You)", "上", "연재중"],
  ["폭망(I Like You) 中", "폭망(I Like You)", "中", "연재중"],
  ["[혀쾌] 4242 下", "4242", "下", "완결"],
  ["이별뒤에도, 3", "이별뒤에도", "3", "연재중"],
  ["fateful [1]", "fateful", "1", "연재중"],
  ["미완3", "미완", "3", "연재중"],
  ["햇살이 온다 10 (完)", "햇살이 온다", "10", "완결"],
] as const;

for (const [title, seriesName, seriesVolume, serializationStatus] of cases) {
  assert.deepEqual(inferSeriesFromTitle(title), {
    isSeries: true,
    seriesName,
    seriesVolume,
    serializationStatus,
    statusReason: `제목의 회차 표기(${seriesVolume})를 기준으로 자동 판정`,
  });
}

for (const title of ["Run Like This", "10월 31일", "1일 1혀쾌", "혀쾌, 5피스", "4242"]) {
  assert.equal(inferSeriesFromTitle(title), null, title);
}

assert.equal(adultStatusFromSerialized('{\\"postId\\":22559538,\\"adult\\":false}', 22559538), false);
assert.equal(adultStatusFromSerialized('{\\"postId\\":22987312,\\"adult\\":true}', 22987312), true);
assert.equal(adultStatusFromSerialized('{\\"postId\\":1,\\"adult\\":true}', 2), null);

const row = (patch: Partial<SeriesRow>): SeriesRow => ({
  title: "", author: "터넛", link: "https://www.postype.com/@tternut/post/1", published_date: "2026-11-30",
  series_name: "Light in the Dark", serialization_status: "연재중", admin_reviewed: true,
  genres: "느와르", keywords: "재회", top_tags: "", bottom_tags: "", ...patch,
});
const catalog = buildSeriesCatalog([
  row({ published_date: "2026-11-26", link: "https://www.postype.com/@tternut/post/4" }),
  row({ link: "https://www.postype.com/@tternut/post/5" }),
  row({ author: "다른작가", link: "https://www.postype.com/@other/post/9", genres: "학원물" }),
  row({ series_name: "비공개작", admin_reviewed: false }),
  row({ series_name: "혚쾌, 261" }),
  row({ series_name: "언택트", published_date: "2020-01-01" }),
]);
assert.equal(catalog.length, 5);
const tternut = { author: "이름바꿈", link: "https://www.postype.com/@tternut/post/6" };
const matched = (title: string, name = "") => {
  const found = matchKnownSeries(title, tternut, catalog, name);
  return found && [found.series.name, found.volume];
};
assert.deepEqual(matched("Light in the Dark 6"), ["Light in the Dark", "6"]);
assert.deepEqual(matched("[혚쾌] Light in the Dark 外 외전"), null);
assert.deepEqual(matched("[혚쾌] Light in the Dark 외전 2"), ["Light in the Dark", "외전2"]);
assert.deepEqual(matched("언택트 2기 3"), ["언택트", "2기 3"]);
assert.deepEqual(matched("전혀 다른 제목", "light in the dark"), ["Light in the Dark", ""]);
assert.equal(matched("Light in the Darkness 1"), null);
assert.equal(matched("Fromm.멩"), null);
assert.equal(matched("혚쾌, 261102"), null);
assert.equal(matched("언택트 1031"), null);
assert.equal(matchKnownSeries("Light in the Dark 6", { author: "모르는작가", link: "https://www.postype.com/@who/post/6" }, catalog), null);

const patchFor = (title: string, publish: boolean) => {
  const match = matchKnownSeries(title, tternut, catalog);
  assert.ok(match);
  return continuedSeriesPatch(title, match, publish);
};
assert.equal(patchFor("Light in the Dark 6", true).admin_reviewed, true);
assert.equal(patchFor("Light in the Dark 6", true).genres, "느와르");
assert.equal(patchFor("Light in the Dark 6", false).admin_reviewed, undefined);
assert.equal(patchFor("비공개작 2", true).admin_reviewed, undefined);
assert.equal(patchFor("Light in the Dark 7 (完)", true).serialization_status, "완결");
assert.deepEqual(
  seriesToFollow(catalog, new Date("2026-12-25")).map((series) => series.latest.link),
  ["https://www.postype.com/@tternut/post/5", "https://www.postype.com/@other/post/9", "https://www.postype.com/@tternut/post/1"],
);

console.log("title series inference and adult status tests passed");
