"use strict";

const { spawn } = require("node:child_process");

const PSQL_PATH = "/usr/bin/psql";
const DATABASE_NAME_PATTERN = /^npay_backup_verify_[0-9]+_[a-f0-9]+$/;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const BEGIN_MARKER = "NPAY_BACKUP_VERIFY_BEGIN:v1";
const PROOF_MARKER = "NPAY_BACKUP_VERIFY_PROOF:";
const END_MARKER = "NPAY_BACKUP_VERIFY_END:v1";

const PROOF_SQL = [
  "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;",
  "SET TIME ZONE 'UTC';",
  `SELECT '${BEGIN_MARKER}';`,
  `SELECT format(
  'SELECT %L || json_build_object(''name'', %L, ''rowCount'', proof.row_count, ''sortedRowHashesMd5'', proof.rows_md5)::text FROM (SELECT count(*)::text AS row_count, md5(coalesce(string_agg(row_hash, '''' ORDER BY row_hash), '''')) AS rows_md5 FROM (SELECT md5(to_jsonb(t)::text) AS row_hash FROM public.%I AS t) AS row_hashes) AS proof;',
  '${PROOF_MARKER}',
  tablename,
  tablename
)
FROM pg_catalog.pg_tables
WHERE schemaname = 'public'
ORDER BY tablename
\\gexec`,
  `SELECT '${END_MARKER}';`,
  "ROLLBACK;",
  "",
].join("\n");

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

function parseProofOutput(output) {
  const tables = [];
  let started = false;
  let ended = false;
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    if (line === BEGIN_MARKER && !started && !ended) {
      started = true;
      continue;
    }
    if (line === END_MARKER && started && !ended) {
      ended = true;
      continue;
    }
    if (line.startsWith(PROOF_MARKER) && started && !ended) {
      let table;
      try {
        table = JSON.parse(line.slice(PROOF_MARKER.length));
      } catch {
        throw new Error("database proof output is invalid");
      }
      tables.push(table);
      continue;
    }
    throw new Error("database proof output is invalid");
  }
  if (!started || !ended) throw new Error("database proof output is incomplete");
  validateProofTables(tables);
  return tables;
}

function runPsql({ databaseName, psqlPath = PSQL_PATH }) {
  const safeDatabaseName = validateDatabaseName(databaseName);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(psqlPath, [
        "--no-psqlrc",
        "--quiet",
        "--tuples-only",
        "--no-align",
        "--no-password",
        "--set=ON_ERROR_STOP=1",
        "--username=postgres",
        "--host=/var/run/postgresql",
        `--dbname=${safeDatabaseName}`,
      ], {
        env: {
          PATH: "/usr/bin:/bin",
          LC_ALL: "C",
          TZ: "UTC",
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      reject(new Error("PostgreSQL proof utility could not start"));
      return;
    }

    let outputBytes = 0;
    const output = [];
    let overflowed = false;
    let interrupted = false;
    let settled = false;
    const onSignal = (signal) => {
      interrupted = true;
      try {
        child.kill(signal);
      } catch {
        // A psql process that already exited needs no further action.
      }
    };
    const onSigint = () => onSignal("SIGINT");
    const onSigterm = () => onSignal("SIGTERM");
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);

    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > OUTPUT_LIMIT) {
        overflowed = true;
        child.kill("SIGKILL");
      } else {
        output.push(chunk);
      }
    });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      if (settled) return;
      settled = true;
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      reject(new Error("PostgreSQL proof utility could not start"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      if (interrupted) {
        reject(new Error("database proof was interrupted"));
      } else if (overflowed) {
        reject(new Error("database proof output exceeded its limit"));
      } else if (code !== 0) {
        reject(new Error("PostgreSQL database proof failed"));
      } else {
        resolve(Buffer.concat(output).toString("utf8"));
      }
    });

    if (interrupted) child.kill("SIGTERM");
    child.stdin.end(PROOF_SQL);
  });
}

async function createRestoredDatabaseProof({
  databaseName = process.env.PGDATABASE,
  psqlPath = PSQL_PATH,
} = {}) {
  const tables = parseProofOutput(await runPsql({ databaseName, psqlPath }));
  return {
    format: "npay-db-proof-v1",
    snapshotIsolation: "REPEATABLE READ READ ONLY",
    timezone: "UTC",
    tables,
  };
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
  parseProofOutput,
  validateDatabaseName,
  validateProofTables,
};