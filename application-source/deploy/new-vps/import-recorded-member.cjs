// Receive the operator-authorized record on stdin; keep PII out of source.
// Inserts one member and one completed deposit atomically. No seed/reset/restore.
const { Pool } = require("pg");
const bcrypt = require("bcrypt");
const { createCipheriv, createDecipheriv, hkdfSync, randomBytes } = require("node:crypto");
const { userInfo } = require("node:os");

const IV_BYTES = 12;
const TAG_BYTES = 16;

function encryptionKey(sessionSecret) {
  if (typeof sessionSecret !== "string" || !sessionSecret.trim()) {
    throw new Error("SESSION_SECRET_REQUIRED");
  }
  return Buffer.from(hkdfSync(
    "sha256",
    Buffer.from(sessionSecret, "utf8"),
    Buffer.from("securities-plus/password-escrow/v1", "utf8"),
    Buffer.from("users.plain_password AES-256-GCM key", "utf8"),
    32,
  ));
}

function usernameAad(username) {
  if (typeof username !== "string" || !username) throw new Error("USERNAME_REQUIRED");
  return Buffer.from(`users.plain_password:v1:username:${username}`, "utf8");
}

function encryptPasswordEscrow(plaintext, username, sessionSecret = process.env.SESSION_SECRET) {
  if (typeof plaintext !== "string" || !plaintext) throw new Error("PASSWORD_REQUIRED");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(sessionSecret), iv);
  cipher.setAAD(usernameAad(username));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `escrow:v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function decryptPasswordEscrow(envelope, username, sessionSecret = process.env.SESSION_SECRET) {
  const match = /^escrow:v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(envelope);
  if (!match || match[0] !== envelope) throw new Error("MALFORMED_PASSWORD_ESCROW");
  const decode = (value) => {
    if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("MALFORMED_PASSWORD_ESCROW");
    const decoded = Buffer.from(value, "base64url");
    if (decoded.toString("base64url") !== value) throw new Error("MALFORMED_PASSWORD_ESCROW");
    return decoded;
  };
  const iv = decode(match[1]);
  const tag = decode(match[2]);
  const ciphertext = decode(match[3]);
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
    throw new Error("MALFORMED_PASSWORD_ESCROW");
  }
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(sessionSecret), iv);
  decipher.setAAD(usernameAad(username));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

async function main() {
  if (userInfo().username !== "npay") throw new Error("RUN_AS_NPAY_REQUIRED");
  if (new Date("2026-01-01T00:00:00Z").getTimezoneOffset() !== 0) {
    throw new Error("VERIFY_UTC_DATABASE_RUNTIME_BEFORE_IMPORT");
  }
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const record = JSON.parse(input);
  input = "";
  for (const field of ["fullName", "birthDate", "bank", "accountNumber",
    "accountHolder", "stockName", "tradedAt"]) {
    if (typeof record[field] !== "string" || !record[field].trim()) {
      throw new Error("INCOMPLETE_SOURCE_RECORD");
    }
  }
  if (!Number.isSafeInteger(record.quantity) || record.quantity <= 0 ||
      !Number.isSafeInteger(record.pricePerShare) || record.pricePerShare <= 0 ||
      !Number.isSafeInteger(record.quantity * record.pricePerShare)) {
    throw new Error("INVALID_SOURCE_AMOUNTS");
  }
  if (!/\+09:00$/.test(record.tradedAt)) throw new Error("EXPLICIT_KOREAN_OFFSET_REQUIRED");
  const instant = new Date(record.tradedAt);
  if (!Number.isFinite(instant.getTime())) throw new Error("INVALID_TRADE_DATE");

  const username = `u${randomBytes(7).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const sessionSecret = process.env.SESSION_SECRET;
  if (typeof sessionSecret !== "string" || !sessionSecret.trim()) {
    throw new Error("SESSION_SECRET_REQUIRED");
  }
  const hash = await bcrypt.hash(password, 12);
  const plainPassword = encryptPasswordEscrow(password, username, sessionSecret);
  const pool = new Pool({
    connectionString: "postgresql://npay@localhost/npay?host=/var/run/postgresql",
  });
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      ["npay-authorized-recorded-member-import"],
    );
    const matches = await client.query(
      `SELECT id FROM users
       WHERE (full_name = $1 AND birth_date = $2)
          OR (bank = $3 AND account_number = $4)`,
      [record.fullName, record.birthDate, record.bank, record.accountNumber],
    );
    if (matches.rowCount) throw new Error("POSSIBLE_EXISTING_MEMBER_NOT_CHANGED");
    const user = await client.query(
      `INSERT INTO users
         (username, password, plain_password, full_name, birth_date, bank, account_number,
          account_holder, site_group, is_admin, is_approved, deposit_balance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, true, 0)
       RETURNING id`,
      [username, hash, plainPassword, record.fullName, record.birthDate, record.bank,
        record.accountNumber, record.accountHolder, "unlistedpro.net"],
    );
    const transaction = await client.query(
      `INSERT INTO stock_transactions
         (user_id, type, category, stock_name, quantity, price_per_share,
          hidden, created_at)
       VALUES ($1, 'in', '일반', $2, $3, $4, false, $5::timestamp)
       RETURNING created_at`,
      [user.rows[0].id, record.stockName, record.quantity, record.pricePerShare,
        instant.toISOString()],
    );
    if (transaction.rows[0].created_at.toISOString() !== instant.toISOString()) {
      throw new Error("TRADE_TIMESTAMP_CONVENTION_MISMATCH");
    }
    await client.query("COMMIT");
    committed = true;
    // These are newly generated member credentials, explicitly requested by the
    // operator. No environment secrets, PII, password hashes or cookies printed.
    console.log(JSON.stringify({ username, password, committed: true, tradeInstant: instant.toISOString() }));

    const login = await fetch("https://unlistedpro.net/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(20000),
    });
    if (login.status !== 200) throw new Error("IMPORTED_MEMBER_LOGIN_CHECK_FAILED");
    const session = login.headers.getSetCookie().find((v) => v.startsWith("connect.sid="));
    if (!session) throw new Error("MEMBER_SESSION_COOKIE_MISSING");
    const cookie = session.split(";")[0];
    try {
      const loginData = await login.json();
      const authenticated = await fetch("https://unlistedpro.net/api/auth/me", {
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
      if (authenticated.status !== 200) throw new Error("AUTHENTICATED_MEMBER_CHECK_FAILED");
      const profileData = await authenticated.json();
      for (const profile of [loginData.user, profileData.user]) {
        if (profile?.id !== user.rows[0].id || profile.isAdmin || !profile.isApproved) {
          throw new Error("MEMBER_ID_OR_APPROVAL_MISMATCH");
        }
        for (const field of ["fullName", "birthDate", "bank", "accountNumber", "accountHolder"]) {
          if (profile[field] !== record[field]) throw new Error("MEMBER_PROFILE_MISMATCH");
        }
        if (Number(profile.depositBalance) !== 0 || profile.phone !== "" ||
            profile.email !== "" || "password" in profile || "plainPassword" in profile) {
          throw new Error("MEMBER_CREDENTIAL_OR_UNKNOWN_FIELDS_CHECK_FAILED");
        }
      }
      const response = await fetch("https://unlistedpro.net/api/transactions/my", {
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
      const rows = await response.json();
      if (response.status !== 200 || !Array.isArray(rows) || rows.length !== 1) {
        throw new Error("MEMBER_TRANSACTION_COUNT_MISMATCH");
      }
      const tx = rows[0];
      if (tx.type !== "in" || tx.category !== "일반" || tx.stockName !== record.stockName ||
          tx.quantity !== record.quantity || tx.pricePerShare !== record.pricePerShare ||
          new Date(tx.createdAt).toISOString() !== instant.toISOString()) {
        throw new Error("MEMBER_TRANSACTION_CONTENT_MISMATCH");
      }
    } finally {
      const logout = await fetch("https://unlistedpro.net/api/auth/logout", {
        method: "POST",
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
      if (logout.status !== 200) throw new Error("VERIFICATION_SESSION_LOGOUT_FAILED");
    }
    console.log("PASS: real member login, profile, single deposit, historical instant and logout verified.");
  } catch (error) {
    if (!committed) await client.query("ROLLBACK");
    else console.error("Record is committed; troubleshoot verification without rerunning the import.");
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

module.exports = { encryptPasswordEscrow, decryptPasswordEscrow };

if (require.main === module) {
  main().catch((error) => {
    console.error("Recorded-member import stopped:", error.code || error.message);
    process.exitCode = 1;
  });
}