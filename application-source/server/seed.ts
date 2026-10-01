import { db } from "./db";
import { users, ipoStocks } from "@shared/schema";
import { eq } from "drizzle-orm";
import { log } from "./index";
import bcrypt from "bcrypt";

export async function seedDatabase() {
  try {
    // session 테이블이 없으면 자동 생성
    await db.execute(`
      CREATE TABLE IF NOT EXISTS "session" (
        "sid" varchar NOT NULL COLLATE "default",
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE
      ) WITH (OIDS=FALSE)
    `);
    await db.execute(`CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire")`);

    const [existingAdmin] = await db.select().from(users).where(eq(users.username, "admin"));
    if (!existingAdmin) {
      const initialAdminPassword = process.env.ADMIN_INITIAL_PASSWORD;
      if (process.env.NODE_ENV === "production" && !initialAdminPassword) {
        throw new Error("초기 관리자 생성을 위해 ADMIN_INITIAL_PASSWORD가 필요합니다.");
      }
      const hashedPassword = await bcrypt.hash(initialAdminPassword || "admin123", 10);
      await db.insert(users).values({
        username: "admin",
        password: hashedPassword,
        fullName: "관리자",
        accountNumber: "000-0000-0000",
        accountHolder: "관리자",
        bank: "KB국민은행",
        isAdmin: true,
      });
      log("Admin account created");
    }

    // 브릴스 IPO 종목은 한 번만 등록합니다.
    const [brils] = await db.select().from(ipoStocks).where(eq(ipoStocks.stockName, "브릴스"));
    if (!brils) {
      await db.insert(ipoStocks).values({
        stockName: "브릴스",
        startDate: "2026-09-08",
        endDate: "2026-09-09",
        brokers: "미정",
        priceMin: 19500,
        priceMax: 19500,
        competitionRate: null,
        status: "active",
        subscriptionStatus: "청약예정",
      });
      log("IPO stock created: 브릴스");
    }
  } catch (error) {
    log("Seed error: " + String(error));
    if (process.env.NODE_ENV === "production") throw error;
  }
}
