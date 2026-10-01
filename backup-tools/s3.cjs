'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');
const REGION = 'auto';
const SERVICE = 's3';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);

class S3BackupError extends Error {
  constructor(operation, status) {
    super(status === undefined
      ? `S3 ${operation} failed`
      : `S3 ${operation} failed (HTTP ${status})`);
    this.name = 'S3BackupError';
    this.operation = operation;
    this.status = status;
  }
}

function awsEncode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ));
}

function normalizeHeaderValue(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    throw new TypeError('Invalid signing input');
  }
  return value.trim().replace(/\s+/g, ' ');
}

function canonicalQuery(url) {
  const pairs = [];
  for (const [key, value] of url.searchParams.entries()) {
    pairs.push([awsEncode(key), awsEncode(value)]);
  }
  pairs.sort((left, right) => {
    const first = left[0] === right[0] ? 0 : (left[0] < right[0] ? -1 : 1);
    if (first) return first;
    return left[1] === right[1] ? 0 : (left[1] < right[1] ? -1 : 1);
  });
  return pairs.map(([key, value]) => `${key}=${value}`).join('&');
}

function canonicalizeHeaders(url, headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    throw new TypeError('Invalid signing input');
  }
  const normalized = new Map([['host', url.host.toLowerCase()]]);
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    if (!/^[a-z0-9-]+$/.test(lowerName) || lowerName === 'authorization') {
      throw new TypeError('Invalid signing input');
    }
    normalized.set(lowerName, normalizeHeaderValue(value));
  }
  const names = [...normalized.keys()].sort();
  const canonicalHeaders = names.map((name) => `${name}:${normalized.get(name)}\n`).join('');
  return { canonicalHeaders, signedHeaders: names.join(';') };
}

function buildCanonicalRequest({ method, url, headers, payloadHash }) {
  let parsedUrl;
  try {
    parsedUrl = url instanceof URL ? url : new URL(url);
  } catch {
    throw new TypeError('Invalid signing input');
  }
  const normalizedMethod = String(method || '').toUpperCase();
  if (!/^[A-Z]+$/.test(normalizedMethod)
      || typeof payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(payloadHash)) {
    throw new TypeError('Invalid signing input');
  }
  const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(parsedUrl, headers);
  return {
    canonicalRequest: [
      normalizedMethod,
      parsedUrl.pathname || '/',
      canonicalQuery(parsedUrl),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n'),
    signedHeaders,
  };
}

function buildStringToSign({ canonicalRequest, amzDate, date, region = REGION, service = SERVICE }) {
  if (typeof canonicalRequest !== 'string'
      || !/^\d{8}T\d{6}Z$/.test(amzDate)
      || !/^\d{8}$/.test(date)
      || !/^[a-z0-9-]+$/.test(region)
      || !/^[a-z0-9-]+$/.test(service)) {
    throw new TypeError('Invalid signing input');
  }
  const scope = `${date}/${region}/${service}/aws4_request`;
  const canonicalHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');
  return {
    scope,
    stringToSign: `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${canonicalHash}`,
  };
}

function deriveSignature({ secretAccessKey, date, region = REGION, service = SERVICE, stringToSign }) {
  if (typeof secretAccessKey !== 'string' || !secretAccessKey
      || /[\r\n]/.test(secretAccessKey)
      || !/^\d{8}$/.test(date)
      || !/^[a-z0-9-]+$/.test(region)
      || !/^[a-z0-9-]+$/.test(service)
      || typeof stringToSign !== 'string') {
    throw new TypeError('Invalid signing input');
  }
  const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest();
  const dateKey = hmac(Buffer.from(`AWS4${secretAccessKey}`, 'utf8'), date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  const signingKey = hmac(serviceKey, 'aws4_request');
  try {
    return hmac(signingKey, stringToSign).toString('hex');
  } finally {
    dateKey.fill(0);
    regionKey.fill(0);
    serviceKey.fill(0);
    signingKey.fill(0);
  }
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function signRequest({ method, url, headers, payloadHash, accessKeyId, secretAccessKey, now = new Date() }) {
  const amzDate = formatAmzDate(now);
  const date = amzDate.slice(0, 8);
  const signedHeadersInput = {
    ...headers,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const { canonicalRequest, signedHeaders } = buildCanonicalRequest({
    method,
    url,
    headers: signedHeadersInput,
    payloadHash,
  });
  const { scope, stringToSign } = buildStringToSign({ canonicalRequest, amzDate, date });
  const signature = deriveSignature({ secretAccessKey, date, stringToSign });
  if (typeof accessKeyId !== 'string' || !/^[A-Za-z0-9/+=._-]+$/.test(accessKeyId)) {
    throw new TypeError('Invalid signing input');
  }
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    amzDate,
  };
}

function checkKey(key, allowPrefix = false) {
  if (typeof key !== 'string' || key.length > 1024 || key.startsWith('/') || key.includes('\\')
      || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new S3BackupError(allowPrefix ? 'listObjects' : 'object operation');
  }
  if (!key && allowPrefix) return;
  const segments = key.split('/');
  if (segments.some((segment, index) => (
    segment === '.' || segment === '..'
    || (!segment && !(allowPrefix && index === segments.length - 1))
  ))) {
    throw new S3BackupError(allowPrefix ? 'listObjects' : 'object operation');
  }
  try {
    for (const segment of segments) awsEncode(segment);
  } catch {
    throw new S3BackupError(allowPrefix ? 'listObjects' : 'object operation');
  }
}

function encodeObjectKey(key) {
  return key.split('/').map(awsEncode).join('/');
}

function validateEndpoint(endpoint) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new S3BackupError('configuration');
  }
  if (parsed.protocol !== 'https:'
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.r2\.cloudflarestorage\.com$/i.test(parsed.hostname)
      || parsed.username || parsed.password || parsed.pathname !== '/'
      || parsed.search || parsed.hash || (parsed.port && parsed.port !== '443')) {
    throw new S3BackupError('configuration');
  }
  return parsed;
}

function validateBucket(bucket) {
  if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new S3BackupError('configuration');
  }
}

function parseXmlEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    if (code === 'amp') return '&';
    if (code === 'lt') return '<';
    if (code === 'gt') return '>';
    if (code === 'quot') return '"';
    if (code === 'apos') return "'";
    const numeric = code[1].toLowerCase() === 'x'
      ? Number.parseInt(code.slice(2), 16)
      : Number.parseInt(code.slice(1), 10);
    if (!Number.isFinite(numeric) || numeric > 0x10ffff || numeric < 0) return entity;
    return String.fromCodePoint(numeric);
  });
}

function xmlTagValue(xml, tag) {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = xml.match(new RegExp(`<${escaped}>([\\s\\S]*?)</${escaped}>`));
  return match ? parseXmlEntities(match[1]) : null;
}

function parseListResult(xml) {
  const keys = [];
  for (const item of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = xmlTagValue(item[1], 'Key');
    if (key !== null) keys.push(key);
  }
  const truncated = xmlTagValue(xml, 'IsTruncated');
  const nextToken = xmlTagValue(xml, 'NextContinuationToken');
  if (truncated === null || !/^(true|false)$/i.test(truncated)
      || (truncated.toLowerCase() === 'true' && !nextToken)) {
    throw new S3BackupError('listObjects');
  }
  return { keys, nextToken: truncated.toLowerCase() === 'true' ? nextToken : null };
}

async function removeTemp(filePath, handle, { skipWipe = false } = {}) {
  if (handle) {
    try { await handle.close(); } catch { /* best-effort cleanup */ }
  }
  if (!filePath) return;
  let wipeHandle;
  try {
    if (!skipWipe) {
      wipeHandle = await fsp.open(filePath, 'r+');
      const { size } = await wipeHandle.stat();
      const zeros = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < size) {
        const length = Math.min(zeros.length, size - offset);
        const { bytesWritten } = await wipeHandle.write(zeros, 0, length, offset);
        if (!bytesWritten) break;
        offset += bytesWritten;
      }
      await wipeHandle.sync();
    }
  } catch {
    // Still attempt to remove the private partial file.
  } finally {
    if (wipeHandle) {
      try { await wipeHandle.close(); } catch { /* best-effort cleanup */ }
    }
    try { await fsp.unlink(filePath); } catch { /* best-effort cleanup */ }
  }
}

async function createPrivateTemp(outputPath) {
  const directory = path.dirname(path.resolve(outputPath));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tempPath = path.join(directory, `.npay-s3-${crypto.randomBytes(16).toString('hex')}.tmp`);
    let handle;
    try {
      handle = await fsp.open(tempPath, 'wx', 0o600);
      await handle.chmod(0o600);
      return { tempPath, handle };
    } catch (error) {
      if (handle) {
        try { await handle.close(); } catch { /* best-effort cleanup */ }
      }
      if (!error || error.code !== 'EEXIST') await removeTemp(tempPath);
      if (!error || error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('temporary file unavailable');
}

async function publishTemp(tempPath, outputPath) {
  await fsp.link(tempPath, outputPath);
  try {
    await fsp.unlink(tempPath);
  } catch (error) {
    try {
      const [temporaryStat, outputStat] = await Promise.all([
        fsp.stat(tempPath),
        fsp.stat(outputPath),
      ]);
      if (temporaryStat.dev === outputStat.dev && temporaryStat.ino === outputStat.ino) {
        await fsp.unlink(outputPath);
      }
    } catch {
      // Preserve the original failure and let private-temp cleanup proceed.
    }
    throw error;
  }
}

function validateFileIdentity(before, after) {
  return before.isFile() && after.isFile()
    && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs;
}

async function hashFile(filePath, signal) {
  if (signal?.aborted) throw signal.reason || new Error('Aborted');
  const before = await fsp.stat(filePath);
  if (!before.isFile()) throw new S3BackupError('uploadFile');
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    const onAbort = () => stream.destroy(signal.reason || new Error('Aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    stream.once('end', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    if (signal?.aborted) onAbort();
  });
  if (signal?.aborted) throw signal.reason || new Error('Aborted');
  const after = await fsp.stat(filePath);
  if (!validateFileIdentity(before, after)) throw new S3BackupError('uploadFile');
  return { payloadHash: hash.digest('hex'), stat: after };
}

function makeQueryUrl(baseUrl, bucket, key, query = []) {
  const encodedBucket = awsEncode(bucket);
  const suffix = key === null ? '' : `/${encodeObjectKey(key)}`;
  const url = new URL(baseUrl.origin);
  url.pathname = `/${encodedBucket}${suffix}`;
  if (query.length) {
    url.search = query.map(([name, value]) => `${awsEncode(name)}=${awsEncode(value)}`).join('&');
  }
  return url;
}

function makeRequestHeaders({ method, url, accessKeyId, secretAccessKey, payloadHash, contentLength }) {
  const headers = {};
  if (contentLength !== undefined) headers['content-length'] = String(contentLength);
  const { authorization, amzDate } = signRequest({
    method,
    url,
    headers,
    payloadHash,
    accessKeyId,
    secretAccessKey,
  });
  return {
    ...headers,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    authorization,
  };
}

function sleep(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(signal.reason || new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason || new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createS3Client({
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  signal,
} = {}) {
  const baseUrl = validateEndpoint(endpoint);
  validateBucket(bucket);
  if (typeof accessKeyId !== 'string' || !/^[A-Za-z0-9/+=._-]+$/.test(accessKeyId)
      || typeof secretAccessKey !== 'string' || !secretAccessKey || /[\r\n]/.test(secretAccessKey)
      || typeof fetchImpl !== 'function'
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000
      || (signal !== undefined && (!signal || typeof signal.addEventListener !== 'function'))) {
    throw new S3BackupError('configuration');
  }

  async function request(operation, method, url, payloadHash, options = {}) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      let body;
      try {
        if (signal?.aborted) throw signal.reason || new Error('Aborted');
        const headers = makeRequestHeaders({
          method,
          url,
          accessKeyId,
          secretAccessKey,
          payloadHash,
          contentLength: options.contentLength,
        });
        body = options.makeBody ? options.makeBody() : undefined;
        const response = await fetchImpl(url.toString(), {
          method,
          headers,
          body,
          ...(method === 'PUT' ? { duplex: 'half' } : {}),
          redirect: 'error',
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : AbortSignal.timeout(timeoutMs),
        });
        if (!response || typeof response.status !== 'number') {
          throw new S3BackupError(operation);
        }
        if (response.status < 200 || response.status >= 300) {
          const status = response.status;
          try { await response.body?.cancel(); } catch { /* do not surface response details */ }
          const error = new S3BackupError(operation, status);
          if (RETRYABLE_STATUS_CODES.has(status) && attempt + 1 < MAX_ATTEMPTS) {
            await sleep(100 * (attempt + 1), signal);
            continue;
          }
          throw error;
        }
        return response;
      } catch (error) {
        if (body && typeof body.destroy === 'function') body.destroy();
        if (signal?.aborted) throw signal.reason || error;
        if (error instanceof S3BackupError) {
          if (error.status !== undefined && RETRYABLE_STATUS_CODES.has(error.status)
              && attempt + 1 < MAX_ATTEMPTS) {
            await sleep(100 * (attempt + 1), signal);
            continue;
          }
          throw error;
        }
        if (attempt + 1 < MAX_ATTEMPTS) {
          await sleep(100 * (attempt + 1), signal);
          continue;
        }
        throw new S3BackupError(operation);
      }
    }
    throw new S3BackupError(operation);
  }

  async function uploadFile(key, filePath) {
    checkKey(key);
    let payload;
    try {
      payload = await hashFile(filePath, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error;
      if (error instanceof S3BackupError) throw error;
      throw new S3BackupError('uploadFile');
    }
    const url = makeQueryUrl(baseUrl, bucket, key);
    await request('uploadFile', 'PUT', url, payload.payloadHash, {
      contentLength: payload.stat.size,
      makeBody: () => {
        const stream = fs.createReadStream(filePath);
        stream.once('open', async () => {
          try {
            const current = await fsp.stat(filePath);
            if (!validateFileIdentity(payload.stat, current)) stream.destroy(new Error('changed'));
          } catch {
            stream.destroy(new Error('unavailable'));
          }
        });
        return stream;
      },
    });
  }

  async function downloadFile(key, filePath) {
    checkKey(key);
    const url = makeQueryUrl(baseUrl, bucket, key);
    const response = await request('downloadFile', 'GET', url, EMPTY_SHA256);
    if (signal?.aborted) {
      try { await response.body?.cancel(); } catch { /* best-effort cancellation */ }
      throw signal.reason || new Error('Aborted');
    }
    if (!response.body) {
      throw new S3BackupError('downloadFile');
    }

    let tempPath;
    let handle;
    let destination;
    try {
      ({ tempPath, handle } = await createPrivateTemp(filePath));
      destination = fs.createWriteStream(tempPath, { fd: handle.fd, autoClose: false });
      await pipeline(
        Readable.fromWeb(response.body),
        destination,
        ...(signal ? [{ signal }] : []),
      );
      await handle.sync();
      await handle.close();
      handle = null;
      await publishTemp(tempPath, path.resolve(filePath));
      tempPath = null;
    } catch (error) {
      if (destination && !destination.destroyed) destination.destroy();
      try { await response.body.cancel(); } catch { /* best-effort cleanup */ }
      await removeTemp(tempPath, handle, { skipWipe: signal?.aborted });
      if (signal?.aborted) throw signal.reason || error;
      throw new S3BackupError('downloadFile');
    }
  }

  async function headObject(key) {
    checkKey(key);
    const url = makeQueryUrl(baseUrl, bucket, key);
    await request('headObject', 'HEAD', url, EMPTY_SHA256);
    return true;
  }

  async function listObjects(prefix = 'npay/archives/') {
    checkKey(prefix, true);
    const keys = [];
    let continuationToken = null;
    const seenTokens = new Set();
    do {
      const query = [['list-type', '2'], ['prefix', prefix]];
      if (continuationToken !== null) query.push(['continuation-token', continuationToken]);
      const url = makeQueryUrl(baseUrl, bucket, null, query);
      const response = await request('listObjects', 'GET', url, EMPTY_SHA256);
      let xml;
      try {
        xml = await response.text();
      } catch {
        throw new S3BackupError('listObjects');
      }
      const page = parseListResult(xml);
      keys.push(...page.keys);
      continuationToken = page.nextToken;
      if (continuationToken !== null) {
        if (seenTokens.has(continuationToken)) throw new S3BackupError('listObjects');
        seenTokens.add(continuationToken);
      }
    } while (continuationToken !== null);
    return keys;
  }

  return { uploadFile, downloadFile, headObject, listObjects };
}

module.exports = {
  S3BackupError,
  createS3Client,
  awsEncode,
  buildCanonicalRequest,
  buildStringToSign,
  deriveSignature,
};