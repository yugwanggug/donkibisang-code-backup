"use strict";
// Independent VPS delivery. This does NOT replace off-host outage monitoring.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const CONFIG = "/etc/npay-backup/telegram.json";
const STATE = "/var/lib/npay-backup/telegram";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function privateFile(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600) throw new Error("PRIVATE_FILE_PERMISSIONS");
  return fs.readFile(file,"utf8");
}
async function readConfig(file = CONFIG) {
  let text;
  try { text = await privateFile(file); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const value = JSON.parse(text);
  if (!/^\d{7,15}:[A-Za-z0-9_-]{30,}$/.test(value.token || "")
    || !/^-\d{1,20}$/.test(value.chatId || "")) throw new Error("TELEGRAM_CONFIG_INVALID");
  return value;
}
async function directory(dir) {
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()
    || (stat.mode & 0o777) !== 0o700) throw new Error("PRIVATE_DIRECTORY_PERMISSIONS");
}
async function syncDir(dir) {
  const handle = await fs.open(dir,"r");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function atomicCreate(file, text) {
  const temp = path.join(path.dirname(file),`.${crypto.randomUUID()}.tmp`);
  const handle = await fs.open(temp,"wx",0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  try {
    await fs.link(temp,file);
    await syncDir(path.dirname(file));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally { await fs.unlink(temp); }
}
function normalize(report) {
  if (!report || !UUID.test(report.attemptId || "") || !["github","r2"].includes(report.job)
    || !["scheduled","manual"].includes(report.mode) || !["success","failure"].includes(report.status)
    || !ISO.test(report.slot || "") || !Number.isFinite(Date.parse(report.slot))
    || !ISO.test(report.completedAt || "") || !Number.isFinite(Date.parse(report.completedAt))
    || (report.status === "failure" && !/^[A-Z][A-Z0-9_]{0,47}$/.test(report.errorCode || ""))) throw new Error("TELEGRAM_REPORT_INVALID");
  // Do not store or transmit archive proofs, credentials, member data or URLs.
  return Object.fromEntries(["attemptId","job","mode","status","slot","completedAt","errorCode","catchup"]
    .filter(key => report[key] !== undefined).map(key=>[key,key === "catchup" ? report[key] === true : report[key]]));
}
async function prepareState(state) {
  for (const dir of [state,path.join(state,"outbox"),path.join(state,"delivered")]) await directory(dir);
}
async function enqueueOutcome(report, options = {}) {
  if (!await readConfig(options.configFile)) return {enabled:false};
  const value = normalize(report), state = options.stateDir || STATE;
  await prepareState(state);
  const file = `${value.attemptId}.json`;
  try { await privateFile(path.join(state,"delivered",file)); return {enabled:true,duplicate:true}; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await atomicCreate(path.join(state,"outbox",file),JSON.stringify(value)+"\n");
  return {enabled:true};
}
function kst(value) {
  return new Intl.DateTimeFormat("ko-KR",{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).format(new Date(value));
}
function message(report) {
  const title = report.job === "github" ? "GitHub 코드" : "R2 운영 데이터";
  return `${report.catchup ? "[알림 재전송] " : ""}${title} 백업 ${report.status === "success" ? "성공" : "실패"}\n`
    + `${report.mode === "scheduled" ? "예정 슬롯" : "수동 실행"}: ${kst(report.slot)} KST\n완료: ${kst(report.completedAt)} KST`
    + (report.status === "failure" ? `\n오류 코드: ${report.errorCode}` : "");
}
async function send(config, text, fetchImpl = globalThis.fetch) {
  let response, body;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${config.token}/sendMessage`,{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{"content-type":"application/json"},
      body:JSON.stringify({chat_id:config.chatId,text,disable_web_page_preview:true}),
    });
    body = await response.json();
  } catch { throw new Error("TELEGRAM_REQUEST_FAILED"); }
  if (!response.ok || body?.ok !== true || String(body.result?.chat?.id) !== config.chatId) {
    throw new Error(`TELEGRAM_REJECTED_${Number(body?.error_code || response.status) || 0}`);
  }
}
async function flush(options = {}) {
  const config = await readConfig(options.configFile);
  if (!config) {
    if (options.required) throw new Error("TELEGRAM_NOT_CONFIGURED");
    return {enabled:false,delivered:0,remaining:0};
  }
  const state = options.stateDir || STATE;
  await prepareState(state);
  const release = await (options.acquireLock || require("./monitor-client.cjs").acquireFlushLock)(
    path.join(state,"outbox"),{lockPath:path.join(state,"flush.lock"),lockWaitMs:1000});
  let delivered = 0;
  try {
    const names = (await fs.readdir(path.join(state,"outbox"))).filter(n=>n.endsWith(".json") && UUID.test(n.slice(0,-5)));
    const pending = [];
    for (const name of names) {
      const report = normalize(JSON.parse(await privateFile(path.join(state,"outbox",name))));
      if (`${report.attemptId}.json` !== name) throw new Error("TELEGRAM_QUEUE_ID_MISMATCH");
      pending.push({name,report});
    }
    pending.sort((a,b)=>a.report.completedAt.localeCompare(b.report.completedAt));
    for (const {name,report} of pending.slice(0,10)) {
      const file = path.join(state,"outbox",name), sent = path.join(state,"delivered",name);
      let alreadySent = false;
      try { await privateFile(sent); alreadySent = true; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!alreadySent) {
        await send(config,message(report),options.fetch);
        await atomicCreate(sent,JSON.stringify({deliveredAt:new Date().toISOString()})+"\n");
        delivered++;
      }
      await fs.unlink(file);
      await syncDir(path.dirname(file));
    }
    const remaining = (await fs.readdir(path.join(state,"outbox"))).filter(n=>n.endsWith(".json")).length;
    return {enabled:true,delivered,remaining};
  } finally { await release(); }
}
async function main() {
  if (process.getuid() !== 0) throw new Error("ROOT_REQUIRED");
  if (process.argv[2] === "--test") {
    const config = await readConfig();
    if (!config) throw new Error("TELEGRAM_NOT_CONFIGURED");
    await send(config,"[백업 알림 연결 복구]\n새 봇으로 VPS 직접 알림 연결을 확인했습니다.\n정기백업: 한국시간 매일 00:00·12:00 유지.\n성공·실패 알림은 새 봇으로 전송됩니다.\n주의: 서버 자체 장애를 알리는 외부 감시기 연결은 별도 복구가 필요합니다.");
    console.log(JSON.stringify({testSent:true}));
  } else if (process.argv[2] === "--flush") console.log(JSON.stringify(await flush({required:true})));
  else throw new Error("Usage: telegram-notifier.cjs --flush | --test");
}
module.exports = {readConfig,normalize,enqueueOutcome,message,send,flush};
if (require.main === module) main().catch(error=>{
  const safe = /^(TELEGRAM_[A-Z0-9_]+|PRIVATE_[A-Z_]+|ROOT_REQUIRED)$/.test(error.message) ? error.message : "TELEGRAM_NOTIFIER_FAILED";
  console.error(safe); process.exitCode=1;
});
