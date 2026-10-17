"use strict";

// Root-only recovery bootstrap. Secrets enter through stdin, never arguments.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createS3Client } = require("./s3.cjs");
const { decryptFile } = require("./crypto.cjs");
const { DEFAULT_ENDPOINT, DEFAULT_BUCKET, inventoryCriticalFiles } = require("./run.cjs");
const { verifyKeyPolicy } = require("./key-policy.cjs");
let phase = "input";

async function main() {
  if (process.getuid() !== 0) throw new Error("Root required");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const values = JSON.parse(input);
  const names = ["BACKUP_ENCRYPTION_PASSPHRASE", "R2_BACKUP_ACCESS_KEY_ID", "R2_BACKUP_SECRET_ACCESS_KEY"];
  for (const key of names) {
    if (typeof values[key] !== "string" || !values[key] || /[\r\n\0]/.test(values[key])) {
      throw new Error("Missing or unsupported secret input");
    }
  }
  for (const directory of ["/var/lib/npay-backup", "/var/lib/npay-backup/work",
    "/var/lib/npay-backup/reports"]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
  }
  await fs.mkdir("/etc/npay-backup", { recursive: true, mode: 0o700 });
  const work = await fs.mkdtemp("/var/lib/npay-backup/work/identity-");
  try {
    const client = createS3Client({
      endpoint: DEFAULT_ENDPOINT, bucket: DEFAULT_BUCKET,
      accessKeyId: values.R2_BACKUP_ACCESS_KEY_ID,
      secretAccessKey: values.R2_BACKUP_SECRET_ACCESS_KEY, timeoutMs: 300000,
    });
    const encrypted = path.join(work, "previous.npaybk");
    const archive = path.join(work, "previous.tar.gz");
    phase = "download-prior-archive";
    await client.downloadFile(
      "npay/archives/20261014T150000Z_32be14ef-9bc0-4593-ae55-aafe2a82c25c.npaybk", encrypted);
    phase = "authenticate-prior-archive";
    await decryptFile({
      inputPath: encrypted, outputPath: archive,
      passphrase: values.BACKUP_ENCRYPTION_PASSPHRASE,
    });
    if (values.diagnostic === true) {
      const summary = execFileSync("/usr/bin/python3", ["-c", `
import tarfile, json, sys
try:
    roots=set(); metadata=[]
    with tarfile.open(sys.argv[1], "r|*") as archive:
        for member in archive:
            roots.add(member.name.split("/")[0])
            if member.name.endswith(("/manifest.json", "/monitor.env")):
                metadata.append({"path":member.name,"regular":member.isfile(),"size":member.size})
    print(json.dumps({"roots":sorted(roots),"metadata":metadata[:20]}))
except Exception as error:
    print(json.dumps({"archiveReadError":type(error).__name__}))
`, archive], { stdio: ["ignore", "pipe", "ignore"] });
      console.log(summary.toString());
      return;
    }
    // Read only these two authenticated regular members. Never extract the
    // historical application's trees, symlinks, database or executable files.
    phase = "read-prior-metadata";
    const selected = JSON.parse(execFileSync("/usr/bin/python3", ["-c", `
import tarfile, json, base64, sys
wanted = {"npay-backup/manifest.json", "npay-backup/recovery-config/etc/npay-backup/monitor.env"}
found = {}
with tarfile.open(sys.argv[1], "r|*") as archive:
    for count, member in enumerate(archive):
        if count > 500000: raise ValueError("Archive member limit exceeded")
        name = member.name.removeprefix("./")
        if name not in wanted: continue
        limit = 16*1024*1024 if name.endswith("/manifest.json") else 16*1024
        if name in found or not member.isfile() or member.size > limit:
            raise ValueError("Invalid recovery metadata member")
        found[name] = base64.b64encode(archive.extractfile(member).read()).decode("ascii")
if set(found) != wanted: raise ValueError("Missing recovery metadata")
print(json.dumps(found))
`, archive], { maxBuffer: 24 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }));
    const read = (name) => Buffer.from(selected[`npay-backup/${name}`], "base64");
    phase = "read-prior-identity";
    const manifest = JSON.parse(read("manifest.json"));
    if (manifest.format !== "npay-backup-bundle-v1"
        || !/^[a-f0-9-]{36}$/i.test(manifest.keyVersion)) throw new Error("Invalid prior key identity");
    phase = "verify-source-build-correspondence";
    const oldDist = manifest.criticalFiles.filter(entry => entry.path.startsWith("application/dist/"))
      .map(({ path, type, sha256 }) => ({ path: path.replace(/^application\//, ""), type, sha256 }));
    const liveDist = (await inventoryCriticalFiles("/opt/npay/current/application", ["dist"]))
      .map(({ path, type, sha256 }) => ({ path, type, sha256 }));
    const sort = list => list.sort((a,b) => a.path.localeCompare(b.path));
    if (!oldDist.length || JSON.stringify(sort(oldDist)) !== JSON.stringify(sort(liveDist))) {
      throw new Error("Prior source cannot be associated with the operating build");
    }
    phase = "recover-build-matched-source";
    await fs.mkdir("/opt/npay-backup-source", { mode: 0o700 });
    const sourceStage = await fs.mkdtemp("/opt/npay-backup-source/stage-");
    try {
      execFileSync("/usr/bin/python3", ["-c", `
import tarfile, sys, os, pathlib, hashlib, json
root=pathlib.Path(sys.argv[2]); count=0
with tarfile.open(sys.argv[1], "r|*") as archive:
    for member in archive:
        name=member.name.removeprefix("./")
        prefix="npay-backup/application/source/"
        if not name.startswith(prefix): continue
        relative=pathlib.PurePosixPath(name[len(prefix):])
        if relative.is_absolute() or ".." in relative.parts: raise ValueError("Unsafe source path")
        destination=root.joinpath(*relative.parts)
        if member.isdir(): destination.mkdir(parents=True,exist_ok=True); continue
        if not member.isfile(): raise ValueError("Unsupported source member")
        destination.parent.mkdir(parents=True,exist_ok=True)
        with open(destination,"xb") as out, archive.extractfile(member) as inp:
            import shutil
            shutil.copyfileobj(inp,out)
        os.chmod(destination,member.mode & 0o777)
        count+=1
if not count: raise ValueError("Source tree is empty")
`, archive, sourceStage], { stdio: ["ignore", "ignore", "ignore"] });
      const current = "/opt/npay-backup-source/current";
      try { await fs.lstat(current); throw new Error("Source baseline already exists"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      await fs.rename(sourceStage, current);
    } finally { await fs.rm(sourceStage, { recursive: true, force: true }); }
    phase = "recover-monitor";
    const monitor = read("recovery-config/etc/npay-backup/monitor.env");
    if (!/^BACKUP_MONITOR_URL=https:\/\//m.test(monitor.toString())
        || !/^BACKUP_MONITOR_REPORT_SECRET=[a-f0-9]{64}$/m.test(monitor.toString())) {
      throw new Error("Prior monitor configuration invalid");
    }
    const monitorFile = "/etc/npay-backup/monitor.env";
    try {
      if (!(await fs.readFile(monitorFile)).equals(monitor)) throw new Error("Existing monitor identity differs");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await fs.writeFile(monitorFile, monitor, { mode: 0o600, flag: "wx" });
    }
    phase = "pin-key-policy";
    const policyFile = "/var/lib/npay-backup/key-policy.json";
    try {
      await verifyKeyPolicy(policyFile, values.BACKUP_ENCRYPTION_PASSPHRASE);
    } catch (error) {
      try { await fs.lstat(policyFile); throw error; } catch (statError) {
        if (statError.code !== "ENOENT") throw statError;
      }
      const salt = crypto.randomBytes(16);
      const key = crypto.scryptSync(values.BACKUP_ENCRYPTION_PASSPHRASE, salt, 32,
        { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
      const verifier = crypto.createHash("sha256")
        .update(Buffer.concat([key, Buffer.from("npay-backup-key-verifier-v1")])).digest("hex");
      key.fill(0);
      await fs.writeFile(policyFile, JSON.stringify({
        format: "npay-backup-key-policy-v1", keyVersion: manifest.keyVersion,
        salt: salt.toString("hex"), verifier,
      }) + "\n", { flag: "wx", mode: 0o600 });
      await verifyKeyPolicy(policyFile, values.BACKUP_ENCRYPTION_PASSPHRASE);
    }
    phase = "install-credentials";
    const env = names.map(key => `${key}=${JSON.stringify(values[key])}`).join("\n") + "\n";
    await fs.writeFile("/etc/npay/backup.env", env, { mode: 0o600 });
    await fs.chmod("/etc/npay/backup.env", 0o600);
    console.log(JSON.stringify({
      priorArchiveAuthenticated: true, priorMonitorRecovered: true,
      priorEncryptionKeyPreserved: true, backupCredentialsInstalled: true,
    }));
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
main().catch((error) => {
  const allowed = ["S3BackupError", "BackupCryptoError"];
  console.error(JSON.stringify({
    failedPhase: phase, errorType: allowed.includes(error.name) ? error.name : "RecoveryError",
    httpStatus: Number.isInteger(error.status) ? error.status : undefined,
  }));
  process.exitCode = 1;
});
