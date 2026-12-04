const crypto = require('node:crypto');

const SUPPORT_ATTACHMENT_BUCKET = 'support-attachments';
const SUPPORT_ATTACHMENT_MAX_BYTES = 700 * 1024;
const MAX_DIMENSION = 4096;
const MAX_PIXELS = 12000000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_PER_WINDOW = 30;
const MIME_EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function imageDimensions(bytes, mime) {
  if (mime === 'image/png' && bytes.length >= 33 &&
      bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
    let idat = false;
    for (let i = 8; i + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(i);
      const type = bytes.toString('ascii', i + 4, i + 8);
      const end = i + length + 12;
      if (end > bytes.length || ['acTL', 'fcTL', 'fdAT'].includes(type)) return null;
      if (type === 'IDAT' && length > 0) idat = true;
      if (type === 'IEND') return idat && length === 0 && end === bytes.length
        ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : null;
      i = end;
    }
    return null;
  }
  if (mime === 'image/webp' && bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.readUInt32LE(4) + 8 === bytes.length && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = bytes.toString('ascii', 12, 16);
    const length = bytes.readUInt32LE(16);
    if (length + 20 > bytes.length) return null;
    if (chunk === 'VP8X' && length === 10 && !(bytes[20] & 2)) {
      return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
    }
    if (chunk === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
      const packed = bytes.readUInt32LE(21);
      return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
    }
    if (chunk === 'VP8 ' && length >= 10 && bytes.subarray(23, 26).equals(Buffer.from([157, 1, 42]))) {
      return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
    }
  }
  if (mime === 'image/jpeg' && bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 &&
      bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) {
    let i = 2;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    while (i + 3 < bytes.length && bytes[i++] === 0xff) {
      while (i < bytes.length && bytes[i] === 0xff) i++;
      if (i + 2 >= bytes.length) break;
      const marker = bytes[i++];
      if (marker === 0xda || marker === 0xd9) break;
      const length = bytes.readUInt16BE(i);
      if (length < 2 || i + length > bytes.length) break;
      if (sof.has(marker) && length >= 8) return [bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3)];
      i += length;
    }
  }
  return null;
}

function parseSupportImage(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { mime_type: mime, data_base64: encoded } = input;
  if (typeof mime !== 'string' || !Object.hasOwn(MIME_EXTENSIONS, mime) ||
      typeof encoded !== 'string' || !encoded || encoded.length > 4 * Math.ceil(SUPPORT_ATTACHMENT_MAX_BYTES / 3) ||
      encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > SUPPORT_ATTACHMENT_MAX_BYTES || bytes.toString('base64') !== encoded) return null;
  const dimensions = imageDimensions(bytes, mime);
  if (!dimensions || dimensions.some(n => n <= 0 || n > MAX_DIMENSION) ||
      dimensions[0] * dimensions[1] > MAX_PIXELS) return null;
  return { mime_type: mime, size_bytes: bytes.length, digest: crypto.createHash('sha256').update(bytes).digest('hex'), bytes };
}

function publicSupportAttachment(attachment) {
  if (!attachment || typeof attachment.mime_type !== 'string' || !Object.hasOwn(MIME_EXTENSIONS, attachment.mime_type) ||
      !Number.isSafeInteger(attachment.size_bytes) || attachment.size_bytes < 1 ||
      attachment.size_bytes > SUPPORT_ATTACHMENT_MAX_BYTES) return null;
  return { mime_type: attachment.mime_type, size_bytes: attachment.size_bytes };
}

function folderFor(uid) {
  return crypto.createHash('sha256').update(String(uid)).digest('hex');
}

function supportObjectKey(uid, mime) {
  return folderFor(uid) + '/' + crypto.randomUUID() + '.' + MIME_EXTENSIONS[mime];
}

function isSupportObjectOwned(key, uid, mime) {
  if (typeof key !== 'string') return false;
  const parts = key.split('/');
  return parts.length === 2 && parts[0] === folderFor(uid) &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/.test(parts[1]) &&
    parts[1].endsWith('.' + MIME_EXTENSIONS[mime]);
}

function supportUploadQuota(user, now = Date.now()) {
  const window = user.support_attachment_window;
  const ongoing = window && Number.isSafeInteger(window.started_at) && now >= window.started_at &&
    now - window.started_at < WINDOW_MS && Number.isSafeInteger(window.count) && window.count >= 0;
  const count = ongoing ? window.count : 0;
  if (count >= MAX_PER_WINDOW) return null;
  return { started_at: ongoing ? window.started_at : now, count: count + 1 };
}

function findSupportAttachment(user, id, limit) {
  if (!user || typeof id !== 'string' || !/^M[A-Za-z0-9_-]{1,100}$/.test(id)) return null;
  // Limit attachment access to the same window exposed by message history.
  const thread = Array.isArray(user.support_messages) ? user.support_messages : [];
  const message = thread.slice(-limit).find(m => m && m.id === id && m.from === 'user');
  const a = message && message.attachment;
  return publicSupportAttachment(a) && typeof a.digest === 'string' && /^[0-9a-f]{64}$/.test(a.digest) &&
    isSupportObjectOwned(a.object_key, user.uid, a.mime_type) ? a : null;
}

async function readBoundedImage(response, size) {
  if (!response.ok || !response.body) throw new Error('Support attachment unavailable');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > size) { await reader.cancel(); throw new Error('Unexpected attachment length'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  if (length !== size) throw new Error('Unexpected attachment length');
  return Buffer.concat(chunks, length);
}

module.exports = {
  SUPPORT_ATTACHMENT_BUCKET, SUPPORT_ATTACHMENT_MAX_BYTES, parseSupportImage, publicSupportAttachment,
  supportObjectKey, supportUploadQuota, findSupportAttachment, readBoundedImage,
};
