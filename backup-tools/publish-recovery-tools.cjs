"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createS3Client } = require("./s3.cjs");

async function main() {
  const client = createS3Client({
    endpoint: process.env.R2_BACKUP_ENDPOINT,
    bucket: process.env.R2_BACKUP_BUCKET,
    accessKeyId: process.env.R2_BACKUP_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_BACKUP_SECRET_ACCESS_KEY,
    requestTimeoutMs: 300000,
  });
  // Explicit code/document allowlist: never include environment files or data.
  const filenames = [
    "crypto.cjs",
    "s3.cjs",
    "key-policy.cjs",
    "run.cjs",
    "snapshot-db.cjs",
    "verify.cjs",
    "verify-db.cjs",
    "publish-recovery-tools.cjs",
    "github.cjs",
    "coordinate.cjs",
    "schedule.cjs",
    "monitor-client.cjs",
    "monitor-worker.mjs",
    "monitor-deployment.cjs",
    "provision-monitor.cjs",
    "npay-backup.service",
    "npay-backup-verify.service",
    "npay-backup.timer",
    "npay-backup-report.service",
    "npay-backup-report.timer",
    "README.md",
    "RECOVERY_KO.md",
  ];
  const prefix = `npay/recovery-tools/${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}_${crypto.randomUUID()}`;
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "npay-recovery-tools-"));
  await fs.chmod(work, 0o700);
  const files = [];
  try {
    for (const filename of filenames) {
      const source = path.join(__dirname, filename);
      const key = `${prefix}/${filename}`;
      const expected = crypto.createHash("sha256").update(await fs.readFile(source)).digest("hex");
      await client.uploadFile(key, source);
      const downloaded = path.join(work, filename);
      await client.downloadFile(key, downloaded);
      const actual = crypto.createHash("sha256").update(await fs.readFile(downloaded)).digest("hex");
      if (actual !== expected) throw new Error("recovery tool integrity check failed");
      files.push({ filename, sha256: expected });
    }
    const manifest = path.join(work, "manifest.json");
    await fs.writeFile(manifest, JSON.stringify({
      format: "npay-recovery-tools-v1",
      prefix,
      files,
    }) + "\n", { flag: "wx", mode: 0o600 });
    await client.uploadFile(`${prefix}/manifest.json`, manifest);
    console.log(JSON.stringify({ recoveryToolsVerified: true, prefix, files: files.length }));
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error("Recovery tool publication failed; secret details redacted.");
    process.exitCode = 1;
  });
}