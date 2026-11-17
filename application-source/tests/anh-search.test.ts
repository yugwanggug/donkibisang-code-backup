import test from "node:test";
import assert from "node:assert/strict";
import { searchStocks } from "../client/src/lib/stocks";

test("ANH search supports name, initials, verified code and English brand without duplicates", () => {
  for (const query of ["에이엔에이치", "0111R0", "0111r0", "ANH", "ANH Structure", "ㅇㅇㅇㅇㅊㅅㅌㄹㅊ"]) {
    const results = searchStocks(query, [{stockName: "에이엔에이치스트럭쳐"}]);
    const anh = results.filter(stock => stock.name === "에이엔에이치스트럭쳐");
    assert.equal(anh.length, 1, query);
    assert.equal(anh[0].code, "0111R0");
  }
});
