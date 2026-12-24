'use strict';
const crypto = require('crypto');

/**
 * Verify a digital signature for offline mesh reports.
 * For Sprint 3, if no publicKey is passed or stored in DB, we simulate a successful verification.
 */
function verifySignature(payload, signature, publicKey) {
  if (!publicKey) return signature === 'valid_sig'; // Mock for now until PKI is fully implemented in DB
  try {
    const verify = crypto.createVerify('SHA256');
    verify.update(typeof payload === 'string' ? payload : JSON.stringify(payload));
    verify.end();
    return verify.verify(publicKey, signature, 'base64');
  } catch (_err) {
    return false;
  }
}

function getQuickReplyHmacSecret(secret) {
  return String(secret || process.env.QUICK_REPLY_HMAC_SECRET || process.env.GOV_TOKEN || 'dev-quick-reply-hmac-secret');
}

/**
 * Sign a 1-Tap SMS quick-reply token bound to a real userId (`<userId>--<hmac16>`).
 * Uses `--` separator so the token strictly matches `/^[a-zA-Z0-9_-]{1,128}$/`.
 */
function signQuickReplyToken(userId, secret) {
  const uid = String(userId || '').trim();
  if (!uid || !/^[a-zA-Z0-9_-]{1,100}$/.test(uid)) {
    throw new Error('Invalid userId for quick-reply token');
  }
  const mac = crypto
    .createHmac('sha256', getQuickReplyHmacSecret(secret))
    .update(uid)
    .digest('hex')
    .slice(0, 16);
  return `${uid}--${mac}`;
}

/**
 * Verify a signed 1-Tap SMS quick-reply token using constant-time comparison.
 */
function verifyQuickReplyToken(token, secret) {
  const raw = String(token || '');
  const idx = raw.lastIndexOf('--');
  if (idx <= 0) return { valid: false, userId: null };
  const uid = raw.slice(0, idx);
  const sig = raw.slice(idx + 2);
  if (!/^[a-f0-9]{16}$/.test(sig)) return { valid: false, userId: null };
  const expected = crypto
    .createHmac('sha256', getQuickReplyHmacSecret(secret))
    .update(uid)
    .digest('hex')
    .slice(0, 16);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, userId: null };
  }
  return { valid: true, userId: uid };
}

module.exports = { verifySignature, signQuickReplyToken, verifyQuickReplyToken };
