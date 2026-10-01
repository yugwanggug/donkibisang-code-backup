// Run as the npay OS account. Receive { password } on stdin, never in argv.
// Creates only the requested admin; never replaces or promotes existing users.
const { Pool } = require("pg");
const bcrypt = require("bcrypt");
const { userInfo } = require("node:os");

async function main() {
  if (userInfo().username !== "npay") throw new Error("RUN_AS_NPAY_REQUIRED");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const { password } = JSON.parse(input);
  input = "";
  if (typeof password !== "string" || password.length < 6 ||
      Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("PASSWORD_MUST_BE_AT_LEAST_6_CHARACTERS_AND_AT_MOST_72_BYTES");
  }

  const pool = new Pool({
    connectionString: "postgresql://npay@localhost/npay?host=/var/run/postgresql",
  });
  try {
    const existing = await pool.query(
      "SELECT is_admin, password FROM users WHERE lower(username) = $1",
      ["admin"],
    );
    if (existing.rows.length) {
      if (existing.rows.length !== 1 || !existing.rows[0].is_admin ||
          !await bcrypt.compare(password, existing.rows[0].password)) {
        throw new Error("EXISTING_ACCOUNT_NOT_CHANGED");
      }
      console.log("Existing administrator matches; no account changes made.");
    } else {
      const hash = await bcrypt.hash(password, 12);
      const inserted = await pool.query(
        `INSERT INTO users
          (username, password, full_name, account_number, account_holder,
           bank, is_admin, is_approved, site_group)
         VALUES ($1, $2, $3, '', '', '', true, true, $4)
         ON CONFLICT (username) DO NOTHING RETURNING is_admin`,
        ["admin", hash, "관리자", "unlistedpro.net"],
      );
      if (inserted.rowCount !== 1) throw new Error("EXISTING_ACCOUNT_NOT_CHANGED");
      console.log("Administrator admin created; password stored only as a hash.");
    }

    const origin = "https://unlistedpro.net";
    const login = await fetch(`${origin}/api/auth/admin-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password }),
      signal: AbortSignal.timeout(20000),
    });
    if (login.status !== 200) throw new Error("PUBLIC_ADMIN_LOGIN_FAILED");
    const loginData = await login.json();
    if (!loginData.user?.isAdmin || "password" in loginData.user ||
        "plainPassword" in loginData.user) {
      throw new Error("PUBLIC_ADMIN_RESPONSE_INVALID");
    }
    const sessionHeader = login.headers.getSetCookie()
      .find((header) => header.startsWith("connect.sid="));
    if (!sessionHeader) throw new Error("SECURE_SESSION_COOKIE_MISSING");
    const cookie = sessionHeader.split(";")[0];
    try {
      const authenticated = await fetch(`${origin}/api/auth/admin-me`, {
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
      const data = await authenticated.json();
      if (authenticated.status !== 200 || !data.user?.isAdmin) {
        throw new Error("AUTHENTICATED_ADMIN_CHECK_FAILED");
      }
      console.log("PASS: public HTTPS administrator login and session verified.");
    } finally {
      await fetch(`${origin}/api/auth/admin-logout`, {
        method: "POST",
        headers: { Cookie: cookie },
        signal: AbortSignal.timeout(20000),
      });
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  // Do not log input, SQL parameters, hashes, response bodies or cookies.
  console.error("Administrator setup stopped:", error.code || error.message);
  process.exitCode = 1;
});