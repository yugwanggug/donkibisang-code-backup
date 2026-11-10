"use strict";
// Secrets arrive on stdin over SSH, never in arguments or visible output.
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { verifyKeyPolicy } = require("/opt/npay-backup/key-policy.cjs");

async function main() {
  if (process.getuid() !== 0) throw Error("Root required");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const values = JSON.parse(text);
  const keys = ["BACKUP_ENCRYPTION_PASSPHRASE", "R2_BACKUP_ACCESS_KEY_ID",
    "R2_BACKUP_SECRET_ACCESS_KEY"];
  for (const key of [...keys, "BACKUP_TELEGRAM_BOT_TOKEN"]) {
    if (typeof values[key] !== "string" || !values[key] || /[\r\n\0]/.test(values[key])) {
      throw Error("Invalid secret input");
    }
  }
  const root = "/root/npay-recovery/npay-backup";
  const proof = JSON.parse(await fs.readFile("/root/npay-recovery/restoration-proof.json"));
  if (!proof.allBackupTableFingerprintsMatchedBeforeHanaInsert) throw Error("Restore unverified");
  const manifest = JSON.parse(await fs.readFile(`${root}/manifest.json`));
  for (const directory of ["/var/lib/npay-backup", "/var/lib/npay-backup/work",
    "/var/lib/npay-backup/reports", "/etc/npay-backup"]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }
  const policyPath = "/var/lib/npay-backup/key-policy.json";
  try {
    await fs.access(policyPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(values.BACKUP_ENCRYPTION_PASSPHRASE, salt, 32,
      { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
    const verifier = crypto.createHash("sha256").update(Buffer.concat([
      key, Buffer.from("npay-backup-key-verifier-v1"),
    ])).digest("hex");
    key.fill(0);
    await fs.writeFile(policyPath, JSON.stringify({
      format: "npay-backup-key-policy-v1", keyVersion: manifest.keyVersion,
      salt: salt.toString("hex"), verifier,
    }) + "\n", { flag: "wx", mode: 0o600 });
  }
  await verifyKeyPolicy(policyPath, values.BACKUP_ENCRYPTION_PASSPHRASE);
  const appEnvironment = await fs.readFile("/etc/npay/npay.env", "utf8");
  const databaseLine = /^DATABASE_URL=(.+)$/m.exec(appEnvironment)?.[1];
  if (!databaseLine) throw Error("Missing restored database connection");
  const appDatabaseUrl = new URL(JSON.parse(databaseLine));
  const databaseName = decodeURIComponent(appDatabaseUrl.pathname.replace(/^\/+/, ""));
  if (!/^[a-z_][a-z0-9_]*$/.test(databaseName)
      || decodeURIComponent(appDatabaseUrl.username) !== "npay") {
    throw Error("Unexpected restored database");
  }
  // The application uses a private local TCP password. The backup snapshot
  // deliberately connects as the npay OS user over a peer-authenticated socket.
  const peerDatabaseUrl = `postgresql:///${databaseName}?host=%2Fvar%2Frun%2Fpostgresql`;
  require("/opt/npay-backup/snapshot-db.cjs").connectionSettings(peerDatabaseUrl);
  await fs.writeFile("/etc/npay/backup.env",
    keys.map(key => `${key}=${JSON.stringify(values[key])}`).join("\n")
      + "\nDATABASE_URL=" + JSON.stringify(peerDatabaseUrl)
      + "\nNPAY_BACKUP_TLS_DOMAIN=stunlistedpro.net\n",
    { mode: 0o600 });
  await fs.copyFile(`${root}/recovery-config/etc/npay-backup/monitor.env`,
    "/etc/npay-backup/monitor.env");
  await fs.chmod("/etc/npay-backup/monitor.env", 0o600);
  const telegram = JSON.parse(await fs.readFile(
    `${root}/recovery-config/etc/npay-backup/telegram.json`));
  telegram.token = values.BACKUP_TELEGRAM_BOT_TOKEN;
  if (!/^-\d+$/.test(telegram.chatId)) throw Error("Invalid existing alert room");
  await fs.writeFile("/etc/npay-backup/telegram.json", JSON.stringify(telegram) + "\n",
    { mode: 0o600 });
  const meta = await fetch("https://api.github.com/meta",
    { signal: AbortSignal.timeout(15000) }).then(r => {
    if (!r.ok) throw Error("Cannot obtain GitHub public host keys");
    return r.json();
  });
  if (!Array.isArray(meta.ssh_keys) || !meta.ssh_keys.some(k => k.startsWith("ssh-ed25519 "))) {
    throw Error("Missing GitHub host identity");
  }
  await fs.writeFile("/etc/npay-backup/github_known_hosts",
    meta.ssh_keys.map(key => `github.com ${key}`).join("\n") + "\n", { mode: 0o600 });
  const dedicated = "/etc/npay-backup/github-donkibisang-backup-ed25519";
  try { await fs.access(dedicated); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fs.rename("/etc/npay-backup/github_ssh_key", dedicated);
    await fs.rename("/etc/npay-backup/github_ssh_key.pub", dedicated + ".pub");
  }
  await fs.chmod(dedicated, 0o600);
  console.log(JSON.stringify({
    encryptionKeyContinuity: true, r2CredentialsInstalled: true,
    priorMonitorIdentityPreserved: true, directTelegramConfigRestored: true,
    githubDedicatedKeyPrepared: true,
  }));
}
main().catch(() => {
  console.error("Backup credential bootstrap failed; details intentionally redacted.");
  process.exitCode = 1;
});
