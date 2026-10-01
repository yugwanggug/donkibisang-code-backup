'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const MAGIC = Buffer.from('NPAYBK01', 'ascii');
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;
const MINIMUM_FILE_BYTES = HEADER_BYTES + TAG_BYTES;
const KEY_BYTES = 32;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

class BackupCryptoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupCryptoError';
  }
}

function invalid(operation) {
  return new BackupCryptoError(`Invalid backup ${operation} input`);
}

function validateOptions(options, operation) {
  if (!options || typeof options !== 'object'
      || typeof options.inputPath !== 'string' || !options.inputPath
      || typeof options.outputPath !== 'string' || !options.outputPath
      || typeof options.passphrase !== 'string' || options.passphrase.length < 16) {
    throw invalid(operation);
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || new Error('Aborted');
}

function deriveKey(passphrase, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function writeAll(handle, data) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, null);
    if (!bytesWritten) throw new Error('write failed');
    offset += bytesWritten;
  }
}

async function readExact(handle, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error('unexpected end of file');
    offset += bytesRead;
  }
  return buffer;
}

async function makePrivateTemp(directory) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tempPath = path.join(directory, `.npay-backup-${crypto.randomBytes(16).toString('hex')}.tmp`);
    let handle;
    try {
      handle = await fsp.open(tempPath, 'wx', 0o600);
      await handle.chmod(0o600);
      return { tempPath, handle };
    } catch (error) {
      if (handle) await closeQuietly(handle);
      if (error && error.code !== 'EEXIST') await wipeAndRemove(tempPath);
      if (!error || error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('temporary file unavailable');
}

async function refuseExistingOutput(outputPath) {
  try {
    await fsp.lstat(outputPath);
    throw new BackupCryptoError('Backup output already exists');
  } catch (error) {
    if (error instanceof BackupCryptoError) throw error;
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

async function wipeAndRemove(filePath, { skipWipe = false } = {}) {
  if (!filePath) return;
  let handle;
  try {
    if (!skipWipe) {
      handle = await fsp.open(filePath, 'r+');
      const { size } = await handle.stat();
      const zeros = Buffer.alloc(64 * 1024);
      let offset = 0;
      while (offset < size) {
        const length = Math.min(zeros.length, size - offset);
        const { bytesWritten } = await handle.write(zeros, 0, length, offset);
        if (!bytesWritten) break;
        offset += bytesWritten;
      }
      await handle.sync();
    }
  } catch {
    // Unlink is still attempted if overwriting is unavailable.
  } finally {
    if (handle) {
      try { await handle.close(); } catch { /* best-effort cleanup */ }
    }
    try { await fsp.unlink(filePath); } catch { /* best-effort cleanup */ }
  }
}

async function closeQuietly(handle) {
  if (!handle) return;
  try { await handle.close(); } catch { /* best-effort cleanup */ }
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
      // Preserve the original failure; cleanup will remove the private temporary link.
    }
    throw error;
  }
}

async function encryptFile(options) {
  validateOptions(options, 'encryption');
  const outputPath = path.resolve(options.outputPath);
  const directory = path.dirname(outputPath);
  let inputHandle;
  let outputHandle;
  let tempPath;
  let key;
  let source;
  let destination;

  try {
    throwIfAborted(options.signal);
    await refuseExistingOutput(outputPath);
    inputHandle = await fsp.open(options.inputPath, 'r');
    const inputStat = await inputHandle.stat();
    if (!inputStat.isFile()) throw new Error('invalid input');

    const salt = crypto.randomBytes(SALT_BYTES);
    const iv = crypto.randomBytes(IV_BYTES);
    const header = Buffer.concat([MAGIC, salt, iv]);
    key = await deriveKey(options.passphrase, salt);
    throwIfAborted(options.signal);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);

    ({ tempPath, handle: outputHandle } = await makePrivateTemp(directory));
    await writeAll(outputHandle, header);
    source = inputHandle.createReadStream({ autoClose: false });
    destination = fs.createWriteStream(tempPath, { fd: outputHandle.fd, autoClose: false });
    await pipeline(
      source,
      cipher,
      destination,
      ...(options.signal ? [{ signal: options.signal }] : []),
    );
    throwIfAborted(options.signal);
    await writeAll(outputHandle, cipher.getAuthTag());
    await outputHandle.sync();
    await outputHandle.close();
    outputHandle = null;
    await inputHandle.close();
    inputHandle = null;

    throwIfAborted(options.signal);
    await publishTemp(tempPath, outputPath);
    tempPath = null;
  } catch (error) {
    if (source && !source.destroyed) source.destroy();
    if (destination && !destination.destroyed) destination.destroy();
    await closeQuietly(outputHandle);
    await closeQuietly(inputHandle);
    await wipeAndRemove(tempPath, { skipWipe: options.signal?.aborted });
    if (error instanceof BackupCryptoError) throw error;
    throw new BackupCryptoError('Backup encryption failed');
  } finally {
    if (key) key.fill(0);
  }
}

async function decryptFile(options) {
  validateOptions(options, 'decryption');
  const outputPath = path.resolve(options.outputPath);
  const directory = path.dirname(outputPath);
  let inputHandle;
  let outputHandle;
  let tempPath;
  let key;
  let source;
  let destination;

  try {
    throwIfAborted(options.signal);
    await refuseExistingOutput(outputPath);
    inputHandle = await fsp.open(options.inputPath, 'r');
    const inputStat = await inputHandle.stat();
    if (!inputStat.isFile() || inputStat.size < MINIMUM_FILE_BYTES) {
      throw new Error('invalid encrypted file');
    }

    const header = await readExact(inputHandle, HEADER_BYTES, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new Error('invalid encrypted file');
    }
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES);
    const iv = header.subarray(MAGIC.length + SALT_BYTES);
    const tag = await readExact(inputHandle, TAG_BYTES, inputStat.size - TAG_BYTES);
    key = await deriveKey(options.passphrase, salt);
    throwIfAborted(options.signal);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);

    ({ tempPath, handle: outputHandle } = await makePrivateTemp(directory));
    source = inputHandle.createReadStream({
      start: HEADER_BYTES,
      end: inputStat.size - TAG_BYTES - 1,
      autoClose: false,
    });
    destination = fs.createWriteStream(tempPath, { fd: outputHandle.fd, autoClose: false });
    await pipeline(
      source,
      decipher,
      destination,
      ...(options.signal ? [{ signal: options.signal }] : []),
    );
    throwIfAborted(options.signal);
    await outputHandle.sync();
    await outputHandle.close();
    outputHandle = null;
    await inputHandle.close();
    inputHandle = null;

    throwIfAborted(options.signal);
    await publishTemp(tempPath, outputPath);
    tempPath = null;
  } catch (error) {
    if (source && !source.destroyed) source.destroy();
    if (destination && !destination.destroyed) destination.destroy();
    await closeQuietly(outputHandle);
    await closeQuietly(inputHandle);
    await wipeAndRemove(tempPath, { skipWipe: options.signal?.aborted });
    if (error instanceof BackupCryptoError) throw error;
    throw new BackupCryptoError('Backup decryption failed');
  } finally {
    if (key) key.fill(0);
  }
}

module.exports = {
  BackupCryptoError,
  encryptFile,
  decryptFile,
};