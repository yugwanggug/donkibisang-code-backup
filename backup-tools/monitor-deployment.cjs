"use strict";

// Deployment metadata contains no runtime credentials. The enrollment digest is
// public; the corresponding enrollment secret is sent only by the root CLI.
const accountId = "037e558eb29f5987801245db9888ec59";
const workerName = "donkibisang-backup-monitor";
function metadata(enrollmentSha256) {
  if (!/^[a-f0-9]{64}$/.test(enrollmentSha256 || "")) {
    throw new Error("A SHA-256 enrollment digest is required.");
  }
  return {
    main_module: "monitor-worker.mjs",
    compatibility_date: "2026-10-01",
    bindings: [
      { type: "durable_object_namespace", name: "MONITOR", class_name: "BackupMonitor" },
      { type: "plain_text", name: "ENROLLMENT_SHA256", text: enrollmentSha256 },
    ],
    migrations: { new_tag: "v1", new_sqlite_classes: ["BackupMonitor"] },
    observability: { enabled: false },
    logpush: false,
  };
}
module.exports = {
  accountId,
  workerName,
  metadata,
  schedules: [{ cron: "*/5 * * * *" }],
  subdomain: { enabled: true, previews_enabled: false },
};