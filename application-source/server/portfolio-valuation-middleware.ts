import type { Request, Response, NextFunction } from "express";
import { applyPortfolioValuationPrices } from "../shared/portfolio-valuation-prices";

export function portfolioValuationMiddleware(_req: Request, res: Response, next: NextFunction) {
  const originalJson = res.json.bind(res);
  res.json = (body) => originalJson(applyPortfolioValuationPrices(body));
  next();
}
