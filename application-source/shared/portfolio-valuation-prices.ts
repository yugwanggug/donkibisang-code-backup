// Explicitly approved portfolio valuation prices, separate from IPO metadata.
// Never apply this correction to historical transactions or settlement prices.
const portfolioValuationPrices: Readonly<Record<string, number>> = Object.freeze({
  "엘리스그룹": 90500,
  "넥스아이": 8000,
  "동원파츠": 26500,
  "에스에프씨": 36100,
  "하나에어로다이나믹스": 5700,
  "에이엔에이치스트럭쳐": 13600,
  "다비오": 16000,
  "마더스제약": 5000,
});

export function applyPortfolioValuationPrices<T>(body: T): T {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  return Object.fromEntries(Object.entries(body).map(([name, quote]) => {
    const normalized = name.replace(/\s/g, "");
    if (!Object.hasOwn(portfolioValuationPrices, normalized) ||
        !quote || typeof quote !== "object" || Array.isArray(quote) ||
        typeof quote.currentPrice !== "number") return [name, quote];
    return [name, { ...quote, currentPrice: portfolioValuationPrices[normalized] }];
  })) as T;
}
