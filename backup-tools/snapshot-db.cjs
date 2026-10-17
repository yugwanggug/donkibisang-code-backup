"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const APP_ROOT = require("./layout.cjs").appRoot;
const NODE_MODULES = path.join(APP_ROOT, "node_modules");
const PG_DUMP = "/usr/bin/pg_dump";
let snapshotPhase = "settings";

function connectionSettings(connectionString) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("invalid database connection URL");
  }

  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("database URL must use PostgreSQL");
  }

  const params = url.searchParams;
  for (const name of params.keys()) {
    if (!["host", "port", "sslmode"].includes(name)) {
      throw new Error("unsupported PostgreSQL connection setting");
    }
  }
  let host = params.get("host") || url.hostname || "";
  try {
    host = decodeURIComponent(host);
  } catch {
    throw new Error("invalid database socket path");
  }
  const user = decodeURIComponent(url.username || "") || "npay";
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  const authority = connectionString.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i)?.[1] || "";
  const userInfo = authority.includes("@") ? authority.slice(0, authority.lastIndexOf("@")) : "";

  if (
    url.password ||
    userInfo.includes(":") ||
    url.hash ||
    user !== "npay" ||
    !database
  ) {
    throw new Error("database URL must use local npay peer authentication");
  }
  if (host && !path.isAbsolute(host)) {
    throw new Error("database URL must use a local PostgreSQL Unix socket");
  }
  const env = {
    PGDATABASE: database,
    PGUSER: "npay",
    PGHOST: host || "/var/run/postgresql",
    PGAPPNAME: "npay-backup",
  };
  const port = params.get("port") || url.port;
  if (port) env.PGPORT = port;
  const sslmode = params.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function runPgDump(snapshot, databaseEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      PG_DUMP,
      [
        "--format=custom",
        "--no-owner",
        "--no-acl",
        `--snapshot=${snapshot}`,
      ],
      {
        env: databaseEnv,
        // Descriptor 3 is opened as the root-owned, mode-0600 dump by run.cjs.
        stdio: ["ignore", 3, "pipe"],
      },
    );
    const stderrCapture = [];
    let stderrBytes = 0;
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 256 * 1024) stderrCapture.push(chunk);
    });
    child.once("error", () => reject(new Error("pg_dump could not start")));
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("pg_dump failed"));
    });
  });
}

async function createSnapshotDump() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const databaseEnv = connectionSettings(databaseUrl);

  snapshotPhase = "client-module";
  let pg;
  let pgVersion;
  try {
    pg = require(path.join(NODE_MODULES, "pg"));
    pgVersion = require(path.join(NODE_MODULES, "pg/package.json")).version;
  } catch {
    throw new Error("the deployed PostgreSQL client is unavailable");
  }

  const client = new pg.Client({
    connectionString: databaseUrl,
    application_name: "npay-backup-snapshot",
  });
  let transactionOpen = false;

  try {
    snapshotPhase = "connect";
    await client.connect();
    snapshotPhase = "transaction";
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transactionOpen = true;
    await client.query("SET TIME ZONE 'UTC'");

    snapshotPhase = "export";
    const snapshotResult = await client.query("SELECT pg_export_snapshot() AS snapshot_id");
    const snapshot = snapshotResult.rows[0]?.snapshot_id;
    if (typeof snapshot !== "string" || !/^[0-9A-Fa-f-]+$/.test(snapshot)) {
      throw new Error("PostgreSQL did not provide a valid exported snapshot");
    }

    snapshotPhase = "fingerprints";
    const versionResult = await client.query("SELECT current_setting('server_version') AS version");
    const tablesResult = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    const tables = [];
    for (const { tablename } of tablesResult.rows) {
      const table = quoteIdentifier(tablename);
      const result = await client.query(
        `SELECT count(*)::text AS row_count, ` +
          `md5(coalesce(string_agg(row_hash, '' ORDER BY row_hash), '')) AS rows_md5 ` +
          `FROM (SELECT md5(to_jsonb(t)::text) AS row_hash FROM public.${table} AS t) AS row_hashes`,
      );
      tables.push({
        name: tablename,
        rowCount: result.rows[0].row_count,
        sortedRowHashesMd5: result.rows[0].rows_md5,
      });
    }

    snapshotPhase = "dump";
    await runPgDump(snapshot, databaseEnv);

    process.stdout.write(
      `${JSON.stringify({
        format: "npay-db-proof-v1",
        capturedAt: new Date().toISOString(),
        nodeVersion: process.version,
        pgVersion,
        postgresVersion: versionResult.rows[0].version,
        snapshotIsolation: "REPEATABLE READ READ ONLY",
        timezone: "UTC",
        tables,
      })}\n`,
    );
  } finally {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is always closed; never emit database details to stdout/stderr.
      }
    }
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  createSnapshotDump().catch(() => {
    process.stderr.write(`Database snapshot failed at ${snapshotPhase}; details are intentionally redacted.\n`);
    process.exitCode = 1;
  });
}

module.exports = { connectionSettings, quoteIdentifier };