import type { Request, Response, NextFunction } from "express";
import { applyPortfolioValuationPrices } from "../shared/portfolio-valuation-prices";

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
        if ((normalized === "하나에어로다이나믹스" || normalized === "에이엔에이치스트럭쳐") &&
            !Object.hasOwn(body, name)) {
          body = { ...body, [name]: { currentPrice: normalized === "에이엔에이치스트럭쳐" ? 13600 : 5700, changePercent: 0 } };
        }
      }
    }
    return originalJson(applyPortfolioValuationPrices(body));
  };
  next();
}
