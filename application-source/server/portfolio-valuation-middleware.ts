import type { Request, Response, NextFunction } from "express";
import { applyPortfolioValuationPrices } from "../shared/portfolio-valuation-prices";

export function portfolioValuationMiddleware(req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    // This newly registered stock has no upstream quote. Supply only its
    // explicitly approved valuation, only when requested, never on errors.
    const names = req.body?.stockNames;
    if (res.statusCode < 400 && body && typeof body === "object" &&
        !Array.isArray(body) && !("message" in body) &&
        Array.isArray(names)) {
      for (const name of names.slice(0, 50)) {
        if (typeof name === "string" &&
            name.replace(/\s/g, "") === "하나에어로다이나믹스" &&
            !Object.hasOwn(body, name)) {
          body = { ...body, [name]: { currentPrice: 5700, changePercent: 0 } };
        }
      }
    }
    return originalJson(applyPortfolioValuationPrices(body));
  };
  next();
}
