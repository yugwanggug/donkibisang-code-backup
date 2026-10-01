const NAME = "donkibisang-v1";
const JOBS = ["github", "r2"];
const GRACE_MS = 30 * 60 * 1000;
const MAX_BODY = 8192;
const TELEGRAM_TIMEOUT_MS = 4000;
const OUTBOX_BATCH = 4;
const TICK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SLOTS_PER_TICK = 8;
const FAILURE_CODES = new Set([
  "BACKUP_FAILED", "BACKUP_ERROR", "BACKUP_VERIFY_FAILED", "CANCELLED",
  "GITHUB_FAILED", "GITHUB_PUSH_FAILED", "GITHUB_ERROR", "INTERNAL_ERROR",
  "R2_FAILED", "R2_UPLOAD_FAILED", "R2_ERROR", "S3_FAILED", "UPLOAD_FAILED",
  "SOURCE_UNAVAILABLE", "TIMEOUT", "UNKNOWN_FAILURE", "VERIFY_FAILED",
]);

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const iso = (value) => new Date(value).toISOString();
const validIso = (value) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && iso(value) === value;
const bytesToHex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const hexToBytes = (value) => Uint8Array.from(value.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16));

async function readLimitedBody(request) {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > MAX_BODY) throw new Error("too_large");
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        throw new Error("too_large");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (error) {
    if (error.message === "too_large") throw error;
    throw new Error("invalid_body");
  } finally {
    reader.releaseLock();
  }
}

async function importHmac(secret) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function sqlRows(storage, statement, ...values) {
  const result = storage.sql.exec(statement, ...values);
  return typeof result.toArray === "function" ? result.toArray() : [...result];
}

function expectedSlotsAfter(start, end, limit = MAX_SLOTS_PER_TICK) {
  const slots = [];
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  let cursor = new Date(startMs);
  cursor.setUTCHours(3, 0, 0, 0);
  while (cursor.getTime() <= startMs) {
    if (cursor.getUTCHours() === 3) cursor.setUTCHours(15, 0, 0, 0);
    else {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(3, 0, 0, 0);
    }
  }
  while (cursor.getTime() <= endMs && slots.length < limit) {
    slots.push(cursor.toISOString());
    const hour = cursor.getUTCHours();
    if (hour === 3) cursor.setUTCHours(15, 0, 0, 0);
    else {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(3, 0, 0, 0);
    }
  }
  return slots;
}

function validProof(job, proof) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  if (job === "github") {
    return typeof proof.commitSha === "string" && /^[a-f0-9]{40,64}$/i.test(proof.commitSha)
      && proof.repository === "yugwanggug/donkibisang-code-backup"
      && proof.branch === "vps-backup"
      && typeof proof.changed === "boolean";
  }
  return proof.format === "npay-backup-success-v1" && validIso(proof.completedAt)
    && typeof proof.keyVersion === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(proof.keyVersion)
    && typeof proof.objectKey === "string" && /^npay\/archives\/\d{8}T\d{6}Z_[a-f0-9-]{36}\.npaybk$/.test(proof.objectKey)
    && Number.isSafeInteger(proof.encryptedBytes) && proof.encryptedBytes > 0
    && typeof proof.encryptedSha256 === "string" && /^[a-f0-9]{64}$/i.test(proof.encryptedSha256)
    && Number.isSafeInteger(proof.archiveEntries) && proof.archiveEntries > 0
    && Number.isSafeInteger(proof.tableCount) && proof.tableCount >= 0;
}

export function validateReport(report, config, now = Date.now()) {
  if (!report || report.version !== 1 || !JOBS.includes(report.job)
    || !["scheduled", "manual"].includes(report.mode)
    || !["success", "failure"].includes(report.status)
    || typeof report.attemptId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(report.attemptId)
    || !validIso(report.slot) || !validIso(report.startedAt) || !validIso(report.completedAt)
    || Date.parse(report.startedAt) > Date.parse(report.completedAt)
    || Date.parse(report.completedAt) > now + 60_000
    || (report.status === "failure" && report.proof !== null)) return "invalid_report";
  if (report.status === "failure" && !FAILURE_CODES.has(report.errorCode)) return "invalid_report";
  if (report.status === "success" && report.errorCode !== undefined) return "invalid_report";
  if (report.mode === "manual") {
    if (Math.abs(Date.parse(report.slot) - Date.parse(report.startedAt)) > 5 * 60 * 1000) return "invalid_report";
  } else {
    const date = new Date(report.slot);
    if (![3, 15].includes(date.getUTCHours()) || date.getUTCMinutes() !== 0
      || date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0
      || Date.parse(report.slot) > now
      || Date.parse(report.startedAt) < Date.parse(report.slot) - 5 * 60 * 1000
      || Date.parse(report.startedAt) >= Date.parse(report.slot) + 12 * 60 * 60 * 1000
      || !config?.activatedAt || Date.parse(report.slot) <= Date.parse(config.activatedAt)) return "invalid_slot";
  }
  if (report.status === "success" && (!validProof(report.job, report.proof)
    || (report.job === "r2" && report.proof.completedAt !== report.completedAt))) return "invalid_proof";
  return null;
}

function kst(value) {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(value));
}

function jobLabel(job) {
  return job === "github" ? "GitHub 코드" : "R2 운영 데이터";
}

function alertText({ job, mode, slot, completedAt, status, errorCode, kind, synthetic = false }) {
  const label = synthetic ? "테스트" : (mode === "manual" ? "수동 검증" : jobLabel(job));
  const subject = synthetic || mode === "manual" ? `${label} ${jobLabel(job)}` : label;
  const when = mode === "manual" ? `시각: ${kst(slot)} KST` : `예정 슬롯: ${kst(slot)} KST`;
  if (kind === "missing") {
    if (synthetic) return `[모니터 테스트] ${jobLabel(job)} 백업 누락\n예정 슬롯: ${kst(slot)} KST\n30분 내 완료 보고가 없습니다.`;
    return `[백업 감시] ${jobLabel(job)} 백업 누락\n예정 슬롯: ${kst(slot)} KST\n30분 내 완료 보고가 없습니다. 서버 장애/통신/지연 가능성.`;
  }
  if (kind === "recovery") return `${subject} 백업 복구/성공\n${when}\n완료: ${kst(completedAt)} KST`;
  if (status === "failure") return `${subject} 백업 실패\n${when}\n완료: ${kst(completedAt)} KST\n오류 코드: ${errorCode}`;
  return `${subject} 백업 성공\n${when}\n완료: ${kst(completedAt)} KST`;
}

export class BackupMonitor {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
    this.queue = Promise.resolve();
    const sql = this.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS attempts (attempt_id TEXT PRIMARY KEY, job TEXT NOT NULL, mode TEXT NOT NULL, slot TEXT NOT NULL, status TEXT NOT NULL, completed_at TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS slots (job TEXT NOT NULL, slot TEXT NOT NULL, state TEXT NOT NULL, changed_at TEXT NOT NULL, missing_sent INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(job, slot))");
    sql.exec("CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, self_test_id TEXT)");
    if (!sqlRows(this.storage, "PRAGMA table_info(outbox)").some((column) => column.name === "self_test_id")) {
      sql.exec("ALTER TABLE outbox ADD COLUMN self_test_id TEXT");
    }
    sql.exec("CREATE TABLE IF NOT EXISTS counters (id INTEGER PRIMARY KEY CHECK(id=1), delivered INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE TABLE IF NOT EXISTS runtime (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec("INSERT OR IGNORE INTO counters(id, delivered) VALUES(1, 0)");
  }

  serial(callback) {
    const result = this.queue.then(callback, callback);
    this.queue = result.catch(() => {});
    return result;
  }

  async readConfig() {
    const rows = sqlRows(this.storage, "SELECT data FROM config WHERE id=1");
    return rows.length ? JSON.parse(rows[0].data) : null;
  }

  async authenticate(request, rawBody, secret) {
    const timestamp = request.headers.get("x-npay-time") || "";
    const signature = request.headers.get("x-npay-signature") || "";
    if (!/^\d{13}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) return false;
    if (Math.abs(Date.now() - Number(timestamp)) > 5 * 60 * 1000) return false;
    try {
      return await crypto.subtle.verify(
        "HMAC", await importHmac(secret), hexToBytes(signature),
        new TextEncoder().encode(`${timestamp}\n${rawBody}`),
      );
    } catch {
      return false;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/tick") {
      if (request.headers.get("x-monitor-cron") !== "1" || request.method !== "POST") return json({ error: "not_found" }, 404);
      await this.tick("cron");
      return json({ ticked: true });
    }
    if (path === "/health" && request.method === "GET") {
      return this.serial(async () => {
        const config = await this.readConfig();
        const outbox = sqlRows(this.storage, "SELECT COUNT(*) AS count FROM outbox");
        const lastCronAt = sqlRows(this.storage, "SELECT value FROM runtime WHERE key='lastCronAt'");
        return json({
          configured: Boolean(config),
          active: Boolean(config?.activatedAt),
          lastCronAt: lastCronAt[0]?.value || null,
          queued: Number(outbox[0]?.count || 0),
        });
      });
    }
    if (path === "/enroll" && request.method === "POST") return this.serial(() => this.enroll(request));
    if (["/report", "/status", "/activate", "/self-test"].includes(path)) {
      if ((path === "/status" && request.method !== "GET") || (path !== "/status" && request.method !== "POST")) {
        return json({ error: "method_not_allowed" }, 405);
      }
      return this.serial(() => this.privateRoute(path, request));
    }
    return json({ error: "not_found" }, 404);
  }

  async enroll(request) {
    const expected = this.env.ENROLLMENT_SHA256;
    const auth = request.headers.get("authorization") || "";
    const match = /^Bearer ([a-f0-9]{64})$/.exec(auth);
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) || !match) return json({ error: "unauthorized" }, 401);
    const suppliedHash = bytesToHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1])));
    let difference = 0;
    for (let i = 0; i < expected.length; i += 1) difference |= expected.charCodeAt(i) ^ suppliedHash.charCodeAt(i);
    if (difference !== 0) return json({ error: "unauthorized" }, 401);
    if (await this.readConfig()) return json({ error: "already_configured" }, 409);
    let raw;
    try { raw = await readLimitedBody(request); }
    catch (error) { return json({ error: error.message === "too_large" ? "body_too_large" : "invalid_body" }, error.message === "too_large" ? 413 : 400); }
    let value;
    try { value = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
    if (!value || typeof value.telegramToken !== "string" || value.telegramToken.length < 20
      || value.telegramToken.length > 256 || !/^-?\d{1,20}$/.test(value.chatId || "")
      || !/^[a-f0-9]{64}$/.test(value.reportSecret || "")) return json({ error: "invalid_enrollment" }, 400);
    this.storage.transactionSync(() => {
      if (sqlRows(this.storage, "SELECT id FROM config WHERE id=1").length) throw new Error("configured");
      this.storage.sql.exec("INSERT INTO config(id, data) VALUES(1, ?)", JSON.stringify({
        telegramToken: value.telegramToken, chatId: value.chatId, reportSecret: value.reportSecret,
        activatedAt: null,
      }));
    });
    return json({ stored: true }, 201);
  }

  async privateRoute(path, request) {
    const config = await this.readConfig();
    if (!config) return json({ error: "not_configured" }, 503);
    let raw = "";
    if (request.method !== "GET") {
      try { raw = await readLimitedBody(request); }
      catch (error) { return json({ error: error.message === "too_large" ? "body_too_large" : "invalid_body" }, error.message === "too_large" ? 413 : 400); }
    }
    if (!await this.authenticate(request, raw, config.reportSecret)) return json({ error: "unauthorized" }, 401);
    if (path === "/report") {
      let report;
      try { report = JSON.parse(raw); } catch { return json({ error: "invalid_json" }, 400); }
      const outcome = await this.acceptReport(report, config);
      if (outcome.error) return json({ error: outcome.error }, outcome.status || 400);
      await this.flushOutbox();
      await this.armAlarm();
      return json({ accepted: true, duplicate: outcome.duplicate }, 202);
    }
    if (path === "/status") return json(await this.status(config));
    if (path === "/activate") {
      if (raw !== "{}") return json({ error: "invalid_request" }, 400);
      if (!config.activatedAt) {
        config.activatedAt = new Date().toISOString();
        this.storage.transactionSync(() => {
          this.storage.sql.exec("UPDATE config SET data=? WHERE id=1", JSON.stringify(config));
          this.storage.sql.exec(
            "INSERT INTO runtime(key, value) VALUES('checkedThrough', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            config.activatedAt,
          );
        });
      } else if (!sqlRows(this.storage, "SELECT value FROM runtime WHERE key='checkedThrough'").length) {
        this.storage.sql.exec(
          "INSERT INTO runtime(key, value) VALUES('checkedThrough', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          config.activatedAt,
        );
      }
      await this.armAlarm();
      return json({ activated: true, activatedAt: config.activatedAt });
    }
    if (raw !== "{}") return json({ error: "invalid_request" }, 400);
    const selfTestId = crypto.randomUUID();
    const deliveredBefore = Number(sqlRows(this.storage, "SELECT delivered FROM counters WHERE id=1")[0]?.delivered || 0);
    await this.enqueue(alertText({
      job: "github", mode: "manual", slot: new Date().toISOString(), completedAt: new Date().toISOString(),
      status: "failure", errorCode: "TEST_FAILURE", synthetic: true,
    }), selfTestId);
    const exampleSlot = new Date(Date.now() - GRACE_MS - 60_000).toISOString();
    await this.enqueue(alertText({ job: "r2", mode: "scheduled", slot: exampleSlot, kind: "missing", synthetic: true }), selfTestId);
    await this.enqueue(alertText({
      job: "r2", mode: "scheduled", slot: exampleSlot, completedAt: new Date().toISOString(),
      status: "success", kind: "recovery", synthetic: true,
    }), selfTestId);
    await this.flushOutbox(selfTestId);
    await this.armAlarm();
    const deliveredAfter = Number(sqlRows(this.storage, "SELECT delivered FROM counters WHERE id=1")[0]?.delivered || 0);
    const sent = Math.max(0, deliveredAfter - deliveredBefore);
    return json({ sent, queued: Math.max(0, 3 - sent) });
  }

  validateReport(report, config) {
    return validateReport(report, config);
  }

  async acceptReport(report, config) {
    const invalid = this.validateReport(report, config);
    if (invalid) return { error: invalid };
    const existing = sqlRows(this.storage, "SELECT attempt_id FROM attempts WHERE attempt_id=?", report.attemptId);
    if (existing.length) return { duplicate: true };
    const completed = Date.parse(report.completedAt);
    if (report.mode === "scheduled") {
      const current = sqlRows(this.storage, "SELECT state, changed_at FROM slots WHERE job=? AND slot=?", report.job, report.slot);
      if (current.length && current[0].state !== "missing" && completed < Date.parse(current[0].changed_at)) return { duplicate: true };
    }
    this.storage.transactionSync(() => {
      this.storage.sql.exec("INSERT INTO attempts(attempt_id, job, mode, slot, status, completed_at) VALUES(?, ?, ?, ?, ?, ?)",
        report.attemptId, report.job, report.mode, report.slot, report.status, report.completedAt);
      if (report.mode === "manual") {
        this.storage.sql.exec("INSERT INTO outbox(text) VALUES(?)", alertText({
          job: report.job, mode: "manual", slot: report.slot, completedAt: report.completedAt,
          status: report.status, errorCode: report.errorCode,
        }));
        return;
      }
      const rows = sqlRows(this.storage, "SELECT state, changed_at, missing_sent FROM slots WHERE job=? AND slot=?", report.job, report.slot);
      const previous = rows[0];
      if (previous && previous.state !== "missing" && completed < Date.parse(previous.changed_at)) return;
      const recovery = report.status === "success" && Boolean(previous && (previous.state === "failure" || previous.state === "missing"));
      this.storage.sql.exec(
        "INSERT INTO slots(job, slot, state, changed_at, missing_sent) VALUES(?, ?, ?, ?, 0) ON CONFLICT(job, slot) DO UPDATE SET state=excluded.state, changed_at=excluded.changed_at",
        report.job, report.slot, report.status, report.completedAt,
      );
      this.storage.sql.exec("INSERT INTO outbox(text) VALUES(?)", alertText({
        job: report.job, mode: "scheduled", slot: report.slot, completedAt: report.completedAt,
        status: report.status, errorCode: report.errorCode, kind: recovery ? "recovery" : undefined,
      }));
    });
    return { duplicate: false };
  }

  async enqueue(text, selfTestId = null) {
    this.storage.sql.exec("INSERT INTO outbox(text, self_test_id) VALUES(?, ?)", text, selfTestId);
  }

  async armAlarm() {
    if (typeof this.storage.setAlarm === "function") {
      await this.storage.setAlarm(Date.now() + TICK_INTERVAL_MS);
    }
  }

  async alarm() {
    await this.tick("alarm");
  }

  async tick(source = "cron") {
    return this.serial(async () => {
      try {
        const now = new Date();
        this.storage.sql.exec(
          "INSERT INTO runtime(key, value) VALUES('lastTickAt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          now.toISOString(),
        );
        if (source === "cron") {
          this.storage.sql.exec(
            "INSERT INTO runtime(key, value) VALUES('lastCronAt', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            now.toISOString(),
          );
        }
        const config = await this.readConfig();
        if (!config) return;
        if (config.activatedAt) {
          let checkedThrough = sqlRows(this.storage, "SELECT value FROM runtime WHERE key='checkedThrough'")[0]?.value;
          if (!validIso(checkedThrough)) {
            checkedThrough = config.activatedAt;
            this.storage.sql.exec(
              "INSERT INTO runtime(key, value) VALUES('checkedThrough', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
              checkedThrough,
            );
          }
          const dueThrough = new Date(now.getTime() - GRACE_MS).toISOString();
          for (const slot of expectedSlotsAfter(checkedThrough, dueThrough)) {
            this.storage.transactionSync(() => {
              for (const job of JOBS) {
                const current = sqlRows(this.storage, "SELECT state, missing_sent FROM slots WHERE job=? AND slot=?", job, slot);
                if (!current.length) {
                  this.storage.sql.exec("INSERT INTO slots(job, slot, state, changed_at, missing_sent) VALUES(?, ?, 'missing', ?, 1)",
                    job, slot, now.toISOString());
                  this.storage.sql.exec("INSERT INTO outbox(text) VALUES(?)", alertText({ job, mode: "scheduled", slot, kind: "missing" }));
                }
              }
              this.storage.sql.exec(
                "INSERT INTO runtime(key, value) VALUES('checkedThrough', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                slot,
              );
            });
          }
        }
        await this.flushOutbox();
      } finally {
        await this.armAlarm();
      }
    });
  }

  async flushOutbox(selfTestId = null) {
    const rows = selfTestId
      ? sqlRows(this.storage, "SELECT id, text, attempts FROM outbox WHERE self_test_id=? AND next_at<=? ORDER BY id LIMIT ?", selfTestId, Date.now(), OUTBOX_BATCH)
      : sqlRows(this.storage, "SELECT id, text, attempts FROM outbox WHERE next_at<=? ORDER BY id LIMIT ?", Date.now(), OUTBOX_BATCH);
    for (const row of rows) {
      const config = await this.readConfig();
      if (!config) return;
      let delivered = false;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
        try {
          const response = await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
            method: "POST", signal: controller.signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: config.chatId, text: row.text, disable_web_page_preview: true }),
          });
          const result = await response.json().catch(() => null);
          delivered = response.ok && result?.ok === true;
        } finally {
          clearTimeout(timer);
        }
      } catch {
        delivered = false;
      }
      if (delivered) {
        this.storage.transactionSync(() => {
          this.storage.sql.exec("DELETE FROM outbox WHERE id=?", row.id);
          this.storage.sql.exec("UPDATE counters SET delivered=delivered+1 WHERE id=1");
        });
      } else {
        const attempts = Number(row.attempts) + 1;
        const next = Date.now() + Math.min(60 * 60 * 1000, 5000 * (2 ** Math.min(attempts, 9)));
        this.storage.sql.exec("UPDATE outbox SET attempts=?, next_at=? WHERE id=?", attempts, next, row.id);
      }
    }
  }

  async status(config) {
    const attempts = sqlRows(this.storage, "SELECT job, mode, slot, status, completed_at FROM attempts ORDER BY completed_at DESC LIMIT 50");
    const counts = sqlRows(this.storage, "SELECT COUNT(*) AS reports FROM attempts");
    const failures = sqlRows(this.storage, "SELECT COUNT(*) AS count FROM attempts WHERE status='failure'");
    const missing = sqlRows(this.storage, "SELECT COUNT(*) AS count FROM slots WHERE state='missing'");
    const outbox = sqlRows(this.storage, "SELECT COUNT(*) AS count FROM outbox");
    const delivered = sqlRows(this.storage, "SELECT delivered FROM counters WHERE id=1");
    return {
      configured: true, active: Boolean(config.activatedAt), activatedAt: config.activatedAt,
      lastTickAt: sqlRows(this.storage, "SELECT value FROM runtime WHERE key='lastTickAt'")[0]?.value || null,
      lastCronAt: sqlRows(this.storage, "SELECT value FROM runtime WHERE key='lastCronAt'")[0]?.value || null,
      counters: {
        reports: Number(counts[0]?.reports || 0), failures: Number(failures[0]?.count || 0),
        missing: Number(missing[0]?.count || 0), delivered: Number(delivered[0]?.delivered || 0),
        queued: Number(outbox[0]?.count || 0),
      },
      outcomes: attempts.map(({ job, mode, slot, status, completed_at }) => ({ job, mode, slot, status, completedAt: completed_at })),
    };
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/tick") return json({ error: "not_found" }, 404);
    const id = env.MONITOR.idFromName(NAME);
    return env.MONITOR.get(id).fetch(request);
  },
  async scheduled(_event, env) {
    const id = env.MONITOR.idFromName(NAME);
    const stub = env.MONITOR.get(id);
    return stub.fetch("https://monitor.internal/tick", { method: "POST", headers: { "x-monitor-cron": "1" } });
  },
};