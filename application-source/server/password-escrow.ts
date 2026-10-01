import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import bcrypt from "bcrypt";

const ENVELOPE_VERSION = "escrow:v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function getEncryptionKey(sessionSecret: string | undefined): Buffer {
  if (!sessionSecret?.trim()) {
    throw new Error("SESSION_SECRET is required to store password escrow data");
  }
  return Buffer.from(hkdfSync(
    "sha256",
    Buffer.from(sessionSecret, "utf8"),
    Buffer.from("securities-plus/password-escrow/v1", "utf8"),
    Buffer.from("users.plain_password AES-256-GCM key", "utf8"),
    32,
  ));
}

function getUsernameAad(username: string): Buffer {
  if (!username) throw new Error("A username is required for password escrow");
  return Buffer.from(`users.plain_password:v1:username:${username}`, "utf8");
}

function encodeBase64Url(value: Buffer): string {
  return value.toString("base64url");
}

function decodeBase64Url(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Malformed password escrow envelope");
  }
  const decoded = Buffer.from(value, "base64url");
  if (encodeBase64Url(decoded) !== value) {
    throw new Error("Malformed password escrow envelope");
  }
  return decoded;
}

export function isPasswordEscrowEnvelope(value: string): boolean {
  // Treat damaged or future-version markers as encrypted data too, so they
  // can never fall through to the verified-legacy plaintext branch.
  return value.startsWith("escrow");
}

export function encryptPasswordEscrow(
  plaintext: string,
  username: string,
  sessionSecret: string | undefined = process.env.SESSION_SECRET,
): string {
  if (typeof plaintext !== "string" || plaintext.length === 0) {
    throw new Error("A non-empty password is required for escrow");
  }
  const key = getEncryptionKey(sessionSecret);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(getUsernameAad(username));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENVELOPE_VERSION}.${encodeBase64Url(iv)}.${encodeBase64Url(tag)}.${encodeBase64Url(ciphertext)}`;
}

export function decryptPasswordEscrow(
  envelope: string,
  username: string,
  sessionSecret: string | undefined = process.env.SESSION_SECRET,
): string {
  const match = /^escrow:v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(envelope);
  if (!match || match[0] !== envelope) throw new Error("Malformed or unsupported password escrow envelope");

  const iv = decodeBase64Url(match[1]);
  const tag = decodeBase64Url(match[2]);
  const ciphertext = decodeBase64Url(match[3]);
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
    throw new Error("Malformed password escrow envelope");
  }

  const key = getEncryptionKey(sessionSecret);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(getUsernameAad(username));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function revealMemberPassword(
  member: { username: string; password: string; plainPassword: string },
  sessionSecret: string | undefined = process.env.SESSION_SECRET,
): Promise<string | null> {
  const stored = member.plainPassword;
  if (!stored) return null;
  if (isPasswordEscrowEnvelope(stored)) {
    return decryptPasswordEscrow(stored, member.username, sessionSecret);
  }

  // Legacy plaintext is only usable when it is independently confirmed to be
  // the password represented by the current bcrypt login hash.
  return await bcrypt.compare(stored, member.password) ? stored : null;
}