// 归档保留原始字节，包括换行。压缩包和解压结果分别校验，避免在不同 Node 版本间要求重新压缩的字节相同。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const MAX_BYTES = 64 * 1024 * 1024;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function encode(bytes) {
  assert(Buffer.isBuffer(bytes) && bytes.length <= MAX_BYTES, 'Invalid evidence size');
  const gzip = gzipSync(bytes, { level: 9 });
  const entry = { bytes: bytes.length, sha256: sha256(bytes), gzipBytes: gzip.length, gzipSha256: sha256(gzip) };
  return { gzip, entry };
}

export function decode(gzip, entry) {
  assert(Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && entry.bytes <= MAX_BYTES, 'Invalid evidence size');
  assert.equal(gzip.length, entry.gzipBytes, 'Compressed evidence size mismatch');
  assert.equal(sha256(gzip), entry.gzipSha256, 'Compressed evidence SHA-256 mismatch');
  const bytes = gunzipSync(gzip, { maxOutputLength: Math.max(1, entry.bytes) });
  assert.equal(bytes.length, entry.bytes, 'Evidence size mismatch');
  assert.equal(sha256(bytes), entry.sha256, 'Evidence SHA-256 mismatch');
  return bytes;
}
