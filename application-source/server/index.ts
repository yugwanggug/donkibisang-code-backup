import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import compression from "compression";

const app = express();
const httpServer = createServer(app);
const isProduction = process.env.NODE_ENV === "production";

if (isProduction) {
  // Trust exactly one reverse proxy hop (e.g. the local Nginx proxy).
  app.set("trust proxy", 1);
}

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(compression());

app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

(async () => {
  if (isProduction && !process.env.SESSION_SECRET?.trim()) {
    throw new Error("SESSION_SECRET is required in production");
  }

  await registerRoutes(httpServer, app);

  // Production never initializes data. Development maintenance also requires
  // an explicit opt-in, so ordinary restarts do not modify stored records.
  if (!isProduction && process.env.RUN_STARTUP_DATA_MAINTENANCE === "true") {
    const { seedDatabase } = await import("./seed");
    await seedDatabase();
  }

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  const port = parseInt(process.env.PORT || (isProduction ? "3000" : "5000"), 10);
  const host = isProduction ? "127.0.0.1" : "0.0.0.0";
  httpServer.listen(
    {
      port,
      host,
      reusePort: !isProduction,
    },
    () => {
      log(`serving on ${host}:${port}`);
    },
  );
})();
