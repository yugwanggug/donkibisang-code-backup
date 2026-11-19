import test from "node:test";
import assert from "node:assert/strict";
import { searchStocks } from "../client/src/lib/stocks";
test("Dabeeo is searchable by name, initials and brand without a fabricated stock code", () => {
  for (const query of ["다비오", "다비", "ㄷㅂㅇ", "dabeeo", "DABEEO"]) {
    const matches = searchStocks(query, [{ stockName: "다비오" }]).filter(s => s.name === "다비오");
    assert.equal(matches.length, 1, query);
    assert.equal(matches[0].code, "");
  }
});
