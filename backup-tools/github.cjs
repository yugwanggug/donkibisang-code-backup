"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { acquireLock, runChild } = require("./run.cjs");
const layout = require("./layout.cjs");

const REPOSITORY = "yugwanggug/donkibisang-code-backup";
const REMOTE_URL = `git@github.com:${REPOSITORY}.git`;
const BRANCH = "vps-backup";
const REDACTION_LOG = "BACKUP_REDACTIONS.md";
const DEFAULT_PATHS = Object.freeze({
  appRoot: layout.sourceRoot,
  backupToolsRoot: "/opt/npay-backup",
  stateDir: "/var/lib/npay-backup/github",
  sshKey: "/etc/npay-backup/github-donkibisang-backup-ed25519",
  knownHosts: "/etc/npay-backup/github_known_hosts",
  git: "/usr/bin/git",
  ssh: "/usr/bin/ssh",
  flock: "/usr/bin/flock",
});

const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".aws",
  ".cache",
  ".gnupg",
  ".next",
  ".ssh",
  ".turbo",
  "backups",
  "coverage",
  "data",
  "database",
  "datasets",
  "db",
  "dist",
  "log",
  "logs",
  "node_modules",
  "tmp",
  "temp",
  "uploads",
]);
const FORBIDDEN_EXTENSIONS =
  /\.(?:backup|bak|db|dump|log|mdb|npaybk|rdb|sql|sqlite(?:3)?(?:-wal|-shm)?|tar(?:\.gz)?|tgz|gz|bz2|xz|zip|rar|7z|csv|pdf|xls|xlsx|txt)$/i;
const STATIC_ASSET_EXTENSIONS =
  /\.(?:avif|bmp|eot|gif|ico|jpe?g|otf|png|svg|ttf|webp|woff2?)$/i;
const APPROVED_SOURCE_EXTENSIONS =
  /\.(?:cjs|css|html|js|jsx|md|mdx|mjs|scss|service|sh|svelte|timer|toml|ts|tsx|vue|conf)$/i;
const APPROVED_APP_DIRECTORIES = new Set([
  "client",
  "deploy",
  "script",
  "scripts",
  "server",
  "shared",
  "tests",
]);
const APPROVED_ROOT_FILES = new Set([
  "components.json",
  "package-lock.json",
  "package.json",
  "readme.md",
  "replit.md",
  "tsconfig.json",
]);
const HIGH_CONFIDENCE_SECRET_PATTERNS = [
  { ruleId: "private-key-pem", pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\s*(?:\\n|\r?\n)[A-Za-z0-9+/=]{24,}/g },
  { ruleId: "github-token", pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { ruleId: "github-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { ruleId: "telegram-bot-token", pattern: /\b\d{7,12}:[A-Za-z0-9_-]{30,}\b/ },
  { ruleId: "slack-token", pattern: /\bxox(?:b|p|a|r|s)-[A-Za-z0-9-]{20,}\b/ },
  { ruleId: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { ruleId: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { ruleId: "stripe-live-key", pattern: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { ruleId: "package-registry-token", pattern: /\b(?:npm_[A-Za-z0-9]{36,}|pypi-[A-Za-z0-9_-]{50,})\b/ },
  { ruleId: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];
const AUTHORIZATION_HEADER =
  /\b(?:proxy-)?authorization\s*:\s*(?:bearer|basic)\s+([A-Za-z0-9._~+/-]{16,}={0,2})/gi;
const DATABASE_URL_PASSWORD =
  /\b(?:postgres(?:ql)?|mysql(?:\+[^:/?#]+)?|mariadb|mongodb(?:\+srv)?|rediss?|cockroachdb|mssql):\/\/([^:@/?#'"\s`]*):([^@/?#'"\s`]+)@([^/?#'"\s`]+)/gi;
const DATABASE_QUERY_PASSWORD =
  /\b(?:postgres(?:ql)?|mysql(?:\+[^:/?#]+)?|mariadb|mongodb(?:\+srv)?|rediss?|cockroachdb|mssql):\/\/[^\s"'`]*[?&](?:password|passwd|pwd)=([^&#\s"'`]+)/gi;
const TEXT_FILE_SIZE_LIMIT = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

function redactionManifest(entries) {
  const unique = new Map();
  for (const entry of entries) {
    unique.set(
      JSON.stringify([entry.relativeFile, entry.line, entry.ruleId]),
      entry,
    );
  }
  const records = [...unique.values()].sort(
    (left, right) =>
      left.relativeFile.localeCompare(right.relativeFile) ||
      left.line - right.line ||
      left.ruleId.localeCompare(right.ruleId),
  );
  const lines = [
    "# GitHub Export Redactions",
    "",
    "This report lists source locations and scanner rules only. It contains no credential values or hashes.",
    "",
    "Sensitive values detected in the application-source copy are masked before Git staging. The exact operating source/build and credentials remain in encrypted R2. Do not use this GitHub copy as a standalone production rebuild; preserving the operating R2 state takes priority.",
    "",
    records.length === 0 ? "No source redactions were required." : "## Redacted source locations",
    "",
    ...records.map(
      (entry) =>
        `- \`${entry.relativeFile}:${entry.line}\` — \`${entry.ruleId}\``,
    ),
    "",
  ];
  return lines.join("\n");
}

function safeMessage(message) {
  const error = new Error(message);
  error.safeToReport = true;
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason?.safeToReport
      ? signal.reason
      : safeMessage("GitHub backup was cancelled");
  }
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function validateRelativePath(relative) {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).some((part) => !part || part === "." || part === "..")
  ) {
    throw safeMessage("a source path is not safe to export");
  }
}

function excludedName(name, relative, sourceKind) {
  const lower = name.toLowerCase();
  if (
    EXCLUDED_DIRECTORIES.has(lower) ||
    lower === "backup.env" ||
    lower === "npay.env" ||
    lower === "key-policy.json" ||
    lower === "last-success.json" ||
    lower === "backup.lock" ||
    lower === "github_known_hosts" ||
    lower === ".npmrc" ||
    lower === ".pypirc" ||
    lower === ".netrc" ||
    lower === ".git-credentials" ||
    lower.startsWith(".env") ||
    lower.endsWith(".env") ||
    lower.includes(".env.") ||
    /(?:^|[._-])(?:secret|secrets|credential|credentials)(?:[._-]|$)/i.test(name) ||
    /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|[._-])/i.test(name) ||
    /\.(?:pem|key|p12|pfx|p7b|p7c|p8|jks|keystore)$/i.test(name) ||
    FORBIDDEN_EXTENSIONS.test(name)
  ) {
    return true;
  }
  return false;
}

function isAppPathAllowed(relative, isDirectory, references = new Set()) {
  if (!relative) return true;
  const normalized = relative.split(path.sep).join("/");
  const parts = normalized.split("/");
  if (parts.some((part) => excludedName(part, normalized, "app"))) return false;
  const top = parts[0].toLowerCase();
  if (top === "attached_assets") {
    if (isDirectory) return true;
    return STATIC_ASSET_EXTENSIONS.test(normalized) && isReferencedAsset(normalized, references);
  }
  if (parts.length === 1) {
    if (isDirectory) return APPROVED_APP_DIRECTORIES.has(top);
    const lower = parts[0].toLowerCase();
    return (
      APPROVED_ROOT_FILES.has(lower) ||
      /^(?:astro|babel|drizzle|esbuild|eslint|jest|next|nuxt|playwright|postcss|prettier|rollup|storybook|svelte|tailwind|tsup|vite|vitest|webpack)\.config\.(?:cjs|mjs|js|ts)$/i.test(
        parts[0],
      )
    );
  }
  return APPROVED_APP_DIRECTORIES.has(top) && (isDirectory || APPROVED_SOURCE_EXTENSIONS.test(parts.at(-1)));
}

function isToolPathAllowed(relative, isDirectory) {
  if (!relative) return true;
  const parts = relative.split(path.sep);
  if (parts.some((part) => excludedName(part, relative, "tools"))) return false;
  return isDirectory || APPROVED_SOURCE_EXTENSIONS.test(parts.at(-1));
}

function isAppSourceTreePath(relative) {
  if (!relative) return true;
  const normalized = relative.split(path.sep).join("/");
  const parts = normalized.split("/");
  if (parts.some((part) => excludedName(part, normalized, "app"))) return false;
  const top = parts[0].toLowerCase();
  if (top === "attached_assets") return true;
  if (parts.length === 1) {
    return APPROVED_APP_DIRECTORIES.has(top) || isAppPathAllowed(relative, false);
  }
  return APPROVED_APP_DIRECTORIES.has(top);
}

function isTextPath(relative, sourceKind) {
  if (sourceKind === "app" && relative.split("/").length === 1) {
    const lower = relative.toLowerCase();
    if (APPROVED_ROOT_FILES.has(lower) && lower.endsWith(".json")) return true;
  }
  if (sourceKind === "app" && relative.split("/")[0] === "attached_assets") {
    return /\.svg$/i.test(relative);
  }
  return APPROVED_SOURCE_EXTENSIONS.test(relative);
}

function isPlaceholderSecret(value) {
  const trimmed = value.trim();
  const payload = trimmed.replace(/^(?:gh[pousr]_|github_pat_|xox(?:b|p|a|r|s)-)/i, "");
  const botPayload = payload.includes(":") ? payload.slice(payload.indexOf(":") + 1) : payload;
  return (
    /^(?:synthetic|dummy|placeholder|example|sample|fake|demo[-_ ]|test(?:[-_ ]|$)|(?:none|null|undefined|nil|false|0|n\/a|token|pass(?:word)?|secret)(?:[-_ ]|$)|your[-_ ]|replace[-_ ]?me|change[-_ ]?me|todo|xxx+|redacted|<[^>]+>|\$\{[^}]+\}|process\.env\.|sk_test_|pk_test_)/i.test(
      trimmed,
    ) ||
    /^\[redacted(?::[^\]]*)?\]$/i.test(trimmed) ||
    /^(?:ABCDEFGHIJKLMNOPQRSTUVWXYZ|abcdefghijklmnopqrstuvwxyz)/.test(botPayload)
  );
}

const SENSITIVE_NAME_PARTS = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "credential",
  "credentials",
  "passphrase",
  "authorization",
]);
const SENSITIVE_LOCKFILE_KEYS = new Set([
  ...SENSITIVE_NAME_PARTS,
  "api-key",
  "apikey",
  "access-key",
  "access-key-id",
  "accesskey",
  "accesskeyid",
  "client-secret",
  "clientsecret",
  "private-key",
  "privatekey",
  "signing-key",
  "signingkey",
]);
const CREDENTIALS_MODE_VALUES = new Set(["omit", "same-origin", "include"]);
const SENSITIVE_COMPOUNDS = new Set([
  "api-key",
  "access-key",
  "client-secret",
  "private-key",
  "signing-key",
]);

function isSensitiveIdentifier(value, sourcePath) {
  const normalized = value.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  const words = normalized
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  if (path.posix.basename(sourcePath.split(path.sep).join("/")).toLowerCase() === "package-lock.json") {
    return SENSITIVE_LOCKFILE_KEYS.has(normalized.replaceAll("_", "-").toLowerCase());
  }
  return (
    words.some((word) => SENSITIVE_NAME_PARTS.has(word)) ||
    words.some((word, index) => SENSITIVE_COMPOUNDS.has(`${word}-${words[index + 1] || ""}`))
  );
}
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);
const REGEX_PREFIX_PUNCTUATION = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "==",
  "===",
  "!=",
  "!==",
  "!",
  "?",
  "=>",
  "&&",
  "||",
  "??",
  "+",
  "-",
  "*",
  "%",
  "&",
  "|",
  "^",
  "~",
  "<",
  ">",
]);

function decodeQuotedLiteral(raw) {
  return raw.replace(
    /\\(?:([\\'"`bnrtfv0])|x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|\r?\n)/gi,
    (_match, simple, hex, unicode, codePoint) => {
      if (simple) {
        return ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "0": "\0" })[
          simple
        ] ?? simple;
      }
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16));
      if (codePoint) return String.fromCodePoint(Number.parseInt(codePoint, 16));
      return "";
    },
  );
}

function tokenizeSource(text, sourceKind) {
  const tokens = [];
  let index = 0;
  let previous;
  const hashComments = /\.(?:cjs|css|html|md|mdx|scss|service|sh|timer|toml|conf)$/i.test(sourceKind);

  function push(type, value, start) {
    const token = { type, value, start, end: index };
    tokens.push(token);
    previous = token;
  }

  function canStartRegex() {
    if (!previous) return true;
    if (previous.type === "identifier" && REGEX_PREFIX_KEYWORDS.has(previous.value)) return true;
    return previous.type === "punctuation" && REGEX_PREFIX_PUNCTUATION.has(previous.value);
  }

  while (index < text.length) {
    const character = text[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "#" && hashComments) {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && text[index + 1] === "/") {
      index += 2;
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && text[index + 1] === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index += 1;
      index = Math.min(text.length, index + 2);
      continue;
    }
    if (character === "'" || character === '"') {
      const start = index;
      const quote = character;
      index += 1;
      const contentStart = index;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text[index] === quote) break;
        index += 1;
      }
      const raw = text.slice(contentStart, index);
      if (index < text.length) index += 1;
      push("string", decodeQuotedLiteral(raw), start);
      continue;
    }
    if (character === "`") {
      const start = index;
      index += 1;
      const contentStart = index;
      let interpolated = false;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text[index] === "$" && text[index + 1] === "{") interpolated = true;
        if (text[index] === "`") break;
        index += 1;
      }
      const raw = text.slice(contentStart, index);
      if (index < text.length) index += 1;
      push(interpolated ? "template" : "string", interpolated ? "" : decodeQuotedLiteral(raw), start);
      continue;
    }
    if (character === "/" && canStartRegex()) {
      const start = index++;
      let inCharacterClass = false;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text[index] === "[") inCharacterClass = true;
        else if (text[index] === "]") inCharacterClass = false;
        else if (text[index] === "/" && !inCharacterClass) {
          index += 1;
          while (/[a-z]/i.test(text[index] || "")) index += 1;
          break;
        } else if (text[index] === "\n") {
          break;
        }
        index += 1;
      }
      push("regex", "", start);
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      const start = index++;
      while (/[A-Za-z0-9_$]/.test(text[index] || "")) index += 1;
      push("identifier", text.slice(start, index), start);
      continue;
    }
    const start = index;
    const operator = ["===", "!==", "=>", "==", "!=", "++", "--", "?.", "&&", "||", "??", "**", "<=", ">="]
      .find((candidate) => text.startsWith(candidate, index));
    index += operator?.length || 1;
    push("punctuation", operator || character, start);
  }
  return tokens;
}

function sensitiveLiteralAssignments(text, sourceKind) {
  const tokens = tokenizeSource(text, sourceKind);
  const values = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const key = tokens[index];
    if (
      (key.type !== "identifier" && key.type !== "string") ||
      !isSensitiveIdentifier(key.value, sourceKind)
    ) {
      continue;
    }
    const next = tokens[index + 1];
    const value = tokens[index + 2];
    if (next?.value === "=" && value?.type === "string") {
      if (
        key.value.toLowerCase() === "credentials" &&
        CREDENTIALS_MODE_VALUES.has(value.value.toLowerCase())
      ) {
        continue;
      }
      values.push({ value: value.value, offset: value.start, end: value.end });
      continue;
    }
    const previous = tokens[index - 1];
    if (
      next?.value === ":" &&
      value?.type === "string" &&
      (previous?.value === "{" || previous?.value === ",")
    ) {
      if (
        key.value.toLowerCase() === "credentials" &&
        CREDENTIALS_MODE_VALUES.has(value.value.toLowerCase())
      ) {
        continue;
      }
      values.push({ value: value.value, offset: value.start, end: value.end });
    }
  }
  return values;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function isDatabaseDemoUri(match) {
  const username = (match[1] || "").toLowerCase();
  const password = (match[2] || "").toLowerCase();
  const host = (match[3] || "").toLowerCase();
  const documentedUsername =
    username === "user" || username === "username" || isPlaceholderSecret(username);
  return (
    documentedUsername &&
    isPlaceholderSecret(password) &&
    /^localhost(?::\d+)?$/.test(host)
  );
}

function databaseUrlEnd(text, start, minimumEnd) {
  let end = minimumEnd;
  while (end < text.length && !/[\s'"`<>]/.test(text[end])) end += 1;
  while (end > start && /[.,;:!?)}\]]/.test(text[end - 1])) end -= 1;
  return end;
}

function scanSecretFindings(buffer, sourceKind, relativeFile) {
  const text = buffer.toString("latin1");
  const findings = [];
  const seen = new Set();
  function add(ruleId, offset, end, isRecognizedPlaceholder) {
    const finding = {
      sourceKind:
        sourceKind === "app"
          ? "application-source"
          : sourceKind === "tools"
            ? "backup-tools"
            : sourceKind,
      relativeFile: relativeFile.split(path.sep).join("/"),
      ruleId,
      line: lineNumberAt(text, offset),
      isRecognizedPlaceholder,
      start: offset,
      end,
    };
    const key = JSON.stringify(finding);
    if (!seen.has(key)) {
      seen.add(key);
      findings.push(finding);
    }
  }
  for (const { ruleId, pattern } of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    const matcher = new RegExp(pattern.source, `${pattern.flags.replaceAll("g", "")}g`);
    for (const match of text.matchAll(matcher)) {
      add(ruleId, match.index, match.index + match[0].length, isPlaceholderSecret(match[0]));
    }
  }
  AUTHORIZATION_HEADER.lastIndex = 0;
  for (const match of text.matchAll(AUTHORIZATION_HEADER)) {
    const value = match[1] || "";
    const offset = match.index + match[0].lastIndexOf(value);
    add("authorization-header", offset, offset + value.length, isPlaceholderSecret(value));
  }
  DATABASE_URL_PASSWORD.lastIndex = 0;
  for (const match of text.matchAll(DATABASE_URL_PASSWORD)) {
    const demo = isDatabaseDemoUri(match);
    const end = databaseUrlEnd(text, match.index, match.index + match[0].length);
    add("database-url-password", match.index, end, demo);
  }
  DATABASE_QUERY_PASSWORD.lastIndex = 0;
  for (const match of text.matchAll(DATABASE_QUERY_PASSWORD)) {
    const end = databaseUrlEnd(text, match.index, match.index + match[0].length);
    add(
      "database-query-password",
      match.index,
      end,
      isPlaceholderSecret(match[1] || ""),
    );
  }
  for (const assignment of sensitiveLiteralAssignments(text, relativeFile)) {
    if (!assignment.value.trim()) continue;
    add(
      "sensitive-literal-assignment",
      assignment.offset,
      assignment.end,
      isPlaceholderSecret(assignment.value),
    );
  }
  return findings;
}

function sourceContainers(text, sourceKind) {
  const tokens = tokenizeSource(text, sourceKind);
  const literals = tokens.filter((token) =>
    ["string", "template", "regex"].includes(token.type),
  );
  const comments = [];
  const hashComments = /\.(?:cjs|css|html|md|mdx|scss|service|sh|timer|toml|conf)$/i.test(sourceKind);
  let tokenIndex = 0;
  for (let index = 0; index < text.length; index += 1) {
    while (tokenIndex < literals.length && literals[tokenIndex].end <= index) tokenIndex += 1;
    const literal = literals[tokenIndex];
    if (literal && literal.start <= index && index < literal.end) {
      index = literal.end - 1;
      continue;
    }
    if (text[index] === "/" && text[index + 1] === "/") {
      const start = index;
      while (index < text.length && text[index] !== "\n") index += 1;
      comments.push({ start, end: index });
      continue;
    }
    if (text[index] === "/" && text[index + 1] === "*") {
      const start = index;
      const close = text.indexOf("*/", index + 2);
      index = close < 0 ? text.length : close + 2;
      comments.push({ start, end: index });
      continue;
    }
    if (hashComments && text[index] === "#") {
      const start = index;
      while (index < text.length && text[index] !== "\n") index += 1;
      comments.push({ start, end: index });
    }
  }
  return { literals, comments };
}

function sanitizeApplicationSource(buffer, relativePath) {
  const normalized = relativePath.split(path.sep).join("/");
  const text = buffer.toString("latin1");
  const findings = scanSecretFindings(buffer, "app", normalized).filter(
    (finding) => !finding.isRecognizedPlaceholder,
  );
  if (findings.length === 0) {
    return { contents: buffer, redactions: [], unresolved: [] };
  }

  const { literals, comments } = sourceContainers(text, normalized);
  const redactions = findings.map((finding) => ({
    sourceKind: "application-source",
    relativeFile: normalized,
    line: finding.line,
    ruleId: finding.ruleId,
  }));
  const unresolved = [];
  for (const finding of findings) {
    // A header-only match cannot establish the complete private-key boundary.
    // Never mask a partial PEM block: reject it before any repository write.
    if (finding.ruleId === "private-key-pem") {
      unresolved.push(finding);
      continue;
    }
    if (finding.start < 0 || finding.end <= finding.start || finding.end > text.length) {
      unresolved.push(finding);
      continue;
    }
    if (finding.ruleId === "sensitive-literal-assignment") {
      continue;
    }
    const literal = literals.find(
      (candidate) =>
        candidate.type === "string" &&
        candidate.start <= finding.start &&
        candidate.end >= finding.end,
    );
    const unsafeContainer = literals.find(
      (candidate) =>
        candidate.type !== "string" &&
        candidate.start <= finding.start &&
        candidate.end >= finding.end,
    );
    const comment = comments.find(
      (candidate) => candidate.start <= finding.start && candidate.end >= finding.end,
    );
    const prose = /\.(?:md|mdx)$/i.test(normalized);
    if (
      (finding.ruleId === "database-url-password" ||
        finding.ruleId === "database-query-password") &&
      !unsafeContainer &&
      (literal || comment || prose)
    ) {
      continue;
    }
    if (unsafeContainer || (!literal && !comment && !prose)) unresolved.push(finding);
  }
  if (unresolved.length > 0) {
    return { contents: Buffer.alloc(0), redactions: [], unresolved };
  }

  const edits = findings
    .map((finding) => ({
      start: finding.start,
      end: finding.end,
      ruleId: finding.ruleId,
      kind: finding.ruleId.startsWith("database-")
        ? "database"
        : finding.ruleId === "sensitive-literal-assignment"
          ? "assignment"
          : "span",
    }))
    .sort(
      (left, right) =>
        left.start - right.start ||
        right.end - left.end ||
        left.ruleId.localeCompare(right.ruleId),
    );
  const selected = [];
  for (const edit of edits) {
    const overlap = selected.find(
      (existing) => edit.start < existing.end && edit.end > existing.start,
    );
    if (!overlap) {
      selected.push(edit);
      continue;
    }
    if (edit.start >= overlap.start && edit.end <= overlap.end) continue;
    return {
      contents: Buffer.alloc(0),
      redactions: [],
      unresolved: findings,
    };
  }

  const replacements = selected.map((edit) => {
    if (edit.kind === "database") {
      return {
        ...edit,
        value: "[REDACTED:DATABASE_URL]",
      };
    }
    if (edit.kind === "assignment") {
      const quote = text[edit.start];
      if (!["'", '"', "`"].includes(quote) || text[edit.end - 1] !== quote) {
        return null;
      }
      return {
        ...edit,
        value: `${quote}[REDACTED: ${edit.ruleId}]${quote}`,
      };
    }
    return {
      ...edit,
      value: `[REDACTED: ${edit.ruleId}]`,
    };
  });
  if (replacements.some((replacement) => !replacement)) {
    return { contents: Buffer.alloc(0), redactions: [], unresolved: findings };
  }

  let output = buffer;
  for (const edit of replacements.sort((left, right) => right.start - left.start)) {
    output = Buffer.concat([
      output.subarray(0, edit.start),
      Buffer.from(edit.value, "latin1"),
      output.subarray(edit.end),
    ]);
  }
  const residual = scanSecretFindings(output, "app", normalized).find(
    (finding) => !finding.isRecognizedPlaceholder,
  );
  if (residual) {
    return { contents: Buffer.alloc(0), redactions: [], unresolved: [residual] };
  }
  return { contents: output, redactions, unresolved: [] };
}

function containsHighConfidenceSecret(buffer, sourceKind, relativePath) {
  return scanSecretFindings(buffer, sourceKind, relativePath).find(
    (finding) => !finding.isRecognizedPlaceholder,
  );
}

function uniqueAuditFindings(findings) {
  const unique = new Map();
  for (const finding of findings) {
    const safeFinding = {
      sourceKind: finding.sourceKind,
      relativeFile: finding.relativeFile,
      ruleId: finding.ruleId,
      line: finding.line,
      isRecognizedPlaceholder: finding.isRecognizedPlaceholder,
    };
    unique.set(JSON.stringify(safeFinding), safeFinding);
  }
  return [...unique.values()].sort(
    (left, right) =>
      left.sourceKind.localeCompare(right.sourceKind) ||
      left.relativeFile.localeCompare(right.relativeFile) ||
      left.line - right.line ||
      left.ruleId.localeCompare(right.ruleId) ||
      Number(left.isRecognizedPlaceholder) - Number(right.isRecognizedPlaceholder),
  );
}

async function auditExportTree(root, sourceKind, references, signal, auditFindings) {
  const files = [];
  let textFiles = 0;
  let staticAssets = 0;
  async function walk(source, relative) {
    throwIfAborted(signal);
    const stat = await fsp.lstat(source);
    if (stat.isSymbolicLink()) {
      const realTarget = await fsp.realpath(source).catch(() => null);
      if (!realTarget || !within(root, realTarget)) {
        throw safeMessage("export snapshot contains an unsafe symbolic link");
      }
      const targetStat = await fsp.stat(realTarget);
      const allowed =
        sourceKind === "app"
          ? isAppPathAllowed(relative, targetStat.isDirectory(), references)
          : isToolPathAllowed(relative, targetStat.isDirectory());
      if (!allowed) throw safeMessage("export snapshot contains a path outside the source allowlist");
      files.push(relative.split(path.sep).join("/"));
      if (sourceKind === "app" && relative.split(path.sep)[0] === "attached_assets") {
        staticAssets += 1;
      }
      return;
    }
    const allowed =
      sourceKind === "app"
        ? isAppPathAllowed(relative, stat.isDirectory(), references)
        : isToolPathAllowed(relative, stat.isDirectory());
    if (!allowed) throw safeMessage("export snapshot contains a path outside the source allowlist");
    if (stat.isDirectory()) {
      for (const name of await fsp.readdir(source)) {
        await walk(path.join(source, name), relative ? path.join(relative, name) : name);
      }
      return;
    }
    if (!stat.isFile()) throw safeMessage("export snapshot contains an unsupported file type");
    files.push(relative.split(path.sep).join("/"));
    if (sourceKind === "app" && relative.split(path.sep)[0] === "attached_assets") {
      staticAssets += 1;
    }
    if (!isTextPath(relative.split(path.sep).join("/"), sourceKind)) return;
    textFiles += 1;
    const { contents } = await readRegularSourceFile(
      source,
      root,
      relative,
      undefined,
      sourceKind,
      sourceKind === "tools" ? auditFindings : undefined,
    );
    if (sourceKind === "app") {
      const findings = scanSecretFindings(contents, sourceKind, relative).filter(
        (finding) => !finding.isRecognizedPlaceholder,
      );
      if (findings.length > 0) {
        throw safeMessage(
          `sanitized application export still contains secret material (${findings[0].ruleId}) in ${JSON.stringify(relative.split(path.sep).join("/"))}`,
        );
      }
      if (auditFindings) {
        auditFindings.push(
          ...scanSecretFindings(contents, sourceKind, relative).filter(
            (finding) => finding.isRecognizedPlaceholder,
          ),
        );
      }
    }
  }
  await walk(root, "");
  return { files, textFiles, staticAssets };
}

async function assertDirectory(directory, ownerUid, privateDirectory = false) {
  let stat;
  try {
    stat = await fsp.lstat(directory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await fsp.mkdir(directory, { recursive: true, mode: privateDirectory ? 0o700 : 0o755 });
    stat = await fsp.lstat(directory);
  }
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (ownerUid !== undefined && stat.uid !== ownerUid) ||
    (privateDirectory && (stat.mode & 0o077) !== 0)
  ) {
    throw safeMessage("GitHub backup state path has unsafe ownership or permissions");
  }
  if (privateDirectory) await fsp.chmod(directory, 0o700);
}

async function assertSecureFile(filePath, ownerUid, description) {
  let stat;
  try {
    stat = await fsp.lstat(filePath);
  } catch {
    throw safeMessage(`${description} is unavailable`);
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (ownerUid !== undefined && stat.uid !== ownerUid) ||
    (ownerUid !== undefined && (stat.mode & 0o077) !== 0)
  ) {
    throw safeMessage(`${description} has unsafe ownership or permissions`);
  }
}

async function resolveSourceRoot(root, name, ownerUid) {
  const stat = await fsp.lstat(root).catch(() => null);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
    throw safeMessage(`${name} is not an available real directory`);
  }
  if (
    ownerUid !== undefined &&
    (stat.uid !== ownerUid || (stat.mode & 0o022) !== 0)
  ) {
    throw safeMessage(`${name} has unsafe ownership or permissions`);
  }
  return fsp.realpath(root);
}

function getAssetReferences(contents) {
  const references = new Set();
  const pattern =
    /(?:@assets\/|(?:\.{1,2}\/)+attached_assets\/|\/?attached_assets\/)([^"'`\s?#<>)]*)/g;
  for (const match of contents.matchAll(pattern)) {
    const value = match[1].replaceAll("\\", "/");
    if (!value || value.split("/").some((part) => part === ".." || part === ".")) continue;
    if (STATIC_ASSET_EXTENSIONS.test(value)) references.add(value);
  }
  return references;
}

async function findReferencedAssets(appRoot, signal, auditFindings) {
  const references = new Set();
  async function walk(directory, relative) {
    throwIfAborted(signal);
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      throwIfAborted(signal);
      const childRelative = relative ? path.join(relative, entry.name) : entry.name;
      if (childRelative.split(path.sep)[0] === "attached_assets") continue;
      if (!isAppSourceTreePath(childRelative)) continue;
      const absolute = path.join(directory, entry.name);
      const stat = await fsp.lstat(absolute);
      if (stat.isSymbolicLink()) {
        const targetStat = await fsp.stat(absolute).catch(() => null);
        if (!targetStat || !isAppPathAllowed(childRelative, targetStat.isDirectory())) {
          if (targetStat) continue;
          if (!isAppPathAllowed(childRelative, false)) continue;
          throw safeMessage("application source contains an unsafe symbolic link");
        }
        const target = await fsp.realpath(absolute).catch(() => null);
        if (!target || !within(appRoot, target)) {
          throw safeMessage("application source contains an unsafe symbolic link");
        }
        continue;
      }
      if (stat.isDirectory()) {
        if (!isAppPathAllowed(childRelative, true)) continue;
        await walk(absolute, childRelative);
      } else if (
        stat.isFile() &&
        isAppPathAllowed(childRelative, false) &&
        isTextPath(childRelative, "app")
      ) {
        const { contents } = await readRegularSourceFile(
          absolute,
          appRoot,
          childRelative,
          undefined,
          "app",
          auditFindings,
        );
        for (const asset of getAssetReferences(contents.toString("utf8"))) references.add(asset);
      }
    }
  }
  await walk(appRoot, "");
  return references;
}

function isReferencedAsset(relative, references) {
  const normalized = relative.split(path.sep).join("/");
  return references.has(normalized.slice("attached_assets/".length));
}

function mayContainReferencedAsset(relative, references) {
  const normalized = relative.split(path.sep).join("/");
  const prefix =
    normalized === "attached_assets" ? "" : `${normalized.slice("attached_assets/".length)}/`;
  return [...references].some((reference) => reference.startsWith(prefix));
}

async function readRegularSourceFile(
  filePath,
  sourceRoot,
  relativePath,
  ownerUid,
  sourceKind,
  auditFindings,
) {
  validateRelativePath(relativePath);
  const realPath = await fsp.realpath(filePath).catch(() => null);
  if (!realPath || !within(sourceRoot, realPath)) {
    throw safeMessage("a source file resolves outside its approved tree");
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let handle;
  try {
    handle = await fsp.open(filePath, flags);
    const stat = await handle.stat();
    const openedPath = await fsp.realpath(`/proc/self/fd/${handle.fd}`).catch(() => null);
    if (!openedPath || !within(sourceRoot, openedPath)) {
      throw safeMessage("a source file resolves outside its approved tree");
    }
    if (!stat.isFile() || (ownerUid !== undefined && stat.uid !== ownerUid)) {
      throw safeMessage("a source file has unsafe ownership or type");
    }
    if (stat.size > MAX_FILE_BYTES) throw safeMessage("a source file exceeds the export size limit");
    const normalizedRelative = relativePath.split(path.sep).join("/");
    if (isTextPath(normalizedRelative, "tools") || isTextPath(normalizedRelative, "app")) {
      if (stat.size > TEXT_FILE_SIZE_LIMIT) {
        throw safeMessage("a text source file exceeds the content audit size limit");
      }
    }
    const contents = await handle.readFile();
    if (isTextPath(normalizedRelative, "tools") || isTextPath(normalizedRelative, "app")) {
      const findings = scanSecretFindings(contents, sourceKind, normalizedRelative);
      if (auditFindings) {
        if (sourceKind === "tools") auditFindings.push(...findings);
      } else {
        const secret =
          sourceKind === "tools" &&
          findings.find((finding) => !finding.isRecognizedPlaceholder);
        if (secret) {
          throw safeMessage(
            `high-confidence secret material (${secret.ruleId}) in ${JSON.stringify(normalizedRelative)}`,
          );
        }
      }
    }
    return { contents, stat };
  } finally {
    await handle?.close();
  }
}

async function exportTree(sourceRoot, destination, {
  sourceKind,
  references = new Set(),
  auditFindings,
  redactions,
  unresolvedFindings,
  ownerUid,
  signal,
}) {
  await fsp.mkdir(destination, { recursive: true, mode: 0o700 });
  async function walk(source, target, relative) {
    throwIfAborted(signal);
    const stat = await fsp.lstat(source);
    if (
      ownerUid !== undefined &&
      (stat.uid !== ownerUid ||
        (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0))
    ) {
      throw safeMessage("root backup tools contain an entry with unsafe ownership or permissions");
    }
    if (stat.isSymbolicLink()) {
      const linkStat = await fsp.stat(source).catch(() => null);
      if (!linkStat) {
        const possiblyAllowed =
          sourceKind === "app"
            ? isAppSourceTreePath(relative) &&
              (isAppPathAllowed(relative, false, references) ||
                isAppPathAllowed(relative, true, references))
            : isToolPathAllowed(relative, false);
        if (!possiblyAllowed) return;
        throw safeMessage("source snapshot contains an unsafe symbolic link");
      }
      const allowed =
        sourceKind === "app"
          ? isAppPathAllowed(relative, linkStat.isDirectory(), references)
          : isToolPathAllowed(relative, linkStat.isDirectory());
      if (!allowed) return;
      const realTarget = await fsp.realpath(source).catch(() => null);
      if (!realTarget || !within(sourceRoot, realTarget)) {
        throw safeMessage("source snapshot contains a symbolic link outside its approved tree");
      }
      const targetRelative = path.relative(sourceRoot, realTarget);
      if (targetRelative.split(path.sep).some((part) => excludedName(part, targetRelative, sourceKind))) return;
      if (!linkStat.isFile() && !linkStat.isDirectory()) {
        throw safeMessage("source snapshot contains an unsupported symbolic link");
      }
      if (sourceKind === "app" && relative.split(path.sep)[0] === "attached_assets") {
        if (!isReferencedAsset(relative, references) || !STATIC_ASSET_EXTENSIONS.test(relative)) return;
      }
      const stagedTarget = path.resolve(destination, targetRelative);
      const stagedLink = path.relative(path.dirname(target), stagedTarget) || ".";
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fsp.symlink(stagedLink, target);
      return;
    }
    if (stat.isDirectory()) {
      if (
        relative &&
        ((sourceKind === "app" && !isAppPathAllowed(relative, true, references)) ||
          (sourceKind === "tools" && !isToolPathAllowed(relative, true)))
      ) {
        return;
      }
      if (relative) validateRelativePath(relative);
      await fsp.mkdir(target, { recursive: true, mode: 0o700 });
      for (const entry of await fsp.readdir(source, { withFileTypes: true })) {
        throwIfAborted(signal);
        const childRelative = relative ? path.join(relative, entry.name) : entry.name;
        if (excludedName(entry.name, childRelative, sourceKind)) continue;
        if (sourceKind === "app" && childRelative.split(path.sep)[0] === "attached_assets") {
          const childStat = await fsp.lstat(path.join(source, entry.name));
          if (childStat.isDirectory()) {
            if (!mayContainReferencedAsset(childRelative, references)) continue;
          } else if (!isReferencedAsset(childRelative, references)) {
            continue;
          }
        }
        await walk(
          path.join(source, entry.name),
          path.join(target, entry.name),
          childRelative,
        );
      }
      return;
    }
    if (!stat.isFile()) {
      throw safeMessage("source snapshot contains an unsupported file type");
    }
    if (
      relative &&
      ((sourceKind === "app" && !isAppPathAllowed(relative, false, references)) ||
        (sourceKind === "tools" && !isToolPathAllowed(relative, false)))
    ) {
      return;
    }
    if (sourceKind === "app" && relative.split(path.sep)[0] === "attached_assets") {
      if (!isReferencedAsset(relative, references) || !STATIC_ASSET_EXTENSIONS.test(relative)) return;
    }
    const { contents, stat: verifiedStat } = await readRegularSourceFile(
      source,
      sourceRoot,
      relative,
      ownerUid,
      sourceKind,
      sourceKind === "tools" ? auditFindings : undefined,
    );
    let exportContents = contents;
    if (sourceKind === "app" && isTextPath(relative.split(path.sep).join("/"), "app")) {
      const sanitized = sanitizeApplicationSource(contents, relative);
      if (sanitized.unresolved.length > 0) {
        if (!auditFindings) {
          const first = sanitized.unresolved[0];
          throw safeMessage(
            `application source contains unredactable secret material (${first.ruleId}) in ${JSON.stringify(relative.split(path.sep).join("/"))}`,
          );
        }
        unresolvedFindings?.push(...sanitized.unresolved);
        exportContents = Buffer.alloc(0);
      } else {
        exportContents = sanitized.contents;
        redactions?.push(...sanitized.redactions);
      }
    }
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fsp.writeFile(target, exportContents, { mode: verifiedStat.mode & 0o111 ? 0o755 : 0o644 });
  }
  await walk(sourceRoot, destination, "");
}

async function validateCredentialFiles(paths, ownerUid) {
  if (ownerUid !== undefined) {
    const parents = new Set([path.dirname(paths.sshKey), path.dirname(paths.knownHosts)]);
    for (const directory of parents) {
      const stat = await fsp.lstat(directory).catch(() => null);
      if (
        !stat ||
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.uid !== ownerUid ||
        (stat.mode & 0o022) !== 0
      ) {
        throw safeMessage("GitHub SSH credential directory has unsafe ownership or permissions");
      }
    }
  }
  await assertSecureFile(paths.sshKey, ownerUid, "dedicated GitHub SSH key");
  await assertSecureFile(paths.knownHosts, ownerUid, "pinned GitHub known-hosts file");
  if ((await fsp.stat(paths.knownHosts)).size === 0) {
    throw safeMessage("pinned GitHub known-hosts file is empty");
  }
}

function createSshCommand(paths) {
  return [
    quoteShell(paths.ssh),
    "-F",
    "/dev/null",
    "-i",
    quoteShell(paths.sshKey),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    `UserKnownHostsFile=${quoteShell(paths.knownHosts)}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "BatchMode=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "CheckHostIP=no",
  ].join(" ");
}

function parseRemoteRefs(output) {
  const refs = new Map();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{40,64})\t(.+)$/);
    if (!match) throw safeMessage("GitHub returned invalid ref metadata");
    refs.set(match[2], match[1]);
  }
  return refs;
}

async function runGit(paths, cwd, args, { signal, authorDate, timeoutMs = 120_000 } = {}) {
  throwIfAborted(signal);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: path.join(cwd, ".git-home"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: createSshCommand(paths),
    GIT_SSH_VARIANT: "ssh",
    LC_ALL: "C",
  };
  if (authorDate) {
    env.GIT_AUTHOR_DATE = authorDate;
    env.GIT_COMMITTER_DATE = authorDate;
  }
  try {
    return await runChild(paths.git, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      timeoutMs,
    });
  } catch (error) {
    if (error?.safeToReport) {
      throw safeMessage(`GitHub backup git ${args[0]} operation failed`);
    }
    throw error;
  }
}

async function auditGitIndex(paths, repositoryPath, references, signal) {
  const listed = await runGit(
    paths,
    repositoryPath,
    ["ls-files", "-z", "--", "application-source", "backup-tools", REDACTION_LOG],
    { signal },
  );
  for (const relative of listed.split("\0").filter(Boolean)) {
    throwIfAborted(signal);
    const isApp = relative.startsWith("application-source/");
    const isTools = relative.startsWith("backup-tools/");
    const isRedactionLog = relative === REDACTION_LOG;
    if (!isApp && !isTools && !isRedactionLog) {
      throw safeMessage("Git index contains an unexpected tracked path");
    }
    const prefix = isApp ? "application-source/" : isTools ? "backup-tools/" : "";
    const sourceRelative = relative.slice(prefix.length);
    const absolute = path.resolve(repositoryPath, relative);
    if (!within(repositoryPath, absolute)) throw safeMessage("Git index contains an unsafe path");
    const stat = await fsp.lstat(absolute).catch(() => null);
    if (!stat) throw safeMessage("a staged tracked source file is unavailable");
    let targetStat = stat;
    if (stat.isSymbolicLink()) {
      const realTarget = await fsp.realpath(absolute).catch(() => null);
      if (!realTarget || !within(repositoryPath, realTarget)) {
        throw safeMessage("a staged tracked source link escapes the backup work tree");
      }
      targetStat = await fsp.stat(realTarget);
    }
    const allowed = isRedactionLog
      ? targetStat.isFile()
      : isApp
        ? isAppPathAllowed(sourceRelative, targetStat.isDirectory(), references)
        : isToolPathAllowed(sourceRelative, targetStat.isDirectory());
    if (!allowed) throw safeMessage("Git index contains a path outside the source allowlist");
    if (!isTextPath(sourceRelative, isApp ? "app" : "tools")) continue;
    const blob = await runGit(paths, repositoryPath, ["show", `:${relative}`], { signal });
    if (
      containsHighConfidenceSecret(
        Buffer.from(blob, "utf8"),
        isApp || isRedactionLog ? "application-source" : "backup-tools",
        sourceRelative,
      )
    ) {
      throw safeMessage(
        `staged source contains high-confidence secret material in ${JSON.stringify(sourceRelative)}`,
      );
    }
  }
}

async function copyManagedTree(snapshot, repository, name) {
  const target = path.join(repository, name);
  await fsp.rm(target, { recursive: true, force: true });
  await fsp.cp(path.join(snapshot, name), target, {
    recursive: true,
    force: true,
    dereference: false,
    verbatimSymlinks: true,
  });
}

function normalizedPaths(overrides = {}) {
  return { ...DEFAULT_PATHS, ...overrides };
}

async function runGithubBackup({
  paths: pathOverrides = {},
  dependencies = {},
  now = new Date(),
  signal,
  requireRoot = true,
} = {}) {
  throwIfAborted(signal);
  const paths = normalizedPaths(pathOverrides);
  const ownerUid =
    requireRoot ? 0 : typeof process.getuid === "function" ? process.getuid() : undefined;
  if (requireRoot && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
    throw safeMessage("GitHub backup must run as root");
  }
  const statePath = path.resolve(paths.stateDir);
  await assertDirectory(statePath, ownerUid, true);
  if (requireRoot) {
    let parent = path.dirname(statePath);
    while (parent !== path.dirname(parent)) {
      const stat = await fsp.lstat(parent).catch(() => null);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
        throw safeMessage("GitHub backup state parent has unsafe ownership or permissions");
      }
      parent = path.dirname(parent);
    }
    await validateCredentialFiles(paths, ownerUid);
  }

  const appRoot = await resolveSourceRoot(paths.appRoot, "application source", undefined);
  if (layout.preserved && !fs.existsSync(path.join(appRoot, "package.json"))) {
    throw new Error("Operating source baseline is unavailable; refusing an empty code backup");
  }
  const toolsRoot = await resolveSourceRoot(
    paths.backupToolsRoot,
    "root backup tools",
    requireRoot ? 0 : undefined,
  );
  if (within(appRoot, statePath) || within(toolsRoot, statePath)) {
    throw safeMessage("GitHub backup state must be outside the exported source trees");
  }
  if (within(appRoot, toolsRoot) || within(toolsRoot, appRoot)) {
    throw safeMessage("application source and root backup tools must be separate trees");
  }
  if (!requireRoot) await validateCredentialFiles(paths, undefined);

  const releaseLock = await (dependencies.acquireLock || acquireLock)(
    statePath,
    paths.flock,
    ownerUid,
    signal,
  );
  let temporary;
  let result;
  let operationError;
  try {
    throwIfAborted(signal);
    temporary = await fsp.mkdtemp(path.join(statePath, "run-"));
    await fsp.chmod(temporary, 0o700);
    const snapshot = path.join(temporary, "snapshot");
    const appDestination = path.join(snapshot, "application-source");
    const toolsDestination = path.join(snapshot, "backup-tools");
    const redactions = [];
    const references = await findReferencedAssets(appRoot, signal);
    await exportTree(appRoot, appDestination, {
      sourceKind: "app",
      references,
      redactions,
      signal,
    });
    await exportTree(toolsRoot, toolsDestination, {
      sourceKind: "tools",
      ownerUid: requireRoot ? 0 : undefined,
      signal,
    });
    await auditExportTree(appDestination, "app", references, signal);
    await auditExportTree(toolsDestination, "tools", references, signal);

    const repoPath = path.join(temporary, "repository");
    await fsp.mkdir(repoPath, { mode: 0o700 });
    await runGit(paths, repoPath, ["init", `--initial-branch=${BRANCH}`, repoPath], {
      signal,
    });
    await runGit(paths, repoPath, ["config", "user.name", "NPAY VPS Backup"], { signal });
    await runGit(paths, repoPath, ["config", "user.email", "npay-backup@localhost"], { signal });
    await runGit(paths, repoPath, ["config", "core.hooksPath", "/dev/null"], { signal });
    await runGit(paths, repoPath, ["config", "commit.gpgSign", "false"], { signal });
    await runGit(paths, repoPath, ["remote", "add", "origin", REMOTE_URL], { signal });

    const initialRefs = parseRemoteRefs(
      await runGit(paths, repoPath, ["ls-remote", "--refs", "origin"], { signal }),
    );
    const branchRef = `refs/heads/${BRANCH}`;
    if (initialRefs.has(branchRef)) {
      await runGit(
        paths,
        repoPath,
        ["fetch", "--no-tags", "origin", `${branchRef}:refs/remotes/origin/${BRANCH}`],
        { signal },
      );
      await runGit(
        paths,
        repoPath,
        ["checkout", "--force", "-B", BRANCH, `refs/remotes/origin/${BRANCH}`],
        { signal },
      );
    } else if (initialRefs.size !== 0) {
      throw safeMessage("the target repository is not empty and has no vps-backup branch");
    }

    await copyManagedTree(snapshot, repoPath, "application-source");
    await copyManagedTree(snapshot, repoPath, "backup-tools");
    await fsp.writeFile(
      path.join(repoPath, REDACTION_LOG),
      redactionManifest(redactions),
      { mode: 0o644 },
    );
    await runGit(paths, repoPath, ["add", "--force", "--all", "--", "application-source", "backup-tools", REDACTION_LOG], {
      signal,
    });
    await auditGitIndex(paths, repoPath, references, signal);
    const staged = await runGit(paths, repoPath, ["diff", "--cached", "--name-only"], {
      signal,
    });
    let changed = staged.trim().length > 0;
    if (!initialRefs.has(branchRef) && !changed) {
      throw safeMessage("the initial GitHub backup snapshot is empty");
    }
    if (changed) {
      const timestamp = new Date(now).toISOString();
      await runGit(
        paths,
        repoPath,
        ["commit", "--no-gpg-sign", "-m", "VPS backup snapshot"],
        { signal, authorDate: timestamp },
      );
    }
    const commitSha = (
      await runGit(paths, repoPath, ["rev-parse", "HEAD"], { signal })
    ).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commitSha)) {
      throw safeMessage("local GitHub backup commit metadata is invalid");
    }
    if (changed) {
      await runGit(
        paths,
        repoPath,
        ["push", "--porcelain", "origin", `HEAD:${branchRef}`],
        { signal },
      );
    }
    const finalRefs = parseRemoteRefs(
      await runGit(paths, repoPath, ["ls-remote", "--refs", "origin", branchRef], {
        signal,
      }),
    );
    if (finalRefs.get(branchRef) !== commitSha) {
      throw safeMessage("GitHub vps-backup ref does not match the verified local commit");
    }
    result = {
      commitSha,
      repository: REPOSITORY,
      branch: BRANCH,
      changed,
    };
  } catch (error) {
    operationError = error;
  } finally {
    if (temporary) {
      try {
        const stat = await fsp.lstat(temporary);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          (ownerUid !== undefined && stat.uid !== ownerUid)
        ) {
          throw safeMessage("GitHub backup temporary state has unsafe ownership or type");
        }
        await fsp.rm(temporary, { recursive: true, force: true });
      } catch (error) {
        if (!operationError) operationError = error;
      }
    }
    try {
      await releaseLock();
    } catch (error) {
      if (!operationError) operationError = error;
    }
  }
  if (operationError) throw operationError;
  return result;
}

async function runGithubBackupAudit({
  paths: pathOverrides = {},
  dependencies = {},
  signal,
  requireRoot = true,
} = {}) {
  throwIfAborted(signal);
  const paths = normalizedPaths(pathOverrides);
  const ownerUid =
    requireRoot ? 0 : typeof process.getuid === "function" ? process.getuid() : undefined;
  if (requireRoot && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
    throw safeMessage("GitHub backup audit must run as root");
  }
  const statePath = path.resolve(paths.stateDir);
  await assertDirectory(statePath, ownerUid, true);
  if (requireRoot) {
    let parent = path.dirname(statePath);
    while (parent !== path.dirname(parent)) {
      const stat = await fsp.lstat(parent).catch(() => null);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
        throw safeMessage("GitHub backup state parent has unsafe ownership or permissions");
      }
      parent = path.dirname(parent);
    }
  }

  const appRoot = await resolveSourceRoot(paths.appRoot, "application source", undefined);
  if (layout.preserved && !fs.existsSync(path.join(appRoot, "package.json"))) {
    throw new Error("Operating source baseline is unavailable; refusing an empty code backup");
  }
  const toolsRoot = await resolveSourceRoot(
    paths.backupToolsRoot,
    "root backup tools",
    requireRoot ? 0 : undefined,
  );
  if (within(appRoot, statePath) || within(toolsRoot, statePath)) {
    throw safeMessage("GitHub backup audit state must be outside the exported source trees");
  }
  if (within(appRoot, toolsRoot) || within(toolsRoot, appRoot)) {
    throw safeMessage("application source and root backup tools must be separate trees");
  }

  const releaseLock = await (dependencies.acquireLock || acquireLock)(
    statePath,
    paths.flock,
    ownerUid,
    signal,
  );
  let temporary;
  let result;
  let operationError;
  try {
    throwIfAborted(signal);
    temporary = await fsp.mkdtemp(path.join(statePath, "run-"));
    await fsp.chmod(temporary, 0o700);
    const snapshot = path.join(temporary, "snapshot");
    const appDestination = path.join(snapshot, "application-source");
    const toolsDestination = path.join(snapshot, "backup-tools");
    const auditFindings = [];
    const redactions = [];
    const unresolvedFindings = [];
    const references = await findReferencedAssets(appRoot, signal, auditFindings);
    await exportTree(appRoot, appDestination, {
      sourceKind: "app",
      references,
      auditFindings,
      redactions,
      unresolvedFindings,
      signal,
    });
    await exportTree(toolsRoot, toolsDestination, {
      sourceKind: "tools",
      auditFindings,
      ownerUid: requireRoot ? 0 : undefined,
      signal,
    });
    const application = await auditExportTree(
      appDestination,
      "app",
      references,
      signal,
      auditFindings,
    );
    const backupTools = await auditExportTree(
      toolsDestination,
      "tools",
      references,
      signal,
      auditFindings,
    );
    const findings = uniqueAuditFindings([
      ...auditFindings,
      ...unresolvedFindings,
    ]);
    const nonPlaceholderFindings = findings.filter(
      (finding) => !finding.isRecognizedPlaceholder,
    ).length;
    const redactionEntries = [...new Map(
      redactions.map((entry) => [
        JSON.stringify([entry.relativeFile, entry.line, entry.ruleId]),
        {
          relativeFile: entry.relativeFile,
          line: entry.line,
          ruleId: entry.ruleId,
        },
      ]),
    ).values()].sort(
      (left, right) =>
        left.relativeFile.localeCompare(right.relativeFile) ||
        left.line - right.line ||
        left.ruleId.localeCompare(right.ruleId),
    );
    result = {
      status: nonPlaceholderFindings === 0 ? "passed" : "failed",
      reason:
        nonPlaceholderFindings === 0
          ? redactionEntries.length > 0
            ? "allowlist and content checks passed; application-source credentials were masked in the GitHub copy"
            : "allowlist and content checks passed"
          : "unredactable application-source or backup-tool secret-rule matches require review",
      counts: {
        applicationFiles: application.files.length,
        backupToolFiles: backupTools.files.length,
        textFiles: application.textFiles + backupTools.textFiles,
        referencedStaticAssets: application.staticAssets,
        findings: findings.length,
        nonPlaceholderFindings,
        redactions: redactionEntries.length,
      },
      files: {
        applicationSource: application.files,
        backupTools: backupTools.files,
      },
      findings,
      redactions: {
        count: redactionEntries.length,
        entries: redactionEntries,
      },
    };
  } catch (error) {
    operationError = error;
  } finally {
    if (temporary) {
      try {
        const stat = await fsp.lstat(temporary);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          (ownerUid !== undefined && stat.uid !== ownerUid)
        ) {
          throw safeMessage("GitHub backup audit temporary state has unsafe ownership or type");
        }
        await fsp.rm(temporary, { recursive: true, force: true });
      } catch (error) {
        if (!operationError) operationError = error;
      }
    }
    try {
      await releaseLock();
    } catch (error) {
      if (!operationError) operationError = error;
    }
  }
  if (operationError) throw operationError;
  return result;
}

if (require.main === module) {
  const controller = new AbortController();
  const onSignal = () => {
    if (!controller.signal.aborted) controller.abort(safeMessage("GitHub backup was cancelled"));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const cliArguments = process.argv.slice(2);
  const auditOnly = cliArguments.length === 1 && cliArguments[0] === "--audit";
  const unsupportedArguments = cliArguments.length > 0 && !auditOnly;
  if (unsupportedArguments) {
    process.stderr.write("NPAY GitHub backup accepts only the optional --audit flag.\n");
    process.exitCode = 2;
  }
  const operation = auditOnly
    ? runGithubBackupAudit({ signal: controller.signal })
    : unsupportedArguments
      ? Promise.resolve(null)
      : runGithubBackup({ signal: controller.signal });
  operation.then(
    (result) => {
      if (!result) return;
      if (auditOnly) {
        process.stdout.write(`NPAY_GITHUB_AUDIT: ${JSON.stringify(result)}\n`);
        if (result.status !== "passed") process.exitCode = 1;
        return;
      }
      process.stdout.write(
        `GitHub backup verified: ${result.repository} ${result.branch} ${result.commitSha} (${result.changed ? "updated" : "unchanged"}).\n`,
      );
      process.stdout.write(`NPAY_GITHUB_PROOF: ${JSON.stringify(result)}\n`);
    },
    (error) => {
      const message =
        error?.safeToReport && typeof error.message === "string"
          ? error.message
          : "an unexpected internal error occurred; details are redacted";
      const operationName = auditOnly ? "GitHub backup audit" : "GitHub backup";
      process.stderr.write(`NPAY ${operationName} failed: ${message}.\n`);
      process.exitCode = 1;
    },
  ).finally(() => {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
  });
}

module.exports = {
  BRANCH,
  DEFAULT_PATHS,
  REPOSITORY,
  REMOTE_URL,
  runGithubBackupAudit,
  runGithubBackup,
};