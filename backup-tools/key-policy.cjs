"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs/promises");

const FORMAT = "npay-backup-key-policy-v1";
const VERIFIER_SUFFIX = Buffer.from("npay-backup-key-verifier-v1", "utf8");
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function policyError(message) {
  const error = new Error(message);
  error.safeToReport = true;
  return error;
}

function deriveVerifier(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, 32, SCRYPT_OPTIONS, (error, key) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        resolve(
          crypto
            .createHash("sha256")
            .update(Buffer.concat([key, VERIFIER_SUFFIX]))
            .digest(),
        );
      } finally {
        key.fill(0);
      }
    });
  });
}

async function verifyKeyPolicy(policyPath, passphrase, { ownerUid = 0 } = {}) {
  let handle;
  let policy;
  try {
    const stat = await fs.lstat(policyPath);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.uid !== ownerUid ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > 4096
    ) {
      throw policyError("pinned backup key policy is missing or insecure");
    }
    handle = await fs.open(policyPath, "r");
    policy = JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error?.safeToReport) throw error;
    throw policyError("pinned backup key policy is missing or invalid");
  } finally {
    await handle?.close().catch(() => {});
  }

  if (
    !policy ||
    Object.keys(policy).sort().join(",") !== "format,keyVersion,salt,verifier" ||
    policy.format !== FORMAT ||
    typeof policy.keyVersion !== "string" ||
    !UUID_PATTERN.test(policy.keyVersion) ||
    typeof policy.salt !== "string" ||
    !/^[0-9a-f]{32}$/i.test(policy.salt) ||
    typeof policy.verifier !== "string" ||
    !/^[0-9a-f]{64}$/i.test(policy.verifier)
  ) {
    throw policyError("pinned backup key policy has an invalid format");
  }

  let actualVerifier;
  const salt = Buffer.from(policy.salt, "hex");
  try {
    actualVerifier = await deriveVerifier(passphrase, salt);
  } catch {
    throw policyError("pinned backup key policy verification failed");
  } finally {
    salt.fill(0);
  }
  const expectedVerifier = Buffer.from(policy.verifier, "hex");
  const matches =
    expectedVerifier.length === actualVerifier.length &&
    crypto.timingSafeEqual(expectedVerifier, actualVerifier);
  actualVerifier.fill(0);
  expectedVerifier.fill(0);
  if (!matches) throw policyError("backup passphrase does not match the pinned key policy");

  return { keyVersion: policy.keyVersion };
}

module.exports = { FORMAT, verifyKeyPolicy };