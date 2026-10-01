"use strict";

const path = require("node:path");

const APP_ROOT = "/opt/npay";
const NODE_MODULES = path.join(APP_ROOT, "node_modules");
const DATABASE_NAME_PATTERN = /^npay_backup_verify_[0-9]+_[a-f0-9]+$/;

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function validateDatabaseName(databaseName) {
  if (typeof databaseName !== "string" || !DATABASE_NAME_PATTERN.test(databaseName)) {
    throw new Error("verification database name is invalid");
  }
  return databaseName;
}

function validateProofTables(tables) {
  if (!Array.isArray(tables)) throw new Error("database proof is invalid");
  const names = new Set();
  for (const table of tables) {
    if (
      !table
      || typeof table.name !== "string"
      || !table.name
      || table.name.includes("\0")
      || names.has(table.name)
      || typeof table.rowCount !== "string"
      || !/^\d+$/.test(table.rowCount)
      || !/^[a-f0-9]{32}$/.test(table.sortedRowHashesMd5 || "")
    ) {
      throw new Error("database proof is invalid");
    }
    names.add(table.name);
  }
}

async function createRestoredDatabaseProof({
  databaseName = process.env.PGDATABASE,
  pgModule,
  Client,
} = {}) {
  const safeDatabaseName = validateDatabaseName(databaseName);
  let pgClient = Client;
  if (!pgClient) {
    try {
      const pg = pgModule || require(path.join(NODE_MODULES, "pg"));
      pgClient = pg.Client;
    } catch {
      throw new Error("the deployed PostgreSQL client is unavailable");
    }
  }

  const client = new pgClient({
    database: safeDatabaseName,
    user: "postgres",
    host: "/var/run/postgresql",
    application_name: "npay-backup-verify",
  });
  let transactionOpen = false;
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transactionOpen = true;
    await client.query("SET TIME ZONE 'UTC'");
    const tablesResult = await client.query(
      "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    const tables = [];
    for (const { tablename } of tablesResult.rows) {
      if (typeof tablename !== "string" || !tablename || tablename.includes("\0")) {
        throw new Error("database table metadata is invalid");
      }
      const table = quoteIdentifier(tablename);
      const result = await client.query(
        `SELECT count(*)::text AS row_count, ` +
          `md5(coalesce(string_agg(row_hash, '' ORDER BY row_hash), '')) AS rows_md5 ` +
          `FROM (SELECT md5(to_jsonb(t)::text) AS row_hash FROM public.${table} AS t) AS row_hashes`,
      );
      tables.push({
        name: tablename,
        rowCount: result.rows[0]?.row_count,
        sortedRowHashesMd5: result.rows[0]?.rows_md5,
      });
    }
    validateProofTables(tables);
    return {
      format: "npay-db-proof-v1",
      snapshotIsolation: "REPEATABLE READ READ ONLY",
      timezone: "UTC",
      tables,
    };
  } finally {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Do not emit database details; the connection is closed immediately afterward.
      }
    }
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  createRestoredDatabaseProof().then(
    (proof) => process.stdout.write(`${JSON.stringify(proof)}\n`),
    () => {
      process.stderr.write("Restored database proof failed; details are intentionally redacted.\n");
      process.exitCode = 1;
    },
  );
}

module.exports = {
  createRestoredDatabaseProof,
  quoteIdentifier,
  validateDatabaseName,
  validateProofTables,
};