import assert from "node:assert/strict";
import { inferSeriesFromTitle } from "./series.js";
import { todayIsoDate } from "./utils.js";
import { adultStatusFromSerialized, isAdultLocked, paidStatusFromSerialized, selectChannelCards } from "./postype.js";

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

const card = { href: "https://www.postype.com/@a/post/23914412", title: "t", text: "[혚쾌] 하얀 크리스마스잖아요 下 성인", date: "6일 전", adult: true };
const picked = (patch: Partial<typeof card>) => selectChannelCards([{ ...card, ...patch }], ["학쾌"], "2026-08-28").length;
assert.equal(picked({}), 1);
assert.equal(picked({ date: "2026. 12. 1." }), 1);
assert.equal(picked({ date: "2026. 8. 16." }), 0);
assert.equal(picked({ adult: false }), 0);
assert.equal(picked({ text: "[학쾌] 다른 글" }), 0);
assert.equal(picked({ text: "혚쾌 학쾌" }), 0);
assert.equal(picked({ text: "수인 이승협 유회승" }), 1);
assert.equal(isAdultLocked("성인 콘텐츠는 본인 인증 완료 및\n성인 콘텐츠 열람을 허용해야"), true);

assert.equal(paidStatusFromSerialized('{\\"postId\\":1,\\"price\\":0}', 1), false);
assert.equal(paidStatusFromSerialized('{\\"postId\\":1,\\"price\\":500}', 1), true);
assert.equal(paidStatusFromSerialized('{\\"postId\\":2,\\"price\\":500}', 1), null);
assert.equal(todayIsoDate("2026-12-23T15:00:00Z"), "2026-12-24");
assert.equal(todayIsoDate("2026-12-24T00:00:00+09:00"), "2026-12-24");
assert.equal(todayIsoDate("2026-12-24"), "2026-12-24");

console.log("title series inference and adult status tests passed");
