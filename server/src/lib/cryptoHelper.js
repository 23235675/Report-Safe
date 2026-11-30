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

module.exports = { verifySignature };
