import test from "node:test";
import assert from "node:assert/strict";
import { applyPortfolioValuationPrices } from "../shared/portfolio-valuation-prices";
import { portfolioValuationMiddleware } from "../server/portfolio-valuation-middleware";

test("Dabeeo requested valuation is 16,000 without changing cost, history or upstream objects", () => {
  const name = "다비오";
  const input = Object.freeze({});
  const history = Object.freeze([{ stockName: name, quantity: 100, pricePerShare: 12000 }]);
  const res: any = { statusCode: 200, json: (value: any) => value };
  portfolioValuationMiddleware({ body: { stockNames: [name, "다 비오"] } } as any, res, () => {});
  const result = res.json(input);
  assert.deepEqual(result[name], { currentPrice: 16000, changePercent: 0 });
  assert.equal(result["다 비오"].currentPrice, 16000);
  assert.deepEqual(input, {});
  assert.deepEqual(res.json(history), history);
  assert.equal(history[0].pricePerShare, 12000);
  assert.equal(applyPortfolioValuationPrices({ [name]: { currentPrice: 1 } })[name].currentPrice, 16000);
  for (const [body, status, names] of [
    [{}, 200, ["에이엔에이치스트럭쳐"]],
    [{ message: "error" }, 500, [name]],
    [{ message: "error" }, 200, [name]],
    [[], 200, [name]],
  ] as const) {
    const other: any = { statusCode: status, json: (value: any) => value };
    portfolioValuationMiddleware({ body: { stockNames: names } } as any, other, () => {});
    assert.equal(Object.hasOwn(other.json(body), name), false);
  }
});

test("ANH explicitly approved valuation is available even without an upstream quote", () => {
  const name = "에이엔에이치스트럭쳐";
  const holding = Object.freeze({ quantity: 100, avgPrice: 10000 });
  const original = Object.freeze({});
  const res: any = { statusCode: 200, json: (body: any) => body };
  portfolioValuationMiddleware({ body: { stockNames: [name] } } as any, res, () => {});
  assert.deepEqual(res.json(original), { [name]: { currentPrice: 13600, changePercent: 0 } });
  assert.deepEqual(original, {});
  assert.deepEqual(holding, { quantity: 100, avgPrice: 10000 });
  assert.equal(applyPortfolioValuationPrices({ [name]: { currentPrice: 1 } })[name].currentPrice,13600);
  const unrequested: any = { statusCode: 200, json: (body: any) => body };
  portfolioValuationMiddleware({ body: { stockNames: ["하나에어로다이나믹스"] } } as any, unrequested, () => {});
  assert.equal(Object.hasOwn(unrequested.json({}), name), false);
  const failed: any = { statusCode: 500, json: (body: any) => body };
  portfolioValuationMiddleware({ body: { stockNames: [name] } } as any, failed, () => {});
  assert.deepEqual(failed.json({ message: "error" }), { message: "error" });
});

test("Hana valuation supplies a missing requested quote and preserves purchase history", () => {
  const holding = Object.freeze({ quantity: 2000, avgPrice: 2500 });
  const input = Object.freeze({ "에스에프씨": { currentPrice: 36100 } });
  const res: any = { statusCode: 200, json: (body: any) => body };
  portfolioValuationMiddleware({ body: { stockNames: ["하나에어로다이나믹스"] } } as any, res, () => {});
  const result = res.json(input);
  assert.equal(result["하나에어로다이나믹스"].currentPrice, 5700);
  assert.equal(holding.quantity * result["하나에어로다이나믹스"].currentPrice, 11400000);
  assert.equal(11400000 - holding.quantity * holding.avgPrice, 6400000);
  assert.equal((5700 - holding.avgPrice) / holding.avgPrice * 100, 128);
  assert.deepEqual(holding, { quantity: 2000, avgPrice: 2500 });
  assert.equal(Object.hasOwn(input, "하나에어로다이나믹스"), false);
  assert.equal(applyPortfolioValuationPrices({ "하나 에어로다이나믹스": { currentPrice: 2500 } })["하나 에어로다이나믹스"].currentPrice, 5700);
});

test("Hana fallback is request-scoped and does not modify errors or transaction records", () => {
  for (const [request, status, body] of [
    [{}, 200, {}],
    [{ stockNames: ["다른종목"] }, 200, {}],
    [{ stockNames: ["하나에어로다이나믹스"] }, 500, { message: "error" }],
    [{ stockNames: ["하나에어로다이나믹스"] }, 200, [{ stockName: "하나에어로다이나믹스", pricePerShare: 2500 }]],
  ] as const) {
    const res: any = { statusCode: status, json: (value: any) => value };
    portfolioValuationMiddleware({ body: request } as any, res, () => {});
    assert.deepEqual(res.json(body), body);
  }
});

test("SFC valuation uses 36,100 and preserves historical cost, quantity and unrelated prices", () => {
  const original = Object.freeze({
    "에스에프씨": Object.freeze({ currentPrice: 158000, changePercent: 0 }),
    "래블업": Object.freeze({ currentPrice: 19000 }),
  });
  const corrected = applyPortfolioValuationPrices(original);
  assert.equal(corrected["에스에프씨"].currentPrice, 36100);
  assert.equal(original["에스에프씨"].currentPrice, 158000);
  assert.deepEqual(corrected["래블업"], original["래블업"]);
  assert.equal(applyPortfolioValuationPrices({
    "에스 에프씨": { currentPrice: 158000 },
  })["에스 에프씨"].currentPrice, 36100);
  const holding = Object.freeze({ quantity: 100, avgPrice: 20000 });
  const valuation = holding.quantity * corrected["에스에프씨"].currentPrice;
  const cost = holding.quantity * holding.avgPrice;
  assert.equal(valuation, 3610000);
  assert.equal(valuation - cost, 1610000);
  assert.equal((valuation - cost) / cost * 100, 80.5);
  assert.deepEqual(holding, { quantity: 100, avgPrice: 20000 });
  for (const body of [
    {}, { "에스에프씨": null },
    { "에스에프씨": { currentPrice: "158000" } },
    { "에스에프씨": { pricePerShare: 20000, quantity: 100 } },
    [{ stockName: "에스에프씨", pricePerShare: 20000, quantity: 100 }],
    { richIpoList: [{ koreanName: "에스에프씨", finalOfferPrice: null, minExpectedOfferPrice: 31600, maxExpectedOfferPrice: 36100 }] },
  ]) assert.deepEqual(applyPortfolioValuationPrices(body), body);
  const res: any = { json: (body: any) => body };
  portfolioValuationMiddleware({} as any, res, () => {});
  assert.equal(res.json(original)["에스에프씨"].currentPrice, 36100);
});

test("Dongwon current price is 26,500 while prior corrections and history are preserved", () => {
  const original = {
    "동원파츠": { currentPrice: 46690, changePercent: 0 },
    "넥스아이": { currentPrice: 52500 },
    "엘리스그룹": { currentPrice: 70400 },
    "래블업": { currentPrice: 19000 },
  };
  const result = applyPortfolioValuationPrices(original);
  assert.equal(result["동원파츠"].currentPrice, 26500);
  assert.equal(result["동원파츠"].changePercent, 0);
  assert.equal(original["동원파츠"].currentPrice, 46690);
  assert.equal(result["넥스아이"].currentPrice, 8000);
  assert.equal(result["엘리스그룹"].currentPrice, 90500);
  assert.deepEqual(result["래블업"], original["래블업"]);
  assert.equal(applyPortfolioValuationPrices({
    "동원 파츠": { currentPrice: 46690 },
  })["동원 파츠"].currentPrice, 26500);
  for (const record of [
    { "동원파츠": { pricePerShare: 10000, quantity: 100 } },
    [{ stockName: "동원파츠", pricePerShare: 10000, quantity: 100 }],
    { "동원파츠": null },
    { "동원파츠": { currentPrice: "46690" } },
    { richIpoList: [{ koreanName: "동원파츠", finalOfferPrice: 26500 }] },
  ]) assert.deepEqual(applyPortfolioValuationPrices(record), record);
  const res: any = { json: (body: any) => body };
  portfolioValuationMiddleware({} as any, res, () => {});
  assert.equal(res.json(original)["동원파츠"].currentPrice, 26500);
});

test("corrects approved Elice valuation without mutating cache or other quotes", () => {
  const original = {
    "엘리스그룹": { currentPrice: 70400, changePercent: 0 },
    "유캐스트": { currentPrice: 26000, changePercent: 0 },
  };
  const result = applyPortfolioValuationPrices(original);
  assert.equal(result["엘리스그룹"].currentPrice, 90500);
  assert.equal(result["엘리스그룹"].changePercent, 0);
  assert.deepEqual(result["유캐스트"], original["유캐스트"]);
  assert.equal(original["엘리스그룹"].currentPrice, 70400);
  assert.equal(applyPortfolioValuationPrices({
    "엘리스 그룹": { currentPrice: 70400 },
  })["엘리스 그룹"].currentPrice, 90500);
});

test("does not manufacture quotes or modify transactions, IPO records or errors", () => {
  const records = [
    {}, null, undefined,
    { message: "가격 정보를 가져올 수 없습니다" },
    { "엘리스그룹": null },
    { "엘리스그룹": { pricePerShare: 40000, quantity: 1000, type: "in" } },
    [{ stockName: "엘리스그룹", pricePerShare: 40000, quantity: 1000 }],
    { richIpoList: [{ koreanName: "엘리스그룹", finalOfferPrice: 90500, offerPrice: 156429 }] },
  ];
  for (const record of records) assert.deepEqual(applyPortfolioValuationPrices(record), record);
});

test("valuation recalculates profit without changing purchase cost or quantity", () => {
  const holding = Object.freeze({ quantity: 1000, avgPrice: 40000 });
  const quote = applyPortfolioValuationPrices({ "엘리스그룹": { currentPrice: 70400 } });
  const valuation = holding.quantity * quote["엘리스그룹"].currentPrice;
  const cost = holding.quantity * holding.avgPrice;
  assert.equal(valuation, 90500000);
  assert.equal(valuation - cost, 50500000);
  assert.equal((valuation - cost) / cost * 100, 126.25);
  assert.deepEqual(holding, { quantity: 1000, avgPrice: 40000 });
});

test("response middleware calls next and preserves response identity", () => {
  let output: any, continued = false;
  const res: any = { json: (body: any) => { output = body; return res; } };
  portfolioValuationMiddleware({} as any, res, () => { continued = true; });
  assert.ok(continued);
  assert.equal(res.json({ "엘리스그룹": { currentPrice: 70400, changePercent: 0 } }), res);
  assert.equal(output["엘리스그룹"].currentPrice, 90500);
});

test("approved Nexi current price is 8,000 without changing other stocks or input", () => {
  const original = Object.freeze({
    "넥스아이": Object.freeze({ currentPrice: 52500, changePercent: 0 }),
    "래블업": Object.freeze({ currentPrice: 19000, changePercent: 0 }),
  });
  const result = applyPortfolioValuationPrices(original);
  assert.equal(result["넥스아이"].currentPrice, 8000);
  assert.equal(result["넥스아이"].changePercent, 0);
  assert.equal(original["넥스아이"].currentPrice, 52500);
  assert.deepEqual(result["래블업"], original["래블업"]);
  assert.equal(applyPortfolioValuationPrices({
    "넥스 아이": { currentPrice: 52500 },
  })["넥스 아이"].currentPrice, 8000);
});

test("Nexi correction does not manufacture quotes, alter IPO price or rewrite transactions", () => {
  for (const record of [
    {}, { "넥스아이": null },
    { "넥스아이": { currentPrice: "52500" } },
    { "넥스아이": { pricePerShare: 13000, quantity: 100 } },
    [{ stockName: "넥스아이", pricePerShare: 13000, quantity: 100 }],
    { richIpoList: [{ koreanName: "넥스아이", finalOfferPrice: 13000 }] },
  ]) assert.deepEqual(applyPortfolioValuationPrices(record), record);
  const res: any = { json: (body: any) => body };
  portfolioValuationMiddleware({} as any, res, () => {});
  assert.equal(res.json({ "넥스아이": { currentPrice: 10500 } })["넥스아이"].currentPrice, 8000);
});
