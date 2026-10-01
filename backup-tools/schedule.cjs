"use strict";

function latestScheduledSlot(now = new Date()) {
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) throw new Error("INVALID_TIME");
  date.setUTCMinutes(0, 0, 0);
  const hour = date.getUTCHours();
  if (hour >= 15) {
    date.setUTCHours(15);
  } else if (hour >= 3) {
    date.setUTCHours(3);
  } else {
    date.setUTCDate(date.getUTCDate() - 1);
    date.setUTCHours(15);
  }
  return date.toISOString();
}

function resolveMode(argv = process.argv.slice(2), env = process.env) {
  if (argv.some((arg) => arg !== "--manual") || argv.filter((arg) => arg === "--manual").length > 1) {
    throw new Error("INVALID_ARGUMENTS");
  }
  if (env.NPAY_BACKUP_MODE && !["scheduled", "manual"].includes(env.NPAY_BACKUP_MODE)) {
    throw new Error("INVALID_MODE");
  }
  return argv.includes("--manual") || env.NPAY_BACKUP_MODE === "manual" ? "manual" : "scheduled";
}

module.exports = { latestScheduledSlot, resolveMode };