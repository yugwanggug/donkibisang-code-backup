"use strict";
// Explicit recovery command, never invoked by app startup or a backup timer.
const {execFileSync} = require("node:child_process");
const crypto = require("node:crypto");
const path = require("node:path");
const {enqueueOutcome,flush} = require("./telegram-notifier.cjs");
async function main() {
  if (process.getuid() !== 0) throw new Error("ROOT_REQUIRED");
  const from = process.argv[2];
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(from || "")
    || !Number.isFinite(Date.parse(from))) throw new Error("Explicit ISO recovery start required");
  const status = JSON.parse(execFileSync(process.execPath,[path.join(__dirname,"provision-monitor.cjs"),"status"],{
    encoding:"utf8",timeout:20000,stdio:["ignore","pipe","ignore"],maxBuffer:100000,
  }));
  if (!status.configured || !status.active || !Array.isArray(status.outcomes)) throw new Error("MONITOR_STATE_INVALID");
  let selected = 0;
  for (const r of status.outcomes) {
    if (r.mode !== "scheduled" || Date.parse(r.slot) < Date.parse(from)) continue;
    // Stable replay identity makes an explicit repeated recovery invocation safe.
    const hash = crypto.createHash("sha256").update(JSON.stringify([r.job,r.mode,r.slot,r.status,r.completedAt])).digest("hex");
    const attemptId = `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
    // The status endpoint omits original failure codes; don't fabricate one.
    if (r.status !== "success") continue;
    await enqueueOutcome({...r,attemptId,catchup:true});
    selected++;
  }
  const sent = await flush({required:true});
  console.log(JSON.stringify({authenticatedOutcomesSelected:selected,...sent}));
}
main().catch(()=>{console.error("TELEGRAM_REPLAY_FAILED");process.exitCode=1;});
