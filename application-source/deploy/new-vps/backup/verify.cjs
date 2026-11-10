"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { BackupCryptoError, decryptFile } = require("./crypto.cjs");
const { S3BackupError, createS3Client } = require("./s3.cjs");
const { DEFAULT_BUCKET, DEFAULT_ENDPOINT, inventoryCriticalFiles, activeTlsDomain } = require("./run.cjs");
const { verifyKeyPolicy } = require("./key-policy.cjs");

const DEFAULT_PATHS = Object.freeze({
  // Only the public, byte-identical runtime binary is exposed to postgres.
  // The operating release and recovered secret configuration stay private.
  activeNode: require("./layout.cjs").preserved
    ? "/opt/npay-backup-runtime/bin/node"
    : require("./layout.cjs").activeNode,
  stateDir: "/var/lib/npay-backup",
  runuser: "/usr/sbin/runuser",
  createdb: "/usr/bin/createdb",
  dropdb: "/usr/bin/dropdb",
  pgRestore: "/usr/bin/pg_restore",
  tar: "/usr/bin/tar",
  verifyDbScript: path.join(__dirname, "verify-db.cjs"),
});

const DATABASE_NAME_PATTERN = /^npay_backup_verify_[0-9]+_[a-f0-9]+$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const KEY_VERSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_WORKERS = new Set();

function safeFailure(message) {
  const error = new Error(message);
  error.safeToReport = true;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw safeFailure("backup verification interrupted");
}

function abortWorkerOnSignal(child, signal) {
  if (!signal) return () => {};
  const onAbort = () => signalWorker(child, "SIGTERM");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  return () => signal.removeEventListener("abort", onAbort);
}

function registerWorker(child) {
  ACTIVE_WORKERS.add(child);
  child.once("close", () => ACTIVE_WORKERS.delete(child));
  return child;
}

function signalWorker(child, signal) {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // A worker that already exited needs no further action.
    }
  }
}

function waitForWorker(child) {
  if (!ACTIVE_WORKERS.has(child)) return Promise.resolve();
  return new Promise((resolve) => child.once("close", resolve));
}

async function terminateWorkers() {
  const workers = [...ACTIVE_WORKERS];
  if (!workers.length) return;
  for (const worker of workers) signalWorker(worker, "SIGTERM");
  let timeout;
  await Promise.race([
    Promise.all(workers.map(waitForWorker)),
    new Promise((resolve) => {
      timeout = setTimeout(resolve, 5000);
    }),
  ]);
  clearTimeout(timeout);
  const remaining = [...ACTIVE_WORKERS];
  for (const worker of remaining) signalWorker(worker, "SIGKILL");
  await Promise.all(remaining.map(waitForWorker));
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(filePath);
    input.on("error", reject);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => resolve(hash.digest("hex")));
  });
}

async function secureStateDirectory(directory, ownerUid) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== ownerUid) {
    throw safeFailure("backup state path must be a root-owned directory");
  }
  await fsp.chmod(directory, 0o700);
}

function validateVerificationEnvironment(env) {
  if (typeof env.BACKUP_ENCRYPTION_PASSPHRASE !== "string"
      || env.BACKUP_ENCRYPTION_PASSPHRASE.length < 16) {
    throw safeFailure("backup encryption passphrase is missing or too short");
  }
  if (typeof env.R2_BACKUP_ACCESS_KEY_ID !== "string" || !env.R2_BACKUP_ACCESS_KEY_ID
      || typeof env.R2_BACKUP_SECRET_ACCESS_KEY !== "string" || !env.R2_BACKUP_SECRET_ACCESS_KEY) {
    throw safeFailure("R2 backup credentials are missing");
  }
  return {
    passphrase: env.BACKUP_ENCRYPTION_PASSPHRASE,
    s3: {
      endpoint: env.R2_BACKUP_ENDPOINT || DEFAULT_ENDPOINT,
      bucket: env.R2_BACKUP_BUCKET || DEFAULT_BUCKET,
      accessKeyId: env.R2_BACKUP_ACCESS_KEY_ID,
      secretAccessKey: env.R2_BACKUP_SECRET_ACCESS_KEY,
    },
  };
}

async function readSuccessMetadata(stateDir, ownerUid) {
  const successPath = path.join(stateDir, "last-success.json");
  let stat;
  try {
    stat = await fsp.lstat(successPath);
  } catch {
    throw safeFailure("no successful backup metadata is available");
  }
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.uid !== ownerUid
    || (stat.mode & 0o077) !== 0
    || stat.size > 64 * 1024
  ) {
    throw safeFailure("successful backup metadata is not a safe regular file");
  }

  let success;
  try {
    success = JSON.parse(await fsp.readFile(successPath, "utf8"));
  } catch {
    throw safeFailure("successful backup metadata is invalid");
  }
  if (
    success?.format !== "npay-backup-success-v1"
    || typeof success.keyVersion !== "string"
    || !KEY_VERSION_PATTERN.test(success.keyVersion)
    || typeof success.objectKey !== "string"
    || !/^npay\/archives\/\d{8}T\d{6}Z_[a-f0-9-]{36}\.npaybk$/.test(success.objectKey)
    || !Number.isSafeInteger(success.encryptedBytes)
    || success.encryptedBytes < 1
    || !SHA256_PATTERN.test(success.encryptedSha256 || "")
    || !Number.isInteger(success.tableCount)
    || success.tableCount < 0
  ) {
    throw safeFailure("successful backup metadata is incomplete");
  }
  return success;
}

function runChildCapture(command, args, {
  env = {},
  cwd,
  maxStdout = 64 * 1024,
  timeoutMs = 5 * 60 * 1000,
  signal,
} = {}) {
  return new Promise((resolve, reject) => {
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      reject(safeFailure("verification subprocess could not start"));
      return;
    }
    registerWorker(child);
    const removeAbortHandler = abortWorkerOnSignal(child, signal);
    const output = [];
    let outputBytes = 0;
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeAbortHandler();
      signalWorker(child, "SIGKILL");
      reject(safeFailure("verification subprocess timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes <= maxStdout) output.push(chunk);
      else signalWorker(child, "SIGKILL");
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      removeAbortHandler();
      reject(safeFailure("verification subprocess could not start"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      removeAbortHandler();
      if (outputBytes > maxStdout) {
        reject(safeFailure("verification subprocess output exceeded its limit"));
      } else if (code === 0) {
        resolve(Buffer.concat(output).toString("utf8"));
      } else if (signal?.aborted) {
        reject(safeFailure("backup verification interrupted"));
      } else {
        reject(safeFailure("verification subprocess failed"));
      }
    });
  });
}

function runChildSilent(command, args, {
  env = {},
  timeoutMs = 5 * 60 * 1000,
  signal,
} = {}) {
  return new Promise((resolve, reject) => {
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }
    let child;
    try {
      child = spawn(command, args, { env, detached: true, stdio: "ignore" });
    } catch {
      reject(safeFailure("verification subprocess could not start"));
      return;
    }
    registerWorker(child);
    const removeAbortHandler = abortWorkerOnSignal(child, signal);
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeAbortHandler();
      signalWorker(child, "SIGKILL");
      reject(safeFailure("verification subprocess timed out"));
    }, timeoutMs);
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      removeAbortHandler();
      reject(safeFailure("verification subprocess could not start"));
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      removeAbortHandler();
      if (code === 0) resolve();
      else if (signal?.aborted) reject(safeFailure("backup verification interrupted"));
      else reject(safeFailure("verification subprocess failed"));
    });
  });
}

async function restoreDumpAsPostgres({ paths, dumpPath, databaseName, signal }) {
  throwIfAborted(signal);
  if (!DATABASE_NAME_PATTERN.test(databaseName)) {
    throw safeFailure("verification database name is invalid");
  }
  const child = registerWorker(spawn(paths.runuser, [
    "-u",
    "postgres",
    "--",
    paths.pgRestore,
    "--no-owner",
    "--no-acl",
    "--exit-on-error",
    `--dbname=${databaseName}`,
  ], {
    env: { PATH: "/usr/bin:/bin" },
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  }));
  const removeAbortHandler = abortWorkerOnSignal(child, signal);
  const exited = new Promise((resolve, reject) => {
    child.once("error", () => {
      removeAbortHandler();
      reject(safeFailure("database restore subprocess could not start"));
    });
    child.once("close", (code) => {
      removeAbortHandler();
      if (code === 0) resolve();
      else if (signal?.aborted) reject(safeFailure("backup verification interrupted"));
      else reject(safeFailure("database restore failed"));
    });
  });
  try {
    throwIfAborted(signal);
    await Promise.all([
      pipeline(fs.createReadStream(dumpPath), child.stdin),
      exited,
    ]);
    throwIfAborted(signal);
  } catch (error) {
    signalWorker(child, "SIGKILL");
    if (error?.safeToReport) throw error;
    throw safeFailure("database restore failed");
  }
}

function makeDatabaseName(now = Date.now(), randomBytes = crypto.randomBytes) {
  return `npay_backup_verify_${now}_${randomBytes(8).toString("hex")}`;
}

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function validateProofTables(tables) {
  if (!Array.isArray(tables)) throw safeFailure("database proof table metadata is invalid");
  const names = new Set();
  for (const table of tables) {
    if (
      !table
      || typeof table.name !== "string"
      || table.name.length === 0
      || table.name.includes("\0")
      || names.has(table.name)
      || typeof table.rowCount !== "string"
      || !/^\d+$/.test(table.rowCount)
      || !/^[a-f0-9]{32}$/.test(table.sortedRowHashesMd5 || "")
    ) {
      throw safeFailure("database proof table metadata is invalid");
    }
    names.add(table.name);
  }
}

function compareDatabaseProof(expectedTables, actualTables) {
  validateProofTables(expectedTables);
  validateProofTables(actualTables);
  if (expectedTables.length !== actualTables.length) {
    throw safeFailure("restored database table proof does not match the backup");
  }
  const expected = new Map(expectedTables.map((table) => [table.name, table]));
  for (const actual of actualTables) {
    const source = expected.get(actual.name);
    if (
      !source
      || source.rowCount !== actual.rowCount
      || source.sortedRowHashesMd5 !== actual.sortedRowHashesMd5
    ) {
      throw safeFailure("restored database table proof does not match the backup");
    }
  }
}

function validateManifest(manifest) {
  if (
    !manifest
    || manifest.format !== "npay-backup-bundle-v1"
    || typeof manifest.keyVersion !== "string"
    || !KEY_VERSION_PATTERN.test(manifest.keyVersion)
    || manifest.versions?.node === undefined
    || typeof manifest.versions.node !== "string"
    || !/^v\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(manifest.versions.node)
    || manifest.database?.format !== "pg_dump custom"
    || manifest.database.readOnlyExportedSnapshot !== true
    || manifest.database.snapshotIsolation !== "REPEATABLE READ READ ONLY"
    || manifest.database.timezone !== "UTC"
    || manifest.database.proofFormat !== "npay-db-proof-v1"
    || !Array.isArray(manifest.database.tables)
    || manifest.database.tableCount !== manifest.database.tables.length
    || !Array.isArray(manifest.criticalFiles)
  ) {
    throw safeFailure("backup manifest is invalid");
  }
  validateProofTables(manifest.database.tables);
  const paths = new Set();
  for (const entry of manifest.criticalFiles) {
    if (
      !entry
      || typeof entry.path !== "string"
      || entry.path.startsWith("/")
      || entry.path.split("/").some((part) => part === ".." || part === "" || part === ".")
      || paths.has(entry.path)
      || !/^[0-7]{4}$/.test(entry.mode || "")
      || !SHA256_PATTERN.test(entry.sha256 || "")
    ) {
      throw safeFailure("backup manifest critical-file metadata is invalid");
    }
    paths.add(entry.path);
    if (entry.type === "file") {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || "target" in entry) {
        throw safeFailure("backup manifest critical-file metadata is invalid");
      }
    } else if (
      entry.type !== "symlink"
      || typeof entry.target !== "string"
      || "size" in entry
    ) {
      throw safeFailure("backup manifest critical-file metadata is invalid");
    }
  }
}

function recoveryTlsDomain(manifest) {
  const domains = new Set(manifest.criticalFiles.flatMap((entry) => {
    const match = /^recovery-config\/etc\/letsencrypt\/renewal\/([^/]+)\.conf$/.exec(entry.path);
    if (!match) return [];
    return [activeTlsDomain({ NPAY_BACKUP_TLS_DOMAIN: match[1] })];
  }));
  if (domains.size !== 1) throw safeFailure("backup must identify one supported recovery TLS domain");
  return [...domains][0];
}

function assertRequiredRestoredContent(bundleRoot, manifest) {
  const domain = recoveryTlsDomain(manifest);
  const criticalFiles = new Map(manifest.criticalFiles.map((entry) => [entry.path, entry]));
  for (const relativePath of [
    "database/database.dump",
    "runtime/current/bin/node",
    "recovery-config/etc/npay/npay.env",
  ]) {
    if (!criticalFiles.has(relativePath)) {
      throw safeFailure("backup manifest is missing required recovery content");
    }
  }
  const preserved = criticalFiles.has("recovery-config/etc/systemd/system/npay.service");
  const requiredRecoveryFiles = [
    ...(preserved ? [
      "recovery-config/etc/systemd/system/npay.service",
      "recovery-config/etc/npay/backup-layout.json",
      "recovery-config/etc/nginx/sites-available/npay",
      "recovery-config/etc/nginx/conf.d/npay-websocket.conf",
      "recovery-config/etc/timezone",
      "recovery-config/etc/letsencrypt/renewal-hooks/deploy/npay-nginx-reload",
      "backup-tools/run.cjs",
      "backup-tools/layout.cjs",
    ] : [
    "recovery-config/etc/npay/production-data-ready",
    "recovery-config/etc/systemd/system/npay-app.service",
    "recovery-config/etc/nginx/sites-available/npay-domain",
    "recovery-config/etc/nginx/sites-available/npay-default",
    "recovery-config/etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx",
    ]),
    "recovery-config/etc/nginx/conf.d/npay-cloudflare-realip.conf",
    `recovery-config/etc/letsencrypt/renewal/${domain}.conf`,
    `recovery-config/etc/letsencrypt/live/${domain}/cert.pem`,
    `recovery-config/etc/letsencrypt/live/${domain}/chain.pem`,
    `recovery-config/etc/letsencrypt/live/${domain}/fullchain.pem`,
    `recovery-config/etc/letsencrypt/live/${domain}/privkey.pem`,
  ];
  for (const relativePath of requiredRecoveryFiles) {
    const entry = criticalFiles.get(relativePath);
    if (!entry || entry.type !== "file") {
      throw safeFailure("backup is missing required regular recovery config material");
    }
  }
  for (const [relativePath, target] of (preserved ? [
    ["recovery-config/etc/nginx/sites-enabled/npay", "../sites-available/npay"],
  ] : [
    [
      "recovery-config/etc/nginx/sites-enabled/npay-domain",
      "../sites-available/npay-domain",
    ],
    [
      "recovery-config/etc/nginx/sites-enabled/npay-default",
      "../sites-available/npay-default",
    ],
  ])) {
    const entry = criticalFiles.get(relativePath);
    if (!entry || entry.type !== "symlink" || entry.target !== target) {
      throw safeFailure("backup nginx recovery links are invalid");
    }
  }
  for (const relativePath of [
    "application/source",
    "application/dist",
    "application/node_modules",
    "application/uploads",
  ]) {
    const absolutePath = path.join(bundleRoot, relativePath);
    let stat;
    try {
      stat = fs.lstatSync(absolutePath);
    } catch {
      throw safeFailure("backup is missing required recovery content");
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw safeFailure("backup recovery content has an unsafe directory");
    }
  }
}

function compareCriticalFiles(actual, expected) {
  const sortByPath = (entries) => [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const restored = sortByPath(actual);
  const manifest = sortByPath(expected);
  if (restored.length !== manifest.length) {
    throw safeFailure("restored critical-file inventory does not match the backup manifest");
  }
  for (let index = 0; index < restored.length; index += 1) {
    const left = restored[index];
    const right = manifest[index];
    if (
      left.path !== right.path
      || left.type !== right.type
      || left.mode !== right.mode
      || left.sha256 !== right.sha256
      || (left.type === "file" && left.size !== right.size)
      || (left.type === "symlink" && left.target !== right.target)
    ) {
      throw safeFailure("restored critical-file inventory does not match the backup manifest");
    }
  }
}

async function validateRequiredRecoveryMaterial(bundleRoot, manifest, signal) {
  const domain = recoveryTlsDomain(manifest);
  const files = new Map(manifest.criticalFiles.map((entry) => [entry.path, entry]));
  const pemHeaders = new Map([
    [`recovery-config/etc/letsencrypt/live/${domain}/cert.pem`, "-----BEGIN CERTIFICATE-----"],
    [`recovery-config/etc/letsencrypt/live/${domain}/chain.pem`, "-----BEGIN CERTIFICATE-----"],
    [`recovery-config/etc/letsencrypt/live/${domain}/fullchain.pem`, "-----BEGIN CERTIFICATE-----"],
    [`recovery-config/etc/letsencrypt/live/${domain}/privkey.pem`, "private-key"],
  ]);
  for (const [relativePath, expectedHeader] of pemHeaders) {
    throwIfAborted(signal);
    const entry = files.get(relativePath);
    const filePath = path.join(bundleRoot, relativePath);
    let handle;
    try {
      if (!entry || entry.type !== "file" || entry.mode !== "0600") {
        throw safeFailure("backup TLS material is not a private regular file");
      }
      handle = await fsp.open(filePath, "r");
      throwIfAborted(signal);
      const stat = await handle.stat();
      throwIfAborted(signal);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o7777) !== 0o600) {
        throw safeFailure("backup TLS material is not a private regular file");
      }
      const header = Buffer.alloc(128);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      throwIfAborted(signal);
      const text = header.subarray(0, bytesRead).toString("ascii");
      const validHeader = expectedHeader === "private-key"
        ? /^-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(text)
        : text.startsWith(expectedHeader);
      if (!validHeader) {
        throw safeFailure("backup TLS material is not valid PEM content");
      }
    } catch (error) {
      if (error?.safeToReport) throw error;
      throw safeFailure("backup TLS material is missing or invalid");
    } finally {
      await handle?.close().catch(() => {});
    }
  }
}

async function assertSymlinksStayInside(bundleRoot, criticalFiles, signal) {
  const realRoot = await fsp.realpath(bundleRoot);
  throwIfAborted(signal);
  for (const entry of criticalFiles) {
    throwIfAborted(signal);
    if (entry.type !== "symlink") continue;
    if (path.isAbsolute(entry.target)) {
      throw safeFailure("restored backup contains a symlink outside its private root");
    }
    let resolved;
    try {
      resolved = await fsp.realpath(path.join(bundleRoot, entry.path));
      throwIfAborted(signal);
    } catch (error) {
      if (error?.safeToReport) throw error;
      throw safeFailure("restored backup contains an invalid symlink");
    }
    const relative = path.relative(realRoot, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw safeFailure("restored backup contains a symlink outside its private root");
    }
  }
}

function fieldText(block, start, length) {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
}

function tarOctal(block, start, length) {
  const value = fieldText(block, start, length).trim();
  if (!value) return 0;
  if (!/^[0-7]+$/.test(value)) throw safeFailure("backup archive contains invalid tar metadata");
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw safeFailure("backup archive contains invalid tar metadata");
  }
  return number;
}

function parsePaxRecords(payload) {
  const records = {};
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space < 0) throw safeFailure("backup archive contains invalid extended tar metadata");
    const lengthText = payload.subarray(offset, space).toString("ascii");
    if (!/^\d+$/.test(lengthText)) {
      throw safeFailure("backup archive contains invalid extended tar metadata");
    }
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= space - offset + 2 || offset + length > payload.length) {
      throw safeFailure("backup archive contains invalid extended tar metadata");
    }
    const record = payload.subarray(space + 1, offset + length);
    if (record[record.length - 1] !== 0x0a) {
      throw safeFailure("backup archive contains invalid extended tar metadata");
    }
    const equals = record.indexOf(0x3d);
    if (equals <= 0) throw safeFailure("backup archive contains invalid extended tar metadata");
    records[record.subarray(0, equals).toString("utf8")] =
      record.subarray(equals + 1, record.length - 1).toString("utf8");
    offset += length;
  }
  return records;
}

function validateArchivePath(value) {
  if (
    typeof value !== "string"
    || !value
    || value.startsWith("/")
    || value.includes("\\")
    || value.includes("\0")
  ) {
    throw safeFailure("backup archive contains an unsafe path");
  }
  const normalized = value.replace(/\/+$/, "");
  const parts = normalized.split("/");
  if (
    !normalized
    || parts.some((part) => !part || part === "." || part === "..")
    || parts[0] !== "npay-backup"
  ) {
    throw safeFailure("backup archive contains an unsafe path");
  }
  return normalized;
}

function validateArchiveLink(memberPath, target) {
  if (
    typeof target !== "string"
    || !target
    || path.posix.isAbsolute(target)
    || target.includes("\\")
    || target.includes("\0")
  ) {
    throw safeFailure("backup archive contains an unsafe symlink");
  }
  const resolved = path.posix.resolve("/", path.posix.dirname(memberPath), target);
  if (resolved !== "/npay-backup" && !resolved.startsWith("/npay-backup/")) {
    throw safeFailure("backup archive contains an unsafe symlink");
  }
}

async function validateTarArchive(archivePath, signal) {
  throwIfAborted(signal);
  const gunzip = zlib.createGunzip();
  const input = fs.createReadStream(archivePath);
  input.once("error", (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  const iterator = gunzip[Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  let ended = false;

  async function readBytes(length, allowEof = false) {
    while (buffered.length < length && !ended) {
      throwIfAborted(signal);
      const next = await iterator.next();
      throwIfAborted(signal);
      if (next.done) ended = true;
      else buffered = buffered.length
        ? Buffer.concat([buffered, next.value])
        : next.value;
    }
    if (buffered.length < length) {
      if (allowEof && buffered.length === 0) return null;
      throw safeFailure("backup archive is truncated");
    }
    const result = buffered.subarray(0, length);
    buffered = buffered.subarray(length);
    return result;
  }

  async function skipBytes(length) {
    let remaining = length;
    while (remaining > 0) {
      const chunkSize = Math.min(remaining, 64 * 1024);
      await readBytes(chunkSize);
      remaining -= chunkSize;
    }
  }

  const members = new Map();
  const symlinks = new Map();
  let globalPax = {};
  let localPax = {};
  let longName = null;
  let longLink = null;
  let sawEnd = false;
  try {
    while (true) {
      throwIfAborted(signal);
      const header = await readBytes(512, true);
      throwIfAborted(signal);
      if (!header) break;
      if (header.every((byte) => byte === 0)) {
        sawEnd = true;
        break;
      }
      const size = tarOctal(header, 124, 12);
      if (size > Number.MAX_SAFE_INTEGER) throw safeFailure("backup archive metadata is too large");
      const type = String.fromCharCode(header[156] || 0);
      const headerName = fieldText(header, 0, 100);
      const prefix = fieldText(header, 345, 155);
      const combinedName = prefix ? `${prefix}/${headerName}` : headerName;
      const headerLink = fieldText(header, 157, 100);
      const paddedSize = Math.ceil(size / 512) * 512;
      if (["x", "g", "L", "K"].includes(type)) {
        if (size > 16 * 1024 * 1024) {
          throw safeFailure("backup archive extended metadata is too large");
        }
        const payload = await readBytes(size);
        throwIfAborted(signal);
        if (paddedSize > size) await readBytes(paddedSize - size);
        if (type === "x") localPax = { ...localPax, ...parsePaxRecords(payload) };
        else if (type === "g") globalPax = { ...globalPax, ...parsePaxRecords(payload) };
        else if (type === "L") longName = payload.toString("utf8").replace(/\0+$/, "");
        else longLink = payload.toString("utf8").replace(/\0+$/, "");
        continue;
      }
      const pax = { ...globalPax, ...localPax };
      const rawName = pax.path || longName || combinedName;
      const rawLink = pax.linkpath || longLink || headerLink;
      const memberPath = validateArchivePath(rawName);
      if (members.has(memberPath)) throw safeFailure("backup archive contains duplicate paths");
      const firstChild = memberPath.split("/")[1];
      if (
        memberPath !== "npay-backup"
        && memberPath !== "npay-backup/manifest.json"
        && !["database", "application", "runtime", "recovery-config", "backup-tools"].includes(firstChild)
      ) {
        throw safeFailure("backup archive contains an unexpected bundle path");
      }
      if (!["\0", "0", "5", "2"].includes(type)) {
        throw safeFailure("backup archive contains an unsupported tar entry");
      }
      const normalizedType = type === "5" ? "directory" : type === "2" ? "symlink" : "file";
      if (normalizedType === "symlink") {
        validateArchiveLink(memberPath, rawLink);
        symlinks.set(memberPath, rawLink);
      }
      members.set(memberPath, normalizedType);
      if (normalizedType !== "file" && size !== 0) {
        throw safeFailure("backup archive contains invalid non-file data");
      }
      if (paddedSize) await skipBytes(paddedSize);
      throwIfAborted(signal);
      localPax = {};
      longName = null;
      longLink = null;
    }
    if (!sawEnd) throw safeFailure("backup archive has no end marker");

    if (buffered.some((byte) => byte !== 0)) {
      throw safeFailure("backup archive has data after its end marker");
    }
    while (!ended) {
      throwIfAborted(signal);
      const next = await iterator.next();
      throwIfAborted(signal);
      if (next.done) ended = true;
      else if (next.value.some((byte) => byte !== 0)) {
        throw safeFailure("backup archive has data after its end marker");
      }
    }
    if (members.get("npay-backup") !== "directory"
        || members.get("npay-backup/manifest.json") !== "file") {
      throw safeFailure("backup archive has no bundle manifest");
    }
    for (const memberPath of members.keys()) {
      const parts = memberPath.split("/");
      for (let index = 1; index < parts.length; index += 1) {
        const ancestor = parts.slice(0, index).join("/");
        const ancestorType = members.get(ancestor);
        if (
          symlinks.has(ancestor)
          || (ancestorType !== undefined && ancestorType !== "directory")
        ) {
          throw safeFailure("backup archive attempts to extract through a non-directory path");
        }
      }
    }
    return { entries: members.size, symlinks };
  } catch (error) {
    input.destroy();
    gunzip.destroy();
    if (error?.safeToReport) throw error;
    throw safeFailure("backup archive could not be validated");
  }
}

async function extractTarArchive(paths, archivePath, destination, signal) {
  throwIfAborted(signal);
  await runChildSilent(paths.tar, [
    "--extract",
    "--gzip",
    `--file=${archivePath}`,
    `--directory=${destination}`,
    "--no-same-owner",
    "--same-permissions",
    "--delay-directory-restore",
  ], { env: { PATH: "/usr/bin:/bin" }, signal });
  throwIfAborted(signal);
}

async function readManifest(bundleRoot) {
  const manifestPath = path.join(bundleRoot, "manifest.json");
  let stat;
  try {
    stat = await fsp.lstat(manifestPath);
  } catch {
    throw safeFailure("restored backup manifest is missing");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) {
    throw safeFailure("restored backup manifest is unsafe");
  }
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
  } catch {
    throw safeFailure("restored backup manifest is invalid");
  }
  validateManifest(manifest);
  return manifest;
}

async function validateRestoredBundle(bundleRoot, manifest, signal) {
  throwIfAborted(signal);
  assertRequiredRestoredContent(bundleRoot, manifest);
  const actual = await inventoryCriticalFiles(bundleRoot, [
    "database",
    "application/source",
    "application/dist",
    "application/node_modules",
    "application/uploads",
    "runtime/current",
    "recovery-config",
    ...(manifest.criticalFiles.some(entry => entry.path.startsWith("backup-tools/"))
      ? ["backup-tools"] : []),
  ], signal);
  throwIfAborted(signal);
  compareCriticalFiles(actual, manifest.criticalFiles);
  await assertSymlinksStayInside(bundleRoot, actual, signal);
  throwIfAborted(signal);
  await validateRequiredRecoveryMaterial(bundleRoot, manifest, signal);
  throwIfAborted(signal);
  const dumpPath = path.join(bundleRoot, "database/database.dump");
  const dumpStat = await fsp.lstat(dumpPath);
  throwIfAborted(signal);
  if (!dumpStat.isFile() || dumpStat.isSymbolicLink() || dumpStat.size === 0) {
    throw safeFailure("restored database dump is invalid");
  }
  const nodePath = path.join(bundleRoot, "runtime/current/bin/node");
  const realNodePath = await fsp.realpath(nodePath).catch(() => {
    throw safeFailure("restored Node executable is invalid");
  });
  throwIfAborted(signal);
  const rootReal = await fsp.realpath(bundleRoot);
  const relativeNode = path.relative(rootReal, realNodePath);
  throwIfAborted(signal);
  const nodeStat = await fsp.stat(realNodePath);
  throwIfAborted(signal);
  if (
    relativeNode === ".."
    || relativeNode.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeNode)
    || !nodeStat.isFile()
    || (nodeStat.mode & 0o111) === 0
  ) {
    throw safeFailure("restored Node executable is invalid");
  }
  const nodeVersion = (await runChildCapture(realNodePath, ["--version"], {
    env: {},
    cwd: bundleRoot,
    maxStdout: 256,
    timeoutMs: 30_000,
    signal,
  })).trim();
  throwIfAborted(signal);
  if (nodeVersion !== manifest.versions.node) {
    throw safeFailure("restored Node version does not match the backup manifest");
  }
  return { dumpPath, tableCount: manifest.database.tableCount };
}

async function createDatabase(paths, databaseName, signal) {
  throwIfAborted(signal);
  await runChildSilent(paths.runuser, [
    "-u",
    "postgres",
    "--",
    paths.createdb,
    "--template=template0",
    "--",
    databaseName,
  ], { env: { PATH: "/usr/bin:/bin" }, signal });
}

async function dropDatabase(paths, databaseName, signal) {
  throwIfAborted(signal);
  await runChildSilent(paths.runuser, [
    "-u",
    "postgres",
    "--",
    paths.dropdb,
    "--",
    databaseName,
  ], { env: { PATH: "/usr/bin:/bin" }, signal });
}

async function verifyDatabaseAsPostgres(paths, databaseName, signal) {
  throwIfAborted(signal);
  if (!DATABASE_NAME_PATTERN.test(databaseName)) {
    throw safeFailure("verification database name is invalid");
  }
  const output = await runChildCapture(paths.runuser, [
    "-u",
    "postgres",
    "--",
    paths.activeNode,
    paths.verifyDbScript,
  ], {
    env: { PGDATABASE: databaseName },
    maxStdout: 16 * 1024 * 1024,
    timeoutMs: 60 * 60 * 1000,
    signal,
  });
  throwIfAborted(signal);
  let proof;
  try {
    proof = JSON.parse(output);
  } catch {
    throw safeFailure("restored database proof is invalid");
  }
  if (
    proof?.format !== "npay-db-proof-v1"
    || proof.snapshotIsolation !== "REPEATABLE READ READ ONLY"
    || proof.timezone !== "UTC"
    || !Array.isArray(proof.tables)
  ) {
    throw safeFailure("restored database proof is incomplete");
  }
  validateProofTables(proof.tables);
  return proof;
}

async function writeDatabaseMarker(workDir, databaseName, token) {
  const markerPath = path.join(workDir, ".verification-database-owner");
  const handle = await fsp.open(markerPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({
      format: "npay-backup-verify-owner-v1",
      databaseName,
      token,
    })}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return markerPath;
}

async function ownsVerificationDatabase(markerPath, databaseName, token, ownerUid) {
  try {
    const stat = await fsp.lstat(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== ownerUid) return false;
    const marker = JSON.parse(await fsp.readFile(markerPath, "utf8"));
    return marker?.format === "npay-backup-verify-owner-v1"
      && marker.databaseName === databaseName
      && marker.token === token;
  } catch {
    return false;
  }
}

async function runVerification({
  env = process.env,
  paths = DEFAULT_PATHS,
  dependencies = {},
  requireRoot = true,
  now = Date.now,
  signal: externalSignal,
} = {}) {
  if (requireRoot && process.getuid?.() !== 0) {
    throw safeFailure("backup verification service must run as root");
  }
  const settings = validateVerificationEnvironment(env);
  const ownerUid = requireRoot ? 0 : process.getuid?.() ?? 0;
  await secureStateDirectory(paths.stateDir, ownerUid);
  const keyPolicy = await (dependencies.verifyKeyPolicy || verifyKeyPolicy)(
    paths.keyPolicy || path.join(paths.stateDir, "key-policy.json"),
    settings.passphrase,
    { ownerUid },
  );
  const success = await readSuccessMetadata(paths.stateDir, ownerUid);
  if (success.keyVersion !== keyPolicy.keyVersion) {
    throw safeFailure("successful backup key version does not match the pinned policy");
  }

  const workDir = path.join(paths.stateDir, "verify-work");
  try {
    await fsp.mkdir(workDir, { mode: 0o700 });
  } catch {
    throw safeFailure("private backup verification work directory is unavailable");
  }
  let workStat;
  try {
    workStat = await fsp.lstat(workDir);
    if (!workStat.isDirectory() || workStat.isSymbolicLink() || workStat.uid !== ownerUid) {
      throw safeFailure("private backup verification work directory is unsafe");
    }
    await fsp.chmod(workDir, 0o700);
  } catch (error) {
    if (
      workStat?.isDirectory()
      && !workStat.isSymbolicLink()
      && workStat.uid === ownerUid
    ) {
      const current = await fsp.lstat(workDir).catch(() => null);
      if (current?.isDirectory() && !current.isSymbolicLink()
          && current.dev === workStat.dev && current.ino === workStat.ino) {
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (error?.safeToReport) throw error;
    throw safeFailure("private backup verification work directory is unsafe");
  }
  let interruption;
  const operationController = new AbortController();
  const requestAbortControllers = new Set();
  const handleTermination = () => {
    if (interruption) return;
    interruption = safeFailure("backup verification interrupted");
    operationController.abort();
    for (const controller of requestAbortControllers) controller.abort();
    void terminateWorkers().catch(() => {});
  };
  externalSignal?.addEventListener("abort", handleTermination, { once: true });
  if (externalSignal?.aborted) handleTermination();
  if (requireRoot) {
    process.once("SIGINT", handleTermination);
    process.once("SIGTERM", handleTermination);
  }
  const throwIfInterrupted = () => {
    if (interruption || operationController.signal.aborted) {
      throw interruption || safeFailure("backup verification interrupted");
    }
  };
  let databaseName;
  let databaseToken;
  let markerPath;
  let databaseCreated = false;
  let cleanupError;
  try {
    const encryptedPath = path.join(workDir, "latest.npaybk");
    const plaintextPath = path.join(workDir, "latest.tar.gz");
    const extractionRoot = path.join(workDir, "restored");
    throwIfInterrupted();
    await fsp.mkdir(extractionRoot, { mode: 0o700 });

    throwIfInterrupted();
    const client = (dependencies.createS3Client || createS3Client)({
      ...settings.s3,
      timeoutMs: 300_000,
      fetchImpl: (url, options = {}) => {
        throwIfInterrupted();
        const controller = new AbortController();
        requestAbortControllers.add(controller);
        return globalThis.fetch(url, {
          ...options,
          signal: options.signal
            ? AbortSignal.any([options.signal, controller.signal])
            : controller.signal,
        });
      },
    });
    await client.downloadFile(success.objectKey, encryptedPath);
    throwIfInterrupted();
    const encryptedStat = await fsp.lstat(encryptedPath);
    const encryptedSha256 = await sha256File(encryptedPath);
    throwIfInterrupted();
    if (!encryptedStat.isFile() || encryptedStat.isSymbolicLink()
        || encryptedStat.uid !== ownerUid
        || (encryptedStat.mode & 0o077) !== 0
        || encryptedStat.size !== success.encryptedBytes
        || encryptedSha256 !== success.encryptedSha256) {
      throw safeFailure("latest backup encrypted size or SHA-256 does not match its success metadata");
    }

    throwIfInterrupted();
    await (dependencies.decryptFile || decryptFile)({
      inputPath: encryptedPath,
      outputPath: plaintextPath,
      passphrase: settings.passphrase,
    });
    throwIfInterrupted();
    const plaintextStat = await fsp.lstat(plaintextPath);
    if (
      !plaintextStat.isFile()
      || plaintextStat.isSymbolicLink()
      || plaintextStat.uid !== ownerUid
      || (plaintextStat.mode & 0o077) !== 0
    ) {
      throw safeFailure("decrypted backup archive is not a private regular file");
    }
    const archive = await (dependencies.validateTarArchive || validateTarArchive)(
      plaintextPath,
      operationController.signal,
    );
    throwIfInterrupted();
    await (dependencies.extractTarArchive || extractTarArchive)(
      paths,
      plaintextPath,
      extractionRoot,
      operationController.signal,
    );
    throwIfInterrupted();

    const bundleRoot = path.join(extractionRoot, "npay-backup");
    throwIfInterrupted();
    const manifest = await readManifest(bundleRoot);
    throwIfInterrupted();
    if (manifest.keyVersion !== keyPolicy.keyVersion) {
      throw safeFailure("backup manifest key version does not match the pinned policy");
    }
    const restored = await (dependencies.validateRestoredBundle || validateRestoredBundle)(
      bundleRoot,
      manifest,
      operationController.signal,
    );
    throwIfInterrupted();
    if (success.tableCount !== manifest.database.tableCount) {
      throw safeFailure("backup table count does not match its success metadata");
    }

    databaseName = makeDatabaseName(typeof now === "function" ? now() : now);
    if (!DATABASE_NAME_PATTERN.test(databaseName)) {
      throw safeFailure("verification database name is invalid");
    }
    databaseToken = crypto.randomBytes(16).toString("hex");
    markerPath = await writeDatabaseMarker(workDir, databaseName, databaseToken);
    throwIfInterrupted();
    await (dependencies.createDatabase || createDatabase)(
      paths,
      databaseName,
      operationController.signal,
    );
    databaseCreated = true;
    throwIfInterrupted();

    throwIfInterrupted();
    if (dependencies.restoreDump) {
      await dependencies.restoreDump({
        paths,
        dumpPath: restored.dumpPath,
        databaseName,
        signal: operationController.signal,
      });
    } else {
      await restoreDumpAsPostgres({
        paths,
        dumpPath: restored.dumpPath,
        databaseName,
        signal: operationController.signal,
      });
    }
    throwIfInterrupted();
    const proof = await (dependencies.verifyDatabase || verifyDatabaseAsPostgres)(
      paths,
      databaseName,
      operationController.signal,
    );
    throwIfInterrupted();
    compareDatabaseProof(manifest.database.tables, proof.tables);
    throwIfInterrupted();
    return {
      verified: true,
      tableCount: proof.tables.length,
      archiveEntries: archive.entries,
    };
  } finally {
    try {
      await terminateWorkers();
    } catch {
      cleanupError = safeFailure("verification subprocess cleanup failed");
    }
    if (databaseCreated) {
      const guarded = await ownsVerificationDatabase(
        markerPath,
        databaseName,
        databaseToken,
        ownerUid,
      );
      if (guarded) {
        try {
          await (dependencies.dropDatabase || dropDatabase)(paths, databaseName);
        } catch {
          cleanupError = safeFailure("temporary verification database cleanup failed");
        }
      } else {
        cleanupError = safeFailure("temporary verification database ownership guard failed");
      }
    }
    try {
      const current = await fsp.lstat(workDir);
      if (
        current.isDirectory()
        && !current.isSymbolicLink()
        && current.uid === ownerUid
        && current.dev === workStat.dev
        && current.ino === workStat.ino
      ) {
        await fsp.rm(workDir, { recursive: true, force: true });
      } else {
        cleanupError = safeFailure("private backup verification work directory cleanup failed");
      }
    } catch {
      cleanupError = safeFailure("private backup verification work directory cleanup failed");
    }
    if (requireRoot) {
      process.removeListener("SIGINT", handleTermination);
      process.removeListener("SIGTERM", handleTermination);
    }
    externalSignal?.removeEventListener("abort", handleTermination);
    requestAbortControllers.clear();
    if (cleanupError) throw cleanupError;
  }
}

if (require.main === module) {
  runVerification().then(
    (result) => {
      process.stdout.write(
        `Backup verification complete: tables=${result.tableCount} verified=${result.verified}.\n`,
      );
    },
    (error) => {
      const message = error?.safeToReport
        || error instanceof BackupCryptoError
        || error instanceof S3BackupError
        ? error.message
        : "an unexpected internal error occurred; details are redacted";
      process.stderr.write(`NPAY backup verification failed: ${message}.\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = {
  DATABASE_NAME_PATTERN,
  DEFAULT_PATHS,
  assertSymlinksStayInside,
  compareCriticalFiles,
  compareDatabaseProof,
  createDatabase,
  dropDatabase,
  makeDatabaseName,
  readSuccessMetadata,
  recoveryTlsDomain,
  runVerification,
  validateArchiveLink,
  validateArchivePath,
  validateManifest,
  validateProofTables,
  validateTarArchive,
  validateVerificationEnvironment,
};