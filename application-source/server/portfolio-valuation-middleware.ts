import type { Request, Response, NextFunction } from "express";
import { applyPortfolioValuationPrices } from "../shared/portfolio-valuation-prices";

const missingQuoteValuations: Readonly<Record<string, number>> = Object.freeze({
  "하나에어로다이나믹스": 5700,
  "에이엔에이치스트럭쳐": 13600,
  "다비오": 16000,
  "마더스제약": 5000,
});

export function portfolioValuationMiddleware(req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    // These registered stocks have no upstream quote. Supply only their
    // explicitly approved valuations, only when requested, never on errors.
    const names = req.body?.stockNames;
    if (res.statusCode < 400 && body && typeof body === "object" &&
        !Array.isArray(body) && !("message" in body) &&
        Array.isArray(names)) {
      for (const name of names.slice(0, 50)) {
        const normalized = typeof name === "string" ? name.replace(/\s/g, "") : "";
        if (Object.hasOwn(missingQuoteValuations, normalized) &&
            !Object.hasOwn(body, name)) {
          body = { ...body, [name]: { currentPrice: missingQuoteValuations[normalized], changePercent: 0 } };
        }
      }
    }
    return originalJson(applyPortfolioValuationPrices(body));
  };
  next();
}
