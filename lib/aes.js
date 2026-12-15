// AES-128 decryption of HLS segments (EXT-X-KEY METHOD=AES-128: the whole segment encrypted with
// AES-128-CBC and a plain key the playlist links to). Uses Node's crypto module, which is OpenSSL
// (process.versions.openssl). Written to cope with the ways real streams bend the rules:
// - keys sent as text (32 hex digits, or base64) instead of 16 raw bytes, or inline as data: URIs;
// - IVs written without 0x, shorter than 32 digits, or in lower or upper case;
// - segments whose last block has broken or missing PKCS#7 padding (OpenSSL's own padding check
//   would reject the whole segment), or that were cut short mid-block.
// This is not DRM: keys for DRM systems (FairPlay, Widevine…) are never sent as plain bytes.
import crypto from 'node:crypto';

export const OPENSSL_VERSION = process.versions.openssl;

// The 16-byte key from what the key address returned.
export function parseKey(body) {
  const buf = Buffer.from(body);
  if (buf.length === 16) return buf;
  const text = buf.toString('latin1').trim();
  if (/^(0x)?[0-9a-f]{32}$/i.test(text)) return Buffer.from(text.replace(/^0x/i, ''), 'hex');
  if (/^[A-Za-z0-9+/_-]{22}={0,2}$/.test(text)) {
    const k = Buffer.from(text, 'base64');
    if (k.length === 16) return k;
  }
  throw new Error("The stream's decryption key is not a valid AES-128 key.");
}

// A key given in the playlist itself: data:[type][;base64],<key>
export function dataUriKey(uri) {
  const m = /^data:([^,]*?)(;base64)?,(.*)$/is.exec(uri);
  if (!m) return null;
  const body = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'latin1');
  return parseKey(body);
}

// The IV from the playlist (hex, 0x optional), as 16 bytes.
export function parseIv(iv) {
  const hex = String(iv || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]{1,32}$/i.test(hex)) throw new Error('The stream has an invalid decryption IV.');
  return Buffer.from(hex.padStart(32, '0'), 'hex');
}

// Decrypts one segment. Padding is removed only when it is valid PKCS#7, so a segment with broken
// padding still yields its data instead of failing, and a partial last block is dropped.
export function decryptSegment(data, key, iv) {
  const whole = data.length - (data.length % 16);
  if (!whole) return Buffer.alloc(0);
  const d = crypto.createDecipheriv('aes-128-cbc', key, typeof iv === 'string' ? parseIv(iv) : iv);
  d.setAutoPadding(false);
  const out = Buffer.concat([d.update(data.subarray(0, whole)), d.final()]);
  const pad = out[out.length - 1];
  if (pad >= 1 && pad <= 16 && pad <= out.length && out.subarray(out.length - pad).every((b) => b === pad)) {
    return out.subarray(0, out.length - pad);
  }
  return out;
}
