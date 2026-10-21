"use strict";

const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_OUTBOX = "/var/lib/npay-backup/reports";
const MAX_FILES_PER_FLUSH = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX_SECRET_RE = /^[0-9a-f]{64}$/;
const REPORT_FIELDS = new Set([
  "version", "job", "mode", "slot", "attemptId", "status",
  "startedAt", "completedAt", "proof", "errorCode",
]);

function validateReport(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("INVALID_REPORT");
  }
  if (Object.keys(report).some((field) => !REPORT_FIELDS.has(field))) {
    throw new Error("INVALID_REPORT");
  }
  if (report.version !== 1
      || !["r2", "github"].includes(report.job)
      || !["scheduled", "manual"].includes(report.mode)
      || !UUID_RE.test(report.attemptId || "")
      || !["success", "failure"].includes(report.status)
      || !isIsoDate(report.startedAt)
      || !isIsoDate(report.completedAt)
      || Date.parse(report.startedAt) > Date.parse(report.completedAt)
      || !isIsoDate(report.slot)
      || (report.status === "success" && report.errorCode !== undefined)
      || (report.status === "failure"
        && (typeof report.errorCode !== "string" || !/^[A-Z][A-Z0-9_]{0,47}$/.test(report.errorCode)))) {
    throw new Error("INVALID_REPORT");
  }
  if (!Object.prototype.hasOwnProperty.call(report, "proof")) throw new Error("INVALID_REPORT");
  if (report.proof !== null && !isSafeProof(report.job, report.proof)) throw new Error("INVALID_REPORT");
  if (report.status === "success" && report.proof === null) throw new Error("INVALID_REPORT");
}

function isIsoDate(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function isSafeProof(job, proof) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  const keys = Object.keys(proof);
  if (job === "github") {
    return keys.length === 4
      && keys.every((key) => ["commitSha", "repository", "branch", "changed"].includes(key))
      && typeof proof.commitSha === "string" && /^[0-9a-f]{40,64}$/i.test(proof.commitSha)
      && proof.repository === "yugwanggug/donkibisang-code-backup"
      && proof.branch === "vps-backup"
      && typeof proof.changed === "boolean";
  }
  const expected = [
    "format", "completedAt", "keyVersion", "objectKey", "encryptedBytes",
    "encryptedSha256", "archiveEntries", "tableCount",
  ];
  return keys.length === expected.length
    && keys.every((key) => expected.includes(key))
    && proof.format === "npay-backup-success-v1"
    && isIsoDate(proof.completedAt)
    && typeof proof.keyVersion === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(proof.keyVersion)
    && typeof proof.objectKey === "string"
    && /^npay\/archives\/[A-Za-z0-9_.-]+\.npaybk$/.test(proof.objectKey)
    && Number.isSafeInteger(proof.encryptedBytes) && proof.encryptedBytes > 0
    && typeof proof.encryptedSha256 === "string" && /^[0-9a-f]{64}$/i.test(proof.encryptedSha256)
    && Number.isSafeInteger(proof.archiveEntries) && proof.archiveEntries > 0
    && Number.isSafeInteger(proof.tableCount) && proof.tableCount >= 0;
}

function getEndpoint(env = process.env) {
  const secret = env.BACKUP_MONITOR_REPORT_SECRET;
  const base = env.BACKUP_MONITOR_URL;
  if (typeof secret !== "string" || !HEX_SECRET_RE.test(secret)
      || typeof base !== "string" || !base) {
    throw new Error("MONITOR_CONFIG");
  }
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error("MONITOR_CONFIG");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password
      || parsed.search || parsed.hash) {
    throw new Error("MONITOR_CONFIG");
  }
  parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/report`;
  return { endpoint: parsed.toString(), secret };
}

async function ensurePrivateOutbox(outboxDir) {
  await fs.mkdir(outboxDir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(outboxDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()
      || (typeof process.getuid === "function" && stat.uid !== process.getuid())
      || (stat.mode & 0o077) !== 0) {
    throw new Error("OUTBOX_PERMISSIONS");
  }
  const parentStat = await fs.lstat(path.dirname(outboxDir));
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()
      || (typeof process.getuid === "function" && parentStat.uid !== process.getuid())
      || (parentStat.mode & 0o077) !== 0) {
    throw new Error("OUTBOX_PARENT_PERMISSIONS");
  }
}

async function acquireFlushLock(outboxDir, options = {}) {
  const lockPath = options.lockPath || path.join(path.dirname(outboxDir), "reports.flush.lock");
  try {
    const handle = await fs.open(lockPath, "a", 0o600);
    await handle.close();
    const stat = await fs.lstat(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()
        || (typeof process.getuid === "function" && stat.uid !== process.getuid())
        || (stat.mode & 0o077) !== 0) {
      throw new Error("REPORT_LOCK_PERMISSIONS");
    }
  } catch {
    throw new Error("REPORT_LOCK_UNAVAILABLE");
  }
  const waitMs = Math.max(0, Math.min(options.lockWaitMs ?? 20000, 60000));
  const flock = options.flock || "/usr/bin/flock";
  const shell = options.shell || "/bin/sh";
  const cat = options.cat || "/bin/cat";
  const spawnImpl = options.spawn || spawn;
  const child = spawnImpl(flock, [
    "-w", String(Math.ceil(waitMs / 1000)),
    lockPath,
    shell,
    "-c",
    `printf 'NPAY_REPORT_LOCKED\\n'; exec '${cat}'`,
  ], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root" },
  });
  return new Promise((resolve, reject) => {
    let received = "";
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("REPORT_LOCK_TIMEOUT")), waitMs + 3000);
    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout?.removeAllListeners();
      child.removeAllListeners("error");
      child.removeAllListeners("exit");
    };
    const finish = (error, release) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        child.stdin?.end();
        if (child.pid) {
          try { process.kill(-child.pid, "SIGTERM"); } catch {}
        }
        reject(error);
      } else {
        resolve(release);
      }
    };
    child.stdout?.on("data", (chunk) => {
      received += chunk.toString("utf8");
      if (received.includes("NPAY_REPORT_LOCKED\n")) {
        finish(null, async () => {
          child.stdin?.end();
          await new Promise((done) => {
            if (child.exitCode !== null || child.signalCode !== null) return done();
            child.once("exit", done);
            setTimeout(() => {
              if (child.pid) {
                try { process.kill(-child.pid, "SIGTERM"); } catch {}
              }
              done();
            }, 2000).unref();
          });
        });
      }
    });
    child.once("error", () => finish(new Error("REPORT_LOCK_UNAVAILABLE")));
    child.once("exit", (code) => {
      if (!settled) finish(new Error(code === 1 ? "REPORT_LOCK_BUSY" : "REPORT_LOCK_UNAVAILABLE"));
    });
  });
}

async function syncDirectory(dir) {
  let handle;
  try {
    handle = await fs.open(dir, "r");
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function queueReport(report, options = {}) {
  validateReport(report);
  const outboxDir = options.outboxDir || DEFAULT_OUTBOX;
  await ensurePrivateOutbox(outboxDir);
  const id = crypto.randomUUID();
  const filePath = path.join(outboxDir, `${id}.json`);
  const temporaryPath = path.join(outboxDir, `.${id}.tmp`);
  const body = `${JSON.stringify(report)}\n`;
  let handle;
  try {
    handle = await fs.open(temporaryPath, "wx", 0o600);
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporaryPath, filePath);
    await syncDirectory(outboxDir);
  } catch {
    await handle?.close().catch(() => {});
    await fs.unlink(temporaryPath).catch(() => {});
    throw new Error("OUTBOX_WRITE");
  }
  try {
    await require("./telegram-notifier.cjs").enqueueOutcome(report, {
      configFile: options.telegramConfigFile,
      stateDir: options.telegramStateDir,
    });
  } catch {
    process.stderr.write("Direct Telegram report could not be queued; external monitor report is retained.\n");
  }
  return filePath;
}

function signatureFor(secret, timestamp, rawBody) {
  return crypto.createHmac("sha256", secret)
    .update(`${timestamp}\n${rawBody}`, "utf8")
    .digest("hex");
}

async function deliverFile(filePath, options) {
  const env = options.env || process.env;
  let endpoint;
  try {
    endpoint = getEndpoint(env);
  } catch {
    return false;
  }
  let stat;
  let rawBody;
  try {
    stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()
        || (typeof process.getuid === "function" && stat.uid !== process.getuid())
        || (stat.mode & 0o077) !== 0) return false;
    rawBody = await fs.readFile(filePath, "utf8");
    validateReport(JSON.parse(rawBody));
  } catch {
    return false;
  }

  const timestamp = String(Date.now());
  const signature = signatureFor(endpoint.secret, timestamp, rawBody);
  const timeoutMs = Math.max(250, Math.min(options.requestTimeoutMs || 5000, 15000));
  try {
    const response = await (options.fetch || globalThis.fetch)(endpoint.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        "x-npay-time": timestamp,
        "x-npay-signature": signature,
      },
      body: rawBody,
    });
    if (!response || response.status < 200 || response.status >= 300) return false;
    await fs.unlink(filePath);
    return true;
  } catch {
    return false;
  }
}

async function flushOutbox(options = {}) {
  try {
    await require("./telegram-notifier.cjs").flush({
      configFile: options.telegramConfigFile,
      stateDir: options.telegramStateDir,
      fetch: options.telegramFetch,
    });
  } catch {
    process.stderr.write("Direct Telegram delivery is pending; private queue will be retried.\n");
  }
  const outboxDir = options.outboxDir || DEFAULT_OUTBOX;
  try {
    await ensurePrivateOutbox(outboxDir);
  } catch {
    return { delivered: 0, remaining: 1 };
  }

  let releaseLock;
  try {
    releaseLock = await (options.acquireFlushLock || acquireFlushLock)(outboxDir, options);
  } catch {
    return { delivered: 0, remaining: 1 };
  }
  try {
    return await flushLocked(outboxDir, options);
  } finally {
    await releaseLock().catch(() => {});
  }
}

async function flushLocked(outboxDir, options) {
  let names;
  try {
    names = (await fs.readdir(outboxDir))
      .filter((name) => UUID_RE.test(name.replace(/\.json$/, "")) && name.endsWith(".json"))
      .sort();
  } catch {
    return { delivered: 0, remaining: 1 };
  }
  const deadline = Date.now() + Math.max(0, Math.min(options.maxDurationMs ?? 15000, 60000));
  let delivered = 0;
  const priority = new Set((options.priorityFiles || []).map((filePath) => path.resolve(filePath)));
  names.sort((a, b) => {
    const priorityA = priority.has(path.resolve(outboxDir, a)) ? 0 : 1;
    const priorityB = priority.has(path.resolve(outboxDir, b)) ? 0 : 1;
    return priorityA - priorityB || a.localeCompare(b);
  });
  const onlyFiles = options.onlyFiles
    ? new Set(options.onlyFiles.map((filePath) => path.basename(filePath)))
    : null;
  if (onlyFiles) names = names.filter((name) => onlyFiles.has(name));
  const selectedNames = names.slice(0, onlyFiles ? onlyFiles.size : MAX_FILES_PER_FLUSH);
  const deferred = onlyFiles ? 0 : names.length - selectedNames.length;
  const pending = new Set(selectedNames.map((name) => path.join(outboxDir, name)));
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 3, 8));
  for (let attempt = 0; attempt < maxAttempts && pending.size && Date.now() < deadline; attempt += 1) {
    const files = [...pending];
    const results = await Promise.all(files.map((filePath) => deliverFile(filePath, options)));
    results.forEach((ok, index) => {
      if (ok) {
        pending.delete(files[index]);
        delivered += 1;
      }
    });
    if (pending.size && attempt + 1 < maxAttempts && Date.now() < deadline) {
      const waitMs = Math.min(250 * (2 ** attempt), Math.max(0, deadline - Date.now()));
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  return { delivered, remaining: pending.size + deferred };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length !== 1 || argv[0] !== "--flush") {
    process.stderr.write("Usage: monitor-client.cjs --flush\n");
    return 2;
  }
  const result = await flushOutbox();
  if (result.remaining) {
    process.stderr.write("Backup monitor delivery is pending; reports remain in the private outbox.\n");
    return 1;
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write("Backup monitor outbox could not be processed.\n");
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_OUTBOX,
  acquireFlushLock,
  deliverFile,
  flushOutbox,
  getEndpoint,
  queueReport,
  signatureFor,
  validateReport,
};