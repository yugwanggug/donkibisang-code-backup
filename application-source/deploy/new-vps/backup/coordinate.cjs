"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const monitor = require("./monitor-client.cjs");
const { latestScheduledSlot, resolveMode } = require("./schedule.cjs");

const NODE = require("./layout.cjs").activeNode;
const STATE_DIR = "/var/lib/npay-backup";
const R2_SUCCESS = path.join(STATE_DIR, "last-success.json");
const MAX_STDOUT_BYTES = 64 * 1024;
const CHILD_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const KILL_GRACE_MS = 30000;
const GITHUB_REPOSITORY = "yugwanggug/donkibisang-code-backup";

function childEnvironment(kind, source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(BACKUP_MONITOR_URL|BACKUP_MONITOR_REPORT_SECRET)$/i.test(key)
        || /^(TELEGRAM|TG_)/i.test(key)) {
      delete env[key];
    }
  }
  const allowed = kind === "r2"
    ? new Set([
      "PATH", "HOME", "LANG", "LC_ALL", "TZ", "DATABASE_URL", "SESSION_SECRET",
      "BACKUP_ENCRYPTION_PASSPHRASE", "R2_BACKUP_ACCESS_KEY_ID",
      "R2_BACKUP_SECRET_ACCESS_KEY", "R2_BACKUP_ENDPOINT", "R2_BACKUP_BUCKET",
      "NPAY_BACKUP_TLS_DOMAIN",
    ])
    : new Set(["PATH", "HOME", "LANG", "LC_ALL", "TZ"]);
  for (const key of Object.keys(env)) {
    if (!allowed.has(key)) delete env[key];
  }
  return env;
}

async function successFileSnapshot(filePath = R2_SUCCESS) {
  try {
    const stat = await fs.lstat(filePath);
    return { mtimeMs: stat.mtimeMs };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function validateR2Metadata(metadata) {
  if (!metadata || metadata.format !== "npay-backup-success-v1"
      || !isIsoDate(metadata.completedAt)
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(metadata.keyVersion || "")
      || typeof metadata.objectKey !== "string"
      || !/^npay\/archives\/[A-Za-z0-9_.-]+\.npaybk$/.test(metadata.objectKey)
      || !Number.isSafeInteger(metadata.encryptedBytes) || metadata.encryptedBytes < 1
      || !/^[0-9a-f]{64}$/i.test(metadata.encryptedSha256 || "")
      || !Number.isSafeInteger(metadata.archiveEntries) || metadata.archiveEntries < 1
      || !Number.isSafeInteger(metadata.tableCount) || metadata.tableCount < 0) {
    return null;
  }
  return {
    format: metadata.format,
    completedAt: metadata.completedAt,
    keyVersion: metadata.keyVersion,
    objectKey: metadata.objectKey,
    encryptedBytes: metadata.encryptedBytes,
    encryptedSha256: metadata.encryptedSha256,
    archiveEntries: metadata.archiveEntries,
    tableCount: metadata.tableCount,
  };
}

function isIsoDate(value) {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

async function readFreshR2Proof(filePath, before, startedAtMs) {
  if (before?.invalid) return { proof: null, errorCode: "R2_INVALID_METADATA" };
  let stat;
  let data;
  try {
    stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()
        || (typeof process.getuid === "function" && stat.uid !== process.getuid())
        || (stat.mode & 0o077) !== 0
        || (before && stat.mtimeMs === before.mtimeMs)) {
      return { proof: null, errorCode: "R2_STALE_SUCCESS" };
    }
    data = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return { proof: null, errorCode: "R2_INVALID_METADATA" };
  }
  const proof = validateR2Metadata(data);
  const completedMs = proof && Date.parse(proof.completedAt);
  const nowMs = Date.now();
  if (!proof || completedMs < startedAtMs - 1000 || completedMs > nowMs + 1000) {
    return { proof: null, errorCode: "R2_STALE_SUCCESS" };
  }
  return { proof, errorCode: null };
}

function githubProof(stdout) {
  const lines = stdout.split(/\r?\n/).filter((line) => line.startsWith("NPAY_GITHUB_PROOF:"));
  if (!lines.length) return null;
  let proof;
  try {
    proof = JSON.parse(lines[lines.length - 1].slice("NPAY_GITHUB_PROOF:".length).trim());
  } catch {
    return null;
  }
  if (!proof || typeof proof !== "object" || Array.isArray(proof)
      || typeof proof.commitSha !== "string" || !/^[0-9a-f]{40,64}$/i.test(proof.commitSha)
      || proof.repository !== GITHUB_REPOSITORY || proof.branch !== "vps-backup"
      || typeof proof.changed !== "boolean"
      || Object.keys(proof).some((key) => !["commitSha", "repository", "branch", "changed"].includes(key))) {
    return null;
  }
  return {
    commitSha: proof.commitSha,
    repository: proof.repository,
    branch: proof.branch,
    changed: proof.changed,
  };
}

async function acquireCoordinatorLock(lockPath, options = {}) {
  const spawnImpl = options.spawn || spawn;
  const flock = options.flock || "/usr/bin/flock";
  const shell = options.shell || "/bin/sh";
  const cat = options.cat || "/bin/cat";
  const sourceEnv = options.env || process.env;
  const env = {
    PATH: sourceEnv.PATH || "/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: sourceEnv.HOME || "/root",
  };
  const child = spawnImpl(flock, [
    "-n",
    lockPath,
    shell,
    "-c",
    `printf 'NPAY_LOCKED\\n'; exec '${cat}'`,
  ], { detached: true, stdio: ["pipe", "pipe", "ignore"], env });
  return new Promise((resolve, reject) => {
    let received = "";
    let settled = false;
    const timer = setTimeout(() => finish(new Error("LOCK_BUSY")), options.lockTimeoutMs || 5000);
    const cleanup = () => {
      clearTimeout(timer);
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
      if (received.includes("NPAY_LOCKED\n")) {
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
    child.once("error", () => finish(new Error("LOCK_UNAVAILABLE")));
    child.once("exit", (code) => {
      if (!settled) finish(new Error(code === 1 ? "LOCK_BUSY" : "LOCK_UNAVAILABLE"));
    });
  });
}

function signalProcessGroup(child, signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") {
      try { child.kill(signal); } catch {}
    }
  }
}

function processGroupExists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function runJob({ job, script, env, cwd, signal, spawnImpl = spawn, timeoutMs = CHILD_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let child;
    let stdout = "";
    let stdoutBytes = 0;
    let outputTooLarge = false;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let spawnFailed = false;
    let killTimer;
    let terminationStarted = false;
    let forceKilled = false;
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let completedAt;
    const finish = (code, childSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      let errorCode = null;
      if (spawnFailed) errorCode = "SPAWN_ERROR";
      else if (timedOut) errorCode = "TIMEOUT";
      else if (aborted) errorCode = "ABORTED";
      else if (outputTooLarge) errorCode = "OUTPUT_TOO_LARGE";
      else if (code !== 0 || childSignal) errorCode = "CHILD_FAILED";
      resolve({ job, exitCode: code, signal: childSignal, stdout, errorCode, completedAt });
    };
    const terminate = (isAbort) => {
      if (settled) return;
      if (isAbort) aborted = true;
      if (!child?.pid) return;
      terminationStarted = true;
      signalProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        forceKilled = true;
        signalProcessGroup(child, "SIGKILL");
        if (exited) {
          setTimeout(() => finish(exitCode, exitSignal), 100).unref?.();
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };
    const onAbort = () => terminate(true);
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate(false);
    }, timeoutMs);
    timeout.unref?.();
    if (signal?.aborted) aborted = true;
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      child = spawnImpl(NODE, [script], {
        cwd,
        env: childEnvironment(job, env),
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      spawnFailed = true;
      finish(null, null);
      return;
    }
    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_STDOUT_BYTES) stdout += chunk.toString("utf8");
      else outputTooLarge = true;
    });
    child.once("error", () => {
      spawnFailed = true;
      completedAt = new Date().toISOString();
      finish(null, null);
    });
    child.once("exit", (code, childSignal) => {
      exited = true;
      exitCode = code;
      exitSignal = childSignal;
      completedAt = new Date().toISOString();
      if (terminationStarted) {
        if (forceKilled) setTimeout(() => finish(code, childSignal), 100).unref?.();
        else if (!processGroupExists(child.pid)) finish(code, childSignal);
        return;
      }
      finish(code, childSignal);
    });
    if (aborted) terminate(true);
  });
}

async function completeOutcome(outcome, context) {
  const {
    mode, slot, startedAt, startedAtMs, before, r2SuccessPath, outboxDir, options,
  } = context;
  let status = outcome.errorCode ? "failure" : "success";
  let proof = null;
  let errorCode = outcome.errorCode;
  let completedAt = outcome.completedAt || new Date().toISOString();
  try {
    if (!errorCode && outcome.job === "r2") {
      const result = await readFreshR2Proof(r2SuccessPath, before, startedAtMs);
      proof = result.proof;
      if (result.errorCode) {
        status = "failure";
        errorCode = result.errorCode;
      } else {
        // The monitor verifies the engine's exact completion timestamp against
        // the proof so the report cannot claim a different R2 success time.
        completedAt = proof.completedAt;
      }
    } else if (!errorCode && outcome.job === "github") {
      proof = githubProof(outcome.stdout);
      if (!proof) {
        status = "failure";
        errorCode = "INVALID_PROOF";
      }
    }
  } catch {
    status = "failure";
    proof = null;
    errorCode = "INTERNAL_ERROR";
  }
  const report = {
    version: 1,
    job: outcome.job,
    mode,
    slot,
    attemptId: options.attemptIds?.[outcome.job] || crypto.randomUUID(),
    status,
    startedAt,
    completedAt,
    proof,
  };
  if (status === "failure") report.errorCode = reportErrorCode(outcome.job, errorCode);

  let reportFile;
  try {
    reportFile = await monitor.queueReport(report, { outboxDir });
  } catch {
    return { report, persisted: false, delivery: { delivered: 0, remaining: 1 } };
  }
  try {
    const delivery = await monitor.flushOutbox({
      outboxDir,
      onlyFiles: [reportFile],
      env: options.env || process.env,
      fetch: options.fetch,
      maxAttempts: options.reportAttempts || 2,
      maxDurationMs: options.reportTimeoutMs || 10000,
      lockWaitMs: options.reportLockWaitMs || 20000,
    });
    return { report, persisted: true, delivery };
  } catch {
    return { report, persisted: true, delivery: { delivered: 0, remaining: 1 } };
  }
}

async function executePair(options = {}) {
  const mode = options.mode || resolveMode(options.argv, options.env || process.env);
  const now = options.now ? new Date(options.now) : new Date();
  const startedAt = options.startedAt || now.toISOString();
  const startedAtMs = Date.parse(startedAt);
  const slot = mode === "manual" ? startedAt : (options.slot || latestScheduledSlot(now));
  const stateDir = options.stateDir || STATE_DIR;
  const lockPath = options.lockPath || path.join(stateDir, "coordinator.lock");
  const r2SuccessPath = options.r2SuccessPath || path.join(stateDir, "last-success.json");
  const releaseLock = await (options.acquireLock || acquireCoordinatorLock)(lockPath, {
    ...(options.lockOptions || {}),
    env: options.env || process.env,
  });
  const controller = options.controller || new AbortController();
  const previousSignal = options.signal;
  const relayAbort = () => controller.abort();
  previousSignal?.addEventListener("abort", relayAbort, { once: true });
  try {
    const before = await successFileSnapshot(r2SuccessPath).catch(() => ({ invalid: true }));
    const common = {
      env: options.env || process.env,
      cwd: options.cwd || "/opt/npay-backup",
      signal: controller.signal,
      spawnImpl: options.spawn || spawn,
      timeoutMs: options.childTimeoutMs || CHILD_TIMEOUT_MS,
    };
    const outboxDir = options.outboxDir || monitor.DEFAULT_OUTBOX;
    const context = {
      mode, slot, startedAt, startedAtMs, before, r2SuccessPath, outboxDir, options,
    };
    const jobs = [
      { job: "r2", script: options.r2Script || "/opt/npay-backup/run.cjs" },
      { job: "github", script: options.githubScript || "/opt/npay-backup/github.cjs" },
    ];
    // Each async task starts its child synchronously, then finalizes and reports
    // that job as soon as it exits; no slow partner can delay a completed result.
    const jobResults = await Promise.all(jobs.map(async ({ job, script }) => {
      const outcome = await runJob({ ...common, job, script });
      return completeOutcome(outcome, context);
    }));
    const reports = jobResults.map((result) => result.report);
    const persisted = jobResults.every((result) => result.persisted);
    const delivery = {
      delivered: jobResults.reduce((total, result) => total + result.delivery.delivered, 0),
      remaining: jobResults.reduce((total, result) => total + result.delivery.remaining, 0),
    };
    const jobsFailed = reports.some((report) => report.status !== "success");
    return {
      exitCode: jobsFailed || !persisted || delivery.remaining > 0 ? 1 : 0,
      reports,
      delivery,
      persisted,
    };
  } finally {
    previousSignal?.removeEventListener("abort", relayAbort);
    await releaseLock();
  }
}

function reportErrorCode(job, errorCode) {
  if (errorCode === "INTERNAL_ERROR") return "INTERNAL_ERROR";
  if (errorCode === "ABORTED") return "CANCELLED";
  if (errorCode === "TIMEOUT") return "TIMEOUT";
  if (errorCode === "SPAWN_ERROR") return "SOURCE_UNAVAILABLE";
  if (errorCode === "R2_STALE_SUCCESS" || errorCode === "R2_INVALID_METADATA"
      || errorCode === "INVALID_PROOF" || errorCode === "OUTPUT_TOO_LARGE") {
    return "VERIFY_FAILED";
  }
  return job === "r2" ? "R2_FAILED" : "GITHUB_FAILED";
}

async function main(argv = process.argv.slice(2)) {
  let mode;
  try {
    mode = resolveMode(argv);
  } catch (error) {
    process.stderr.write(error.message === "INVALID_ARGUMENTS"
      ? "Usage: coordinate.cjs [--manual]\n"
      : "NPAY_BACKUP_MODE must be scheduled or manual.\n");
    return 2;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  try {
    const result = await executePair({ mode, controller });
    if (result.exitCode !== 0) {
      process.stderr.write("One or more paired backups failed or reports remain queued.\n");
    }
    return result.exitCode;
  } catch (error) {
    process.stderr.write(error.message === "LOCK_BUSY"
      ? "A paired backup is already running.\n"
      : "The paired backup coordinator could not complete safely.\n");
    return 1;
  } finally {
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
  }
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    process.stderr.write("The paired backup coordinator failed unexpectedly.\n");
    process.exitCode = 1;
  });
}

module.exports = {
  GITHUB_REPOSITORY,
  acquireCoordinatorLock,
  childEnvironment,
  executePair,
  githubProof,
  latestScheduledSlot,
  readFreshR2Proof,
  reportErrorCode,
  processGroupExists,
  resolveMode,
  runJob,
  validateR2Metadata,
};