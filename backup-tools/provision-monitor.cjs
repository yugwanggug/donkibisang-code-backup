#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const ROOT = "/etc/npay-backup";
const ENROLLMENT_FILE = path.join(ROOT, "monitor-enrollment.json");
const MONITOR_FILE = path.join(ROOT, "monitor.env");

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function requireRoot() {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) throw new Error("Run this command as root.");
}

async function ensurePrivateDirectory() {
  try {
    await fsp.mkdir(ROOT, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = await fsp.lstat(ROOT);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o700) {
    throw new Error("Private monitor directory must be a root-owned directory with mode 0700.");
  }
}

async function readPrivateFile(file) {
  const stat = await fsp.lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== 0 || (stat.mode & 0o777) !== 0o600) {
    throw new Error("Monitor setup file must be a root-owned regular file with mode 0600.");
  }
  return fsp.readFile(file, "utf8");
}

async function atomicCreate(file, contents) {
  const temp = path.join(ROOT, `.monitor-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`);
  let handle;
  try {
    handle = await fsp.open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.link(temp, file);
    await fsp.unlink(temp);
    const directory = await fsp.open(ROOT, fs.constants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(temp).catch(() => {});
    if (error.code === "EEXIST") throw new Error("Monitor setup already exists; refusing to overwrite it.");
    throw error;
  }
}

function validateCredentials(value) {
  if (!value || typeof value.telegramToken !== "string" || value.telegramToken.length < 20
    || value.telegramToken.length > 256 || typeof value.chatId !== "string"
    || !/^-?\d{1,20}$/.test(value.chatId)) throw new Error("Invalid Telegram credentials on standard input.");
}

async function init() {
  await ensurePrivateDirectory();
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  if (Buffer.byteLength(input) > 8192) throw new Error("Input exceeds the permitted size.");
  let supplied;
  try { supplied = JSON.parse(input); } catch { throw new Error("Input must be a JSON object."); }
  validateCredentials(supplied);
  let setup;
  try {
    setup = JSON.parse(await readPrivateFile(ENROLLMENT_FILE));
    validateCredentials(setup);
    if (setup.telegramToken !== supplied.telegramToken || setup.chatId !== supplied.chatId
      || !/^[a-f0-9]{64}$/.test(setup.enrollmentSecret || "")
      || !/^[a-f0-9]{64}$/.test(setup.reportSecret || "")) {
      throw new Error("Existing monitor setup differs; refusing to replace it.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    setup = {
      telegramToken: supplied.telegramToken,
      chatId: supplied.chatId,
      enrollmentSecret: crypto.randomBytes(32).toString("hex"),
      reportSecret: crypto.randomBytes(32).toString("hex"),
    };
    await atomicCreate(ENROLLMENT_FILE, `${JSON.stringify(setup)}\n`);
  }
  const enrollmentSha256 = crypto.createHash("sha256").update(setup.enrollmentSecret, "utf8").digest("hex");
  process.stdout.write(`${JSON.stringify({ enrollmentSha256 })}\n`);
}

function workerUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("Worker URL must be a valid HTTPS URL."); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Worker URL must be HTTPS without credentials, query, or fragment.");
  }
  return parsed.origin;
}

function parseMonitorEnv(text) {
  const values = {};
  for (const line of text.split("\n")) {
    if (!line) continue;
    const match = /^(BACKUP_MONITOR_URL|BACKUP_MONITOR_REPORT_SECRET)=(.*)$/.exec(line);
    if (!match || Object.hasOwn(values, match[1])) throw new Error("Invalid monitor environment file.");
    values[match[1]] = match[2];
  }
  const url = workerUrl(values.BACKUP_MONITOR_URL);
  if (!/^[a-f0-9]{64}$/.test(values.BACKUP_MONITOR_REPORT_SECRET || "")) throw new Error("Invalid monitor environment file.");
  return { url, reportSecret: values.BACKUP_MONITOR_REPORT_SECRET };
}

async function enroll(value) {
  await ensurePrivateDirectory();
  const url = workerUrl(value);
  const setup = JSON.parse(await readPrivateFile(ENROLLMENT_FILE));
  validateCredentials(setup);
  if (!/^[a-f0-9]{64}$/.test(setup.enrollmentSecret || "") || !/^[a-f0-9]{64}$/.test(setup.reportSecret || "")) {
    throw new Error("Invalid monitor enrollment file.");
  }
  const response = await fetch(new URL("/enroll", url), {
    method: "POST",
    headers: { authorization: `Bearer ${setup.enrollmentSecret}`, "content-type": "application/json" },
    body: JSON.stringify({
      telegramToken: setup.telegramToken, chatId: setup.chatId, reportSecret: setup.reportSecret,
    }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => { throw new Error("Monitor enrollment request failed."); });
  if (response.status !== 201) throw new Error(`Monitor enrollment refused (HTTP ${response.status}).`);
  const contents = `BACKUP_MONITOR_URL=${url}\nBACKUP_MONITOR_REPORT_SECRET=${setup.reportSecret}\n`;
  try {
    const existing = parseMonitorEnv(await readPrivateFile(MONITOR_FILE));
    if (existing.url !== url || existing.reportSecret !== setup.reportSecret) {
      throw new Error("Existing monitor environment differs; refusing to replace it.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await atomicCreate(MONITOR_FILE, contents);
  }
  await fsp.unlink(ENROLLMENT_FILE);
  process.stdout.write("Monitor enrolled; private runtime configuration installed.\n");
}

async function signedRequest(command) {
  await ensurePrivateDirectory();
  const config = parseMonitorEnv(await readPrivateFile(MONITOR_FILE));
  const method = command === "status" ? "GET" : "POST";
  const body = method === "GET" ? "" : "{}";
  const timestamp = String(Date.now());
  const key = await crypto.webcrypto.subtle.importKey(
    "raw", Buffer.from(config.reportSecret, "utf8"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = Buffer.from(await crypto.webcrypto.subtle.sign(
    "HMAC", key, Buffer.from(`${timestamp}\n${body}`, "utf8"),
  )).toString("hex");
  const response = await fetch(new URL(`/${command}`, config.url), {
    method,
    headers: {
      "x-npay-time": timestamp, "x-npay-signature": signature,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body } : {}),
    signal: AbortSignal.timeout(10000),
  }).catch(() => { throw new Error("Monitor request failed."); });
  if (!response.ok) throw new Error(`Monitor request refused (HTTP ${response.status}).`);
  let result;
  try { result = await response.json(); } catch { throw new Error("Monitor returned an invalid response."); }
  if (command === "status") {
    const counts = result.counters || {};
    return {
      configured: result.configured === true,
      active: result.active === true,
      activatedAt: typeof result.activatedAt === "string" ? result.activatedAt : null,
      lastTickAt: typeof result.lastTickAt === "string" ? result.lastTickAt : null,
      lastCronAt: typeof result.lastCronAt === "string" ? result.lastCronAt : null,
      counters: Object.fromEntries(["reports", "failures", "missing", "delivered", "queued"]
        .map((key) => [key, Number.isSafeInteger(counts[key]) ? counts[key] : 0])),
      outcomes: Array.isArray(result.outcomes) ? result.outcomes.slice(0, 50).map((item) => ({
        job: item.job === "github" ? "github" : "r2",
        mode: item.mode === "manual" ? "manual" : "scheduled",
        slot: typeof item.slot === "string" ? item.slot : null,
        status: item.status === "failure" ? "failure" : "success",
        completedAt: typeof item.completedAt === "string" ? item.completedAt : null,
      })) : [],
    };
  }
  return command === "activate"
    ? { activated: result.activated === true, activatedAt: typeof result.activatedAt === "string" ? result.activatedAt : null }
    : {
      sent: Number.isSafeInteger(result.sent) ? result.sent : 0,
      queued: Number.isSafeInteger(result.queued) ? result.queued : 0,
    };
}

async function main() {
  requireRoot();
  const [command, argument] = process.argv.slice(2);
  if (command === "init" && !argument) return init();
  if (command === "enroll" && argument) return enroll(argument);
  if (["status", "activate", "self-test"].includes(command) && !argument) {
    const result = await signedRequest(command);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error("Usage: provision-monitor.cjs init | enroll <https-worker-url> | status | activate | self-test");
}

main().catch((error) => fail(error?.message || "Monitor provisioning failed."));