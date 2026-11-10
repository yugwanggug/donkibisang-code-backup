"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { BackupCryptoError, decryptFile, encryptFile } = require("./crypto.cjs");
const { S3BackupError, createS3Client } = require("./s3.cjs");
const { verifyKeyPolicy } = require("./key-policy.cjs");
const layout = require("./layout.cjs");
const DEFAULT_ENDPOINT =
  "https://037e558eb29f5987801245db9888ec59.r2.cloudflarestorage.com";
const DEFAULT_BUCKET = "unlistedpro-vps-backups";
function activeTlsDomain(env = process.env, preserved = layout.preserved) {
  const domain = env.NPAY_BACKUP_TLS_DOMAIN
    || (preserved ? "unlistedpro-st.net" : "unlisted-pro.net");
  if (domain.length > 253 || !domain.includes(".")
      || !domain.split(".").every(label =>
        /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new Error("Invalid backup TLS domain");
  }
  return domain;
}
const ACTIVE_TLS_DOMAIN = activeTlsDomain();
const DEFAULT_PATHS = Object.freeze({
  appRoot: layout.appRoot,
  sourceRoot: layout.preserved ? layout.sourceRoot : undefined,
  backupToolsRoot: layout.preserved ? "/opt/npay-backup" : undefined,
  runtimeCurrent: layout.runtimeCurrent,
  activeNode: layout.activeNode,
  stateDir: "/var/lib/npay-backup",
  workParent: "/var/lib/npay-backup/work",
  snapshotScript: path.join(__dirname, "snapshot-db.cjs"),
  runuser: "/usr/sbin/runuser",
  flock: "/usr/bin/flock",
  rm: "/usr/bin/rm",
  tar: "/usr/bin/tar",
  configs: [
    {
      source: "/etc/npay/npay.env",
      target: "etc/npay/npay.env",
      required: true,
      secret: true,
    },
    {
      source: "/etc/npay-backup/monitor.env",
      target: "etc/npay-backup/monitor.env",
      secret: true,
    },
    {
      source: "/etc/npay-backup/telegram.json",
      target: "etc/npay-backup/telegram.json",
      secret: true,
    },
    {
      source: "/etc/systemd/system/npay-backup-telegram.service",
      target: "etc/systemd/system/npay-backup-telegram.service",
    },
    {
      source: "/etc/systemd/system/npay-backup-telegram.timer",
      target: "etc/systemd/system/npay-backup-telegram.timer",
    },
    {
      source: "/etc/npay/production-data-ready",
      target: "etc/npay/production-data-ready",
      required: true,
    },
    {
      source: "/etc/systemd/system/npay-app.service",
      target: "etc/systemd/system/npay-app.service",
      required: true,
    },
    { source: "/etc/nginx/nginx.conf", target: "etc/nginx/nginx.conf" },
    {
      source: "/etc/nginx/sites-available/npay-domain",
      target: "etc/nginx/sites-available/npay-domain",
      required: true,
      allowSymlink: "nginx",
      allowedRoot: "/etc/nginx",
    },
    {
      source: "/etc/nginx/sites-available/npay-default",
      target: "etc/nginx/sites-available/npay-default",
      required: true,
      allowSymlink: "nginx",
      allowedRoot: "/etc/nginx",
    },
    {
      source: "/etc/nginx/sites-enabled/npay-domain",
      target: "etc/nginx/sites-enabled/npay-domain",
      required: true,
      allowSymlink: "nginx-enabled",
      allowedRoot: "/etc/nginx",
      linkTargetSource: "/etc/nginx/sites-available/npay-domain",
      linkTargetTarget: "etc/nginx/sites-available/npay-domain",
    },
    {
      source: "/etc/nginx/sites-enabled/npay-default",
      target: "etc/nginx/sites-enabled/npay-default",
      required: true,
      allowSymlink: "nginx-enabled",
      allowedRoot: "/etc/nginx",
      linkTargetSource: "/etc/nginx/sites-available/npay-default",
      linkTargetTarget: "etc/nginx/sites-available/npay-default",
    },
    {
      source: "/etc/nginx/conf.d/npay-cloudflare-realip.conf",
      target: "etc/nginx/conf.d/npay-cloudflare-realip.conf",
      required: true,
      allowSymlink: "nginx",
      allowedRoot: "/etc/nginx",
    },
    {
      source: "/etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx",
      target: "etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx",
      required: true,
      allowedRoot: "/etc/letsencrypt",
    },
    {
      source: `/etc/letsencrypt/renewal/${ACTIVE_TLS_DOMAIN}.conf`,
      target: `etc/letsencrypt/renewal/${ACTIVE_TLS_DOMAIN}.conf`,
      required: true,
      allowedRoot: "/etc/letsencrypt",
      mode: 0o600,
    },
    ...["cert", "chain", "fullchain", "privkey"].map((name) => ({
      source: `/etc/letsencrypt/live/${ACTIVE_TLS_DOMAIN}/${name}.pem`,
      target: `etc/letsencrypt/live/${ACTIVE_TLS_DOMAIN}/${name}.pem`,
      required: true,
      allowSymlink: "letsencrypt-pem",
      allowedRoot: "/etc/letsencrypt",
      pemType: name === "privkey" ? "private-key" : "certificate",
      mode: 0o600,
    })),
    { source: "/etc/os-release", target: "etc/os-release", allowSymlink: "os-release" },
  ],
});

function safeMessage(message) {
  const error = new Error(message);
  error.safeToReport = true;
  return error;
}

function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const input = fs.createReadStream(filePath);
    const onAbort = () => input.destroy(signal.reason || safeMessage("backup operation was cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    input.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", () => {
      signal?.removeEventListener("abort", onAbort);
      resolve(hash.digest("hex"));
    });
    if (signal?.aborted) onAbort();
  });
}

if (layout.preserved) {
  const configs = DEFAULT_PATHS.configs;
  const replacements = new Map([
    ["etc/npay/production-data-ready", null],
    ["etc/systemd/system/npay-app.service", "etc/systemd/system/npay.service"],
    ["etc/nginx/sites-available/npay-domain", "etc/nginx/sites-available/npay"],
    ["etc/nginx/sites-available/npay-default", null],
    ["etc/nginx/sites-enabled/npay-domain", "etc/nginx/sites-enabled/npay"],
    ["etc/nginx/sites-enabled/npay-default", null],
    ["etc/letsencrypt/renewal-hooks/deploy/npay-reload-nginx",
      "etc/letsencrypt/renewal-hooks/deploy/npay-nginx-reload"],
  ]);
  for (let index = configs.length - 1; index >= 0; index--) {
    const config = configs[index];
    if (!replacements.has(config.target)) continue;
    const target = replacements.get(config.target);
    if (target === null) { configs.splice(index, 1); continue; }
    config.source = `/${target}`;
    config.target = target;
    if (config.linkTargetSource) {
      config.linkTargetSource = "/etc/nginx/sites-available/npay";
      config.linkTargetTarget = "etc/nginx/sites-available/npay";
    }
  }
  configs.push(
    { source: "/etc/npay/backup-layout.json", target: "etc/npay/backup-layout.json", required: true },
    { source: "/etc/nginx/conf.d/npay-websocket.conf", target: "etc/nginx/conf.d/npay-websocket.conf", required: true },
    { source: "/etc/timezone", target: "etc/timezone", required: true },
  );
}

const trackedChildren = new Set();

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || safeMessage("backup operation was cancelled");
}

function signalProcessGroup(child, signalName) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signalName);
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        child.kill(signalName);
      } catch {
        // Process may have exited while the signal was delivered.
      }
    }
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function terminateAndReap(child, closePromise, graceMs = 2_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    signalProcessGroup(child, "SIGKILL");
    await closePromise;
    return;
  }
  signalProcessGroup(child, "SIGTERM");
  await Promise.race([closePromise, delay(graceMs)]);
  if (child.exitCode === null && child.signalCode === null) {
    signalProcessGroup(child, "SIGKILL");
  } else {
    // The direct parent may close while a descendant still owns inherited pipes.
    signalProcessGroup(child, "SIGKILL");
  }
  await closePromise;
}

function validateBackupEnvironment(env) {
  const required = [
    "BACKUP_ENCRYPTION_PASSPHRASE",
    "R2_BACKUP_ACCESS_KEY_ID",
    "R2_BACKUP_SECRET_ACCESS_KEY",
    "DATABASE_URL",
  ];
  for (const name of required) {
    if (typeof env[name] !== "string" || env[name].length === 0) {
      throw safeMessage(`required backup setting is missing: ${name}`);
    }
  }
  if (env.BACKUP_ENCRYPTION_PASSPHRASE.length < 16) {
    throw safeMessage("backup encryption passphrase must contain at least 16 characters");
  }

  const endpoint = env.R2_BACKUP_ENDPOINT || DEFAULT_ENDPOINT;
  const bucket = env.R2_BACKUP_BUCKET || DEFAULT_BUCKET;
  let parsedEndpoint;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw safeMessage("R2 endpoint is invalid");
  }
  if (
    parsedEndpoint.protocol !== "https:" ||
    parsedEndpoint.username ||
    parsedEndpoint.password ||
    parsedEndpoint.search ||
    parsedEndpoint.hash ||
    parsedEndpoint.pathname !== "/"
  ) {
    throw safeMessage("R2 endpoint must use HTTPS without embedded credentials");
  }
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw safeMessage("R2 bucket name is invalid");
  }
  return {
    passphrase: env.BACKUP_ENCRYPTION_PASSPHRASE,
    s3: {
      endpoint,
      bucket,
      accessKeyId: env.R2_BACKUP_ACCESS_KEY_ID,
      secretAccessKey: env.R2_BACKUP_SECRET_ACCESS_KEY,
    },
  };
}

async function secureDirectory(directory, ownerUid = 0) {
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== ownerUid ||
    (stat.mode & 0o077) !== 0
  ) {
    throw safeMessage("backup state path must be a root-owned directory");
  }
  await fsp.chmod(directory, 0o700);
}

async function acquireLock(
  stateDir,
  flockBinary = DEFAULT_PATHS.flock,
  ownerUid = 0,
  signal,
) {
  throwIfAborted(signal);
  const lockPath = path.join(stateDir, "backup.lock");
  try {
    const stat = await fsp.lstat(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== ownerUid) {
      throw safeMessage("backup lock path must be a root-owned regular file");
    }
    await fsp.chmod(lockPath, 0o600);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      flockBinary,
      ["--exclusive", "--nonblock", "--conflict-exit-code", "75", lockPath, "/bin/sh", "-c", "printf L >&3; exec /bin/cat >/dev/null"],
      {
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "ignore", "ignore", "pipe"],
        detached: true,
      },
    );
    trackedChildren.add(child);
    const closePromise = new Promise((done) => child.once("close", done));
    let ready = false;
    let settled = false;
    let cancelReason;
    let forceTimeout;
    const cleanupListeners = () => {
      clearTimeout(timeout);
      clearTimeout(forceTimeout);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cancelReason = signal.reason || safeMessage("backup operation was cancelled");
      signalProcessGroup(child, "SIGTERM");
      forceTimeout = setTimeout(() => signalProcessGroup(child, "SIGKILL"), 2000);
      forceTimeout.unref?.();
    };
    const timeout = setTimeout(async () => {
      if (settled) return;
      cancelReason = safeMessage("backup lock could not be acquired");
      await terminateAndReap(child, closePromise);
      trackedChildren.delete(child);
      cleanupListeners();
      settled = true;
      reject(cancelReason);
    }, 10000);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdio[3].on("data", (chunk) => {
      if (ready || !chunk.includes(0x4c)) return;
      ready = true;
      settled = true;
      cleanupListeners();
      fsp.chmod(lockPath, 0o600).then(
        () => {
          resolve(async () => {
            if (child.exitCode === null && child.signalCode === null) child.stdin.end();
            const ended = await Promise.race([closePromise.then(() => true), delay(10_000).then(() => false)]);
            if (!ended) await terminateAndReap(child, closePromise);
            trackedChildren.delete(child);
          });
        },
        () => {
          child.stdin.end();
          reject(safeMessage("backup lock permissions could not be secured"));
        },
      );
    });
    child.once("error", () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      trackedChildren.delete(child);
      reject(safeMessage("flock is unavailable"));
    });
    child.once("close", (code) => {
      trackedChildren.delete(child);
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(
        cancelReason ||
          (code === 75
          ? safeMessage("another backup run is already in progress")
          : safeMessage("backup lock could not be acquired")),
      );
    });
  });
}

function runChild(command, args, options = {}) {
  const { signal, timeoutMs, killGraceMs = 2000, ...spawnOptions } = options;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...spawnOptions, detached: true });
    trackedChildren.add(child);
    const stdout = [];
    let stdoutBytes = 0;
    let stderrDiagnostic = "";
    let spawnError;
    let cancelReason;
    let settled = false;
    let timeout;
    let forceTimeout;
    let outputExceeded = false;
    const onAbort = () => stop(signal.reason || safeMessage("backup operation was cancelled"));
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(forceTimeout);
      signal?.removeEventListener("abort", onAbort);
      trackedChildren.delete(child);
    };
    const stop = (reason) => {
      if (cancelReason) return;
      cancelReason = reason;
      signalProcessGroup(child, "SIGTERM");
      forceTimeout = setTimeout(() => signalProcessGroup(child, "SIGKILL"), killGraceMs);
      forceTimeout.unref?.();
    };
    const finalizeOnClose = (code, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (cancelReason || outputExceeded) {
        signalProcessGroup(child, "SIGKILL");
        reject(
          outputExceeded
            ? safeMessage("backup subprocess output exceeded its limit")
            : cancelReason,
        );
      } else if (spawnError) {
        reject(safeMessage("backup subprocess could not start"));
      } else if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8"));
      } else {
        const reason = /Permission denied|Read-only file system/.test(stderrDiagnostic)
          ? "filesystem-permission"
          : /unrecognized option|invalid option/.test(stderrDiagnostic)
            ? "unsupported-option"
            : /file changed as we read it/.test(stderrDiagnostic)
              ? "file-changed"
              : /No such file or directory/.test(stderrDiagnostic)
                ? "missing-file"
                : stderrDiagnostic.match(/Database snapshot failed at (settings|client-module|connect|transaction|export|fingerprints|dump);/)?.[1] || "subprocess-error";
        reject(safeMessage(`backup subprocess ${path.basename(command)} failed (exit=${code}, reason=${reason}${closeSignal ? `, signal=${closeSignal}` : ""})`));
      }
    };
    child.stdout?.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes <= 16 * 1024 * 1024) stdout.push(chunk);
      else {
        outputExceeded = true;
        stop(safeMessage("backup subprocess output exceeded its limit"));
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrDiagnostic.length < 8192) stderrDiagnostic += chunk.toString("utf8").slice(0, 8192 - stderrDiagnostic.length);
    });
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", finalizeOnClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    if (Number.isInteger(timeoutMs) && timeoutMs > 0) {
      timeout = setTimeout(() => stop(safeMessage("backup subprocess timed out")), timeoutMs);
      timeout.unref?.();
    }
  });
}

async function snapshotDatabase({ paths, databaseUrl, dumpPath, signal }) {
  throwIfAborted(signal);
  const dumpHandle = await fsp.open(dumpPath, "wx", 0o600);
  try {
    const descriptor = dumpHandle.fd;
    const output = await runChild(
      paths.runuser,
      ["-u", "npay", "--", paths.activeNode, paths.snapshotScript],
      {
        cwd: paths.appRoot,
        env: { DATABASE_URL: databaseUrl, PATH: "/usr/bin:/bin" },
        stdio: ["ignore", "pipe", "pipe", descriptor],
        signal,
      },
    );
    let proof;
    try {
      proof = JSON.parse(output);
    } catch {
      throw safeMessage("database snapshot returned invalid proof metadata");
    }
    if (
      proof.format !== "npay-db-proof-v1" ||
      !Array.isArray(proof.tables) ||
      proof.snapshotIsolation !== "REPEATABLE READ READ ONLY" ||
      proof.timezone !== "UTC"
    ) {
      throw safeMessage("database snapshot proof is incomplete");
    }
    await dumpHandle.sync();
    const stat = await dumpHandle.stat();
    if (stat.size === 0) throw safeMessage("database snapshot dump is empty");
    return proof;
  } finally {
    await dumpHandle.close();
  }
}

async function remoteObjectExists(client, key) {
  try {
    await client.headObject(key);
    return true;
  } catch (error) {
    if (error?.status === 404) return false;
    throw error;
  }
}

const EXCLUDED_DIRECTORY_NAMES = new Set([
  ".git",
  "backups",
  "coverage",
  "dist",
  "log",
  "logs",
  "node_modules",
  "tmp",
  "temp",
  "uploads",
]);

function excludedSourceEntry(name) {
  const lower = name.toLowerCase();
  return (
    EXCLUDED_DIRECTORY_NAMES.has(lower) ||
    lower === "backup.env" ||
    lower.startsWith(".env") ||
    lower.endsWith(".env") ||
    lower.includes(".env.") ||
    /\.(?:log|sql|dump|backup|bak|npaybk|tgz|zip|tar)(?:\.[a-z0-9]+)?$/i.test(name)
  );
}

function pathIsWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function targetWasIntentionallyExcluded(sourceRoot, target, excludeSourceData) {
  if (!excludeSourceData || !pathIsWithin(sourceRoot, target)) return false;
  const relative = path.relative(sourceRoot, target);
  return relative.split(path.sep).some((part) => part && excludedSourceEntry(part));
}

async function copyRegularFile(source, destination, mode, signal) {
  throwIfAborted(signal);
  await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const output = await fsp.open(destination, "wx", 0o600);
  let writer;
  try {
    writer = fs.createWriteStream(destination, { fd: output.fd, autoClose: false });
    await pipeline(fs.createReadStream(source), writer, ...(signal ? [{ signal }] : []));
    await output.chmod(mode & 0o7777);
    await output.sync();
  } catch (error) {
    if (writer && !writer.destroyed) writer.destroy();
    await output.close().catch(() => {});
    throw error;
  }
  await output.close();
}

async function copyTree(
  source,
  destination,
  {
    excludeSourceData = false,
    sourceRoot = source,
    destinationRoot = destination,
    signal,
  } = {},
) {
  throwIfAborted(signal);
  const stat = await fsp.lstat(source);
  if (stat.isSymbolicLink()) throw safeMessage("a required backup tree is a symbolic link");
  if (stat.isDirectory()) {
    await fsp.mkdir(destination, { recursive: true, mode: stat.mode & 0o777 });
    await fsp.chmod(destination, stat.mode & 0o7777);
    const entries = await fsp.readdir(source, { withFileTypes: true });
    for (const entry of entries) {
      throwIfAborted(signal);
      if (excludeSourceData && excludedSourceEntry(entry.name)) continue;
      const childSource = path.join(source, entry.name);
      const childDestination = path.join(destination, entry.name);
      const childStat = await fsp.lstat(childSource);
      if (childStat.isSymbolicLink()) {
        const target = await fsp.readlink(childSource);
        if (/[\u0000-\u001f\u007f]/.test(target) || target.includes("\\") || target.includes(" -> ")) {
          throw safeMessage("a backup symlink has an unsupported target");
        }
        let realTarget;
        try {
          realTarget = await fsp.realpath(childSource);
        } catch {
          const prospective = path.resolve(path.dirname(childSource), target);
          if (targetWasIntentionallyExcluded(sourceRoot, prospective, excludeSourceData)) continue;
          throw safeMessage("a required backup tree contains a dangling symlink");
        }
        const relative = path.relative(sourceRoot, realTarget);
        if (!pathIsWithin(sourceRoot, realTarget)) {
          throw safeMessage("a required backup tree contains a symlink outside the staged tree");
        }
        if (targetWasIntentionallyExcluded(sourceRoot, realTarget, excludeSourceData)) continue;
        await fsp.mkdir(path.dirname(childDestination), { recursive: true, mode: 0o700 });
        const stagedTarget = path.resolve(destinationRoot, relative);
        const stagedLink = path.relative(path.dirname(childDestination), stagedTarget) || ".";
        await fsp.symlink(stagedLink, childDestination);
      } else {
        await copyTree(childSource, childDestination, {
          excludeSourceData,
          sourceRoot,
          destinationRoot,
          signal,
        });
      }
    }
    return;
  }
  if (!stat.isFile()) throw safeMessage("a required backup tree contains an unsupported file type");
  await copyRegularFile(source, destination, stat.mode, signal);
}

async function copyRecoveryConfigs(stageRoot, configs, { signal } = {}) {
  for (const config of configs) {
    throwIfAborted(signal);
    let stat;
    try {
      stat = await fsp.lstat(config.source);
    } catch (error) {
      if (error.code === "ENOENT" && !config.required) continue;
      if (error.code === "ENOENT") {
        throw safeMessage(`required recovery config is missing: ${config.target}`);
      }
      throw error;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw safeMessage(`required recovery config is not a regular file: ${config.target}`);
    }
    let actualSource = config.source;
    if (stat.isSymbolicLink()) {
      if (!config.allowSymlink) throw safeMessage("a protected recovery config must not be a symlink");
      actualSource = await fsp.realpath(config.source);
      if (config.allowSymlink === "os-release") {
        if (path.basename(actualSource) !== "os-release") {
          throw safeMessage("OS release symlink target is not an os-release file");
        }
      } else {
        const allowedRoot = await fsp.realpath(config.allowedRoot);
        if (!pathIsWithin(allowedRoot, actualSource)) {
          throw safeMessage("recovery config symlink points outside its approved tree");
        }
      }
      if (config.allowSymlink === "nginx-enabled") {
        if (!config.linkTargetSource || !config.linkTargetTarget) {
          throw safeMessage("enabled nginx site has no approved staged target");
        }
        const expected = await fsp.realpath(config.linkTargetSource);
        if (actualSource !== expected) {
          throw safeMessage("enabled nginx site does not target its approved site config");
        }
      }
      stat = await fsp.stat(actualSource);
    } else if (config.allowSymlink === "letsencrypt-pem") {
      throw safeMessage("live TLS material must remain an approved symlink");
    }
    if (!stat.isFile()) throw safeMessage(`required recovery config is not a regular file: ${config.target}`);

    const contents =
      config.secret || config.pemType || config.target === "etc/npay/npay.env"
        ? await fsp.readFile(actualSource)
        : null;
    try {
      if (config.target === "etc/npay/npay.env") {
        if (
          /^(?:\s*export\s+)?\s*(?:BACKUP_ENCRYPTION_PASSPHRASE|R2_BACKUP_[A-Z0-9_]*)\s*=/m.test(contents.toString("utf8"))
        ) {
          throw safeMessage("R2 backup credentials must not be stored in npay.env");
        }
        const sessionSecret = contents
          .toString("utf8")
          .match(/^[ \t]*(?:export[ \t]+)?SESSION_SECRET[ \t]*=[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#]+))[ \t]*(?:#.*)?$/m);
        if (!sessionSecret || !(sessionSecret[1] || sessionSecret[2] || sessionSecret[3])) {
          throw safeMessage("required application config is missing SESSION_SECRET");
        }
      }
      if (config.pemType) {
        const text = contents.toString("ascii");
        const validPem =
          config.pemType === "private-key"
            ? /^-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(text)
            : /^-----BEGIN CERTIFICATE-----/.test(text);
        if (!validPem) throw safeMessage("required live TLS material is not a PEM file");
      }
      const destination = path.join(stageRoot, "recovery-config", config.target);
      await fsp.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      if (config.allowSymlink === "nginx-enabled") {
        const linkTarget = path.join(stageRoot, "recovery-config", config.linkTargetTarget);
        const stagedRelativeTarget = path.relative(path.dirname(destination), linkTarget) || ".";
        await fsp.symlink(stagedRelativeTarget, destination);
      } else {
        await copyRegularFile(
          actualSource,
          destination,
          config.mode ?? (config.pemType ? 0o600 : stat.mode & 0o7777),
          signal,
        );
      }
    } finally {
      if (contents && (config.pemType === "private-key" || config.target === "etc/npay/npay.env")) {
        contents.fill(0);
      }
    }
  }
}

async function inventoryCriticalFiles(root, relativeRoots, signal) {
  const files = [];
  async function walk(absolutePath, relativePath) {
    throwIfAborted(signal);
    const stat = await fsp.lstat(absolutePath);
    const mode = (stat.mode & 0o7777).toString(8).padStart(4, "0");
    if (stat.isSymbolicLink()) {
      const target = await fsp.readlink(absolutePath);
      files.push({
        path: relativePath.split(path.sep).join("/"),
        type: "symlink",
        mode,
        target,
        sha256: crypto.createHash("sha256").update(target).digest("hex"),
      });
    } else if (stat.isFile()) {
      files.push({
        path: relativePath.split(path.sep).join("/"),
        type: "file",
        mode,
        size: stat.size,
        sha256: await sha256File(absolutePath, signal),
      });
    } else if (stat.isDirectory()) {
      const names = (await fsp.readdir(absolutePath)).sort();
      for (const name of names) {
        throwIfAborted(signal);
        await walk(path.join(absolutePath, name), path.join(relativePath, name));
      }
    }
  }
  for (const relativeRoot of relativeRoots) {
    throwIfAborted(signal);
    const absolute = path.join(root, relativeRoot);
    await walk(absolute, relativeRoot);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

async function getNodeVersion(nodePath, signal) {
  const output = await runChild(nodePath, ["--version"], { env: {}, signal });
  const version = output.trim();
  if (!/^v\d+\.\d+\.\d+/.test(version)) throw safeMessage("active Node runtime version is unavailable");
  return version;
}

async function createBundle({
  workDir,
  paths,
  snapshotProof,
  nodeVersion,
  now,
  keyVersion,
  signal,
  getNodeVersion: resolveNodeVersion,
}) {
  throwIfAborted(signal);
  const bundleRoot = path.join(workDir, "npay-backup");
  await fsp.mkdir(bundleRoot, { mode: 0o700 });
  const databaseDir = path.join(bundleRoot, "database");
  const applicationDir = path.join(bundleRoot, "application");
  const runtimeDir = path.join(bundleRoot, "runtime");
  const dumpPath = path.join(databaseDir, "database.dump");

  await fsp.mkdir(databaseDir, { mode: 0o700 });
  await fsp.mkdir(applicationDir, { mode: 0o700 });
  await fsp.mkdir(runtimeDir, { mode: 0o700 });
  // Resolve release aliases once so internal dependency symlinks are checked
  // against the real tree, not a different spelling through /current.
  const appRealPath = await fsp.realpath(paths.appRoot);
  const sourceRealPath = await fsp.realpath(paths.sourceRoot || appRealPath);
  await copyTree(sourceRealPath, path.join(applicationDir, "source"), {
    excludeSourceData: true,
    signal,
  });
  await copyTree(path.join(appRealPath, "dist"), path.join(applicationDir, "dist"), { signal });
  await copyTree(path.join(appRealPath, "node_modules"), path.join(applicationDir, "node_modules"), { signal });
  await copyTree(path.join(appRealPath, "uploads"), path.join(applicationDir, "uploads"), { signal });
  if (paths.backupToolsRoot) {
    await copyTree(await fsp.realpath(paths.backupToolsRoot), path.join(bundleRoot, "backup-tools"), { signal });
  }
  const runtimeRealPath = await fsp.realpath(paths.runtimeCurrent);
  const runtimeStat = await fsp.stat(runtimeRealPath);
  if (!runtimeStat.isDirectory()) throw safeMessage("active Node runtime is not a directory");
  await copyTree(runtimeRealPath, path.join(runtimeDir, "current"), {
    sourceRoot: runtimeRealPath,
    signal,
  });
  await copyRecoveryConfigs(bundleRoot, paths.configs, { signal });

  const proof = await snapshotProof(dumpPath);
  throwIfAborted(signal);
  if (proof.snapshotIsolation !== "REPEATABLE READ READ ONLY" || proof.timezone !== "UTC") {
    throw safeMessage("database snapshot did not meet read-only UTC requirements");
  }
  const activeNodeVersion = nodeVersion || (await resolveNodeVersion(paths.activeNode, signal));
  throwIfAborted(signal);
  const criticalFiles = await inventoryCriticalFiles(bundleRoot, [
    "database",
    "application/source",
    "application/dist",
    "application/node_modules",
    "application/uploads",
    "runtime/current",
    "recovery-config",
    ...(paths.backupToolsRoot ? ["backup-tools"] : []),
  ], signal);
  throwIfAborted(signal);
  const manifest = {
    format: "npay-backup-bundle-v1",
    createdAt: now.toISOString(),
    keyVersion,
    applicationRoot: paths.appRoot,
    runtimeCurrentRealPath: runtimeRealPath,
    versions: {
      node: activeNodeVersion,
      snapshotNode: proof.nodeVersion,
      pg: proof.pgVersion,
      postgres: proof.postgresVersion,
    },
    database: {
      format: "pg_dump custom",
      readOnlyExportedSnapshot: true,
      snapshotIsolation: proof.snapshotIsolation,
      timezone: proof.timezone,
      capturedAt: proof.capturedAt,
      tables: proof.tables,
      tableCount: proof.tables.length,
      proofFormat: proof.format,
    },
    criticalFiles,
  };
  const manifestPath = path.join(bundleRoot, "manifest.json");
  const manifestHandle = await fsp.open(manifestPath, "wx", 0o600);
  try {
    await manifestHandle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
    await manifestHandle.sync();
  } finally {
    await manifestHandle.close();
  }
  return { bundleRoot, manifest };
}

async function tarBundle(tarBinary, bundleRoot, outputPath, signal) {
  await runChild(tarBinary, ["-czf", outputPath, "-C", path.dirname(bundleRoot), path.basename(bundleRoot)], {
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore"],
    signal,
  });
}

function validateArchivedSymlinkTargets(details) {
  for (const line of details.split(/\r?\n/).filter(Boolean)) {
    if (line[0] !== "l") continue;
    const match = line.match(
      /^l\S+\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\s+(.*) -> (.*)$/,
    );
    if (!match) throw safeMessage("backup archive contains an unreadable symlink entry");
    const entry = match[1];
    const target = match[2];
    if (
      !entry.startsWith("npay-backup/") ||
      !target ||
      target.startsWith("/") ||
      target.includes("\\") ||
      target.includes(" -> ") ||
      /[\u0000-\u001f\u007f]/.test(target)
    ) {
      throw safeMessage("backup archive contains an unsafe symlink target");
    }
    const stack = entry.split("/").slice(0, -1);
    for (const component of target.split("/")) {
      if (!component || component === ".") continue;
      if (component === "..") {
        if (stack.length <= 1) {
          throw safeMessage("backup archive contains a symlink escaping its root");
        }
        stack.pop();
      } else {
        stack.push(component);
      }
    }
  }
}

async function validateTar(tarBinary, archivePath, signal) {
  const listing = await runChild(tarBinary, ["--quoting-style=escape", "-tzf", archivePath], {
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "pipe", "ignore"],
    signal,
  });
  const entries = listing.split(/\r?\n/).filter(Boolean);
  if (!entries.includes("npay-backup/manifest.json")) {
    throw safeMessage("verified backup archive has no manifest");
  }
  for (const entry of entries) {
    if (entry.startsWith("/") || entry.split("/").includes("..")) {
      throw safeMessage("backup archive contains an unsafe path");
    }
  }
  const detailedListing = await runChild(
    tarBinary,
    ["--full-time", "--quoting-style=escape", "-tvzf", archivePath],
    {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
      signal,
    },
  );
  validateArchivedSymlinkTargets(detailedListing);
  return entries.length;
}

function timestampKey(date, uuid) {
  const compact = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `npay/archives/${compact}_${uuid}.npaybk`;
}

async function atomicReplaceBytes(destination, bytes) {
  const temporary = `${destination}.tmp-${crypto.randomUUID()}`;
  let handle;
  try {
    handle = await fsp.open(temporary, "wx", 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(temporary, destination);
    await fsp.chmod(destination, 0o600);
    const directory = await fsp.open(path.dirname(destination), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function atomicWriteJson(destination, value, signal) {
  throwIfAborted(signal);
  let previous = null;
  try {
    const stat = await fsp.lstat(destination);
    const ownerUid = process.getuid?.() ?? 0;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== ownerUid || (stat.mode & 0o777) !== 0o600) {
      throw safeMessage("last-success path must be a private regular file");
    }
    previous = await fsp.readFile(destination);
  } catch (error) {
    if (error?.safeToReport) throw error;
    if (error.code !== "ENOENT") throw error;
  }

  const rollback = async () => {
    if (previous) {
      await atomicReplaceBytes(destination, previous);
    } else {
      await fsp.rm(destination, { force: true });
      const directory = await fsp.open(path.dirname(destination), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  };

  try {
    throwIfAborted(signal);
    await atomicReplaceBytes(destination, Buffer.from(`${JSON.stringify(value, null, 2)}\n`));
  } catch (error) {
    await rollback().catch(() => {});
    throw error;
  }
  return rollback;
}

function isOwnedWorkDirName(name) {
  return /^run-[A-Za-z0-9_-]{6,}$/.test(name);
}

async function removeWorkDirectory(workDir, paths, ownerUid, timeoutMs = 30_000) {
  const parent = path.resolve(paths.workParent);
  const absolute = path.resolve(workDir);
  if (path.dirname(absolute) !== parent || !isOwnedWorkDirName(path.basename(absolute))) {
    throw safeMessage("refusing to clean an unowned backup work path");
  }
  let stat;
  try {
    stat = await fsp.lstat(absolute);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== ownerUid) {
    throw safeMessage("refusing to clean an unsafe backup work path");
  }
  await runChild(paths.rm || DEFAULT_PATHS.rm, ["-rf", "--", absolute], {
    env: { PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore"],
    timeoutMs,
    killGraceMs: 2_000,
  });
}

async function cleanStaleWorkDirectories(paths, ownerUid, signal) {
  throwIfAborted(signal);
  const deadline = Date.now() + 30_000;
  const names = (await fsp.readdir(paths.workParent)).filter(isOwnedWorkDirName).sort();
  for (const name of names) {
    throwIfAborted(signal);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw safeMessage("stale backup work cleanup exceeded its time limit");
    await removeWorkDirectory(path.join(paths.workParent, name), paths, ownerUid, remainingMs);
  }
}

async function runBackup({
  env = process.env,
  paths = DEFAULT_PATHS,
  dependencies = {},
  requireRoot = true,
  now = new Date(),
  uuid = crypto.randomUUID(),
  signal,
}) {
  throwIfAborted(signal);
  if (requireRoot && process.getuid?.() !== 0) throw safeMessage("backup service must run as root");
  const settings = validateBackupEnvironment(env);
  const ownerUid = requireRoot ? 0 : process.getuid?.() ?? 0;
  await secureDirectory(paths.stateDir, ownerUid);
  await secureDirectory(paths.workParent, ownerUid);
  const releaseLock = await (
    dependencies.acquireLock || ((activeSignal) => acquireLock(paths.stateDir, paths.flock, ownerUid, activeSignal))
  )(signal);
  let workDir;
  try {
    throwIfAborted(signal);
    const keyPolicy = await verifyKeyPolicy(
      paths.keyPolicy || path.join(paths.stateDir, "key-policy.json"),
      settings.passphrase,
      { ownerUid },
    );
    throwIfAborted(signal);
    await cleanStaleWorkDirectories(paths, ownerUid, signal);
    workDir = await fsp.mkdtemp(path.join(paths.workParent, "run-"));
    await fsp.chmod(workDir, 0o700);
    const workStat = await fsp.lstat(workDir);
    if (workStat.uid !== ownerUid || (workStat.mode & 0o077) !== 0) {
      throw safeMessage("backup work directory is not private");
    }

    const deps = {
      snapshotDatabase: dependencies.snapshotDatabase || snapshotDatabase,
      createS3Client: dependencies.createS3Client || createS3Client,
      encryptFile: dependencies.encryptFile || encryptFile,
      decryptFile: dependencies.decryptFile || decryptFile,
      getNodeVersion: dependencies.getNodeVersion || getNodeVersion,
      tarBundle: dependencies.tarBundle || tarBundle,
      validateTar: dependencies.validateTar || validateTar,
    };
    const bundle = await createBundle({
      workDir,
      paths,
      keyVersion: keyPolicy.keyVersion,
      snapshotProof: async (dumpPath) => {
        throwIfAborted(signal);
        const result = await deps.snapshotDatabase({
          paths,
          databaseUrl: env.DATABASE_URL,
          dumpPath,
          signal,
        });
        throwIfAborted(signal);
        if (!result || !Array.isArray(result.tables)) {
          throw safeMessage("database snapshot did not return proof metadata");
        }
        return result;
      },
      nodeVersion: dependencies.nodeVersion,
      now,
      signal,
      getNodeVersion: deps.getNodeVersion,
    });

    throwIfAborted(signal);
    const plaintextTar = path.join(workDir, "bundle.tar.gz");
    const encryptedPath = path.join(workDir, "bundle.npaybk");
    const downloadedPath = path.join(workDir, "remote-verify.npaybk");
    const verifiedTar = path.join(workDir, "remote-verify.tar.gz");
    await deps.tarBundle(paths.tar, bundle.bundleRoot, plaintextTar, signal);
    await deps.encryptFile({
      inputPath: plaintextTar,
      outputPath: encryptedPath,
      passphrase: settings.passphrase,
      signal,
    });
    await fsp.rm(plaintextTar, { force: true });
    const encryptedSize = (await fsp.stat(encryptedPath)).size;
    const encryptedSha256 = await sha256File(encryptedPath, signal);

    throwIfAborted(signal);
    const client = deps.createS3Client({
      ...settings.s3,
      timeoutMs: 300_000,
      signal,
    });
    const key = timestampKey(now, uuid);
    if (await remoteObjectExists(client, key)) throw safeMessage("unique backup object key already exists");
    throwIfAborted(signal);
    try {
      await client.uploadFile(key, encryptedPath);
      throwIfAborted(signal);
      await client.downloadFile(key, downloadedPath);
    } catch (error) {
      if (error instanceof S3BackupError) throw safeMessage(error.message);
      throw error;
    }
    const downloadedStat = await fsp.stat(downloadedPath);
    const downloadedSha256 = await sha256File(downloadedPath, signal);
    if (downloadedStat.size !== encryptedSize || downloadedSha256 !== encryptedSha256) {
      throw safeMessage("uploaded backup verification failed");
    }
    await deps.decryptFile({
      inputPath: downloadedPath,
      outputPath: verifiedTar,
      passphrase: settings.passphrase,
      signal,
    });
    const archiveEntries = await deps.validateTar(paths.tar, verifiedTar, signal);
    throwIfAborted(signal);

    const success = {
      format: "npay-backup-success-v1",
      completedAt: new Date().toISOString(),
      keyVersion: keyPolicy.keyVersion,
      objectKey: key,
      encryptedBytes: encryptedSize,
      encryptedSha256,
      archiveEntries,
      tableCount: bundle.manifest.database.tableCount,
    };
    await removeWorkDirectory(workDir, paths, ownerUid);
    workDir = undefined;
    throwIfAborted(signal);
    const rollbackSuccess = await atomicWriteJson(
      path.join(paths.stateDir, "last-success.json"),
      success,
      signal,
    );
    if (signal?.aborted) {
      await rollbackSuccess();
      throwIfAborted(signal);
    }
    return success;
  } finally {
    let cleanupError;
    try {
      if (workDir) await removeWorkDirectory(workDir, paths, ownerUid);
    } catch (error) {
      cleanupError = error;
    }
    try {
      await releaseLock();
    } catch (error) {
      if (!cleanupError) cleanupError = error;
    }
    if (cleanupError) throw cleanupError;
  }
}

if (require.main === module) {
  const controller = new AbortController();
  const abortOnSignal = () => {
    if (!controller.signal.aborted) {
      controller.abort(safeMessage("backup operation was cancelled"));
    }
  };
  process.on("SIGTERM", abortOnSignal);
  process.on("SIGINT", abortOnSignal);
  runBackup({ signal: controller.signal }).then(
    (result) => {
      process.stdout.write(
        `Backup verified: ${result.objectKey} (${result.encryptedBytes} encrypted bytes).\n`,
      );
    },
    (error) => {
      const message =
        (error?.safeToReport || error instanceof BackupCryptoError || error instanceof S3BackupError)
          && typeof error.message === "string"
          ? error.message
          : "an unexpected internal error occurred; details are redacted";
      process.stderr.write(`NPAY backup failed: ${message}.\n`);
      process.exitCode = 1;
    },
  ).finally(() => {
    process.removeListener("SIGTERM", abortOnSignal);
    process.removeListener("SIGINT", abortOnSignal);
  });
}

module.exports = {
  activeTlsDomain,
  DEFAULT_BUCKET,
  DEFAULT_ENDPOINT,
  DEFAULT_PATHS,
  acquireLock,
  copyTree,
  inventoryCriticalFiles,
  remoteObjectExists,
  runChild,
  runBackup,
  snapshotDatabase,
  validateArchivedSymlinkTargets,
  validateBackupEnvironment,
};