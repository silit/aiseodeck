'use strict';
const crypto = require('crypto');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

/* ---------- secrets ---------- */
// SESSION_SECRET is the secret of this deployment. SESSION_SECRET_NEXT is set only while the app moves to a new
// secret, and holds the new one: new values are then encrypted and signed with it, and values made with either
// secret are accepted. Unset, or equal to SESSION_SECRET, everything works with SESSION_SECRET alone, as before.
function secretNow() { return process.env.SESSION_SECRET || ''; }
function secretNext() { const s = process.env.SESSION_SECRET_NEXT || ''; return s && s !== secretNow() ? s : ''; }
// For HMAC signatures. fallback: the fixed value the app has always signed with when SESSION_SECRET is not set.
function signingSecret(fallback) { return secretNext() || secretNow() || fallback; }
function verifyingSecrets(fallback) { return [secretNow() || fallback, secretNext()].filter(Boolean); }

/* ---------- encryption ---------- */
// AES-256-GCM. The key is the SHA-256 of a secret. A key id is 8 hex characters of a SHA-256 of the key with a
// fixed label: it tells which key encrypted a value and says nothing about the key or the secret.
const deriveKey = (secret) => crypto.createHash('sha256').update(secret).digest();
const keyId = (key) => crypto.createHash('sha256').update('key id:').update(key).digest('hex').slice(0, 8);
function keys() {
  const out = [];
  for (const [name, secret] of [['current', secretNow()], ['next', secretNext()]]) {
    if (!secret) continue;
    const key = deriveKey(secret);
    out.push({ name, key, id: keyId(key) });
  }
  return out;
}
// The ids of the keys this deployment has, for reports (never a key or a secret).
function keyIds() {
  const out = { SESSION_SECRET: null, SESSION_SECRET_NEXT: null };
  for (const k of keys()) out[k.name === 'next' ? 'SESSION_SECRET_NEXT' : 'SESSION_SECRET'] = k.id;
  return out;
}

// Output: iv.ciphertext.tag in base64url. A value encrypted with SESSION_SECRET_NEXT starts with "k<key id>:", so a
// deployment that has the new secret as its SESSION_SECRET finds the key by that id. Without SESSION_SECRET_NEXT the
// output has the same form as before, so an earlier version of this file still reads it.
function seal(obj) {
  const now = secretNow();
  if (!now) throw new Error('SESSION_SECRET is not set');
  const next = secretNext();
  const key = deriveKey(next || now);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const body = b64url(iv) + '.' + b64url(data) + '.' + b64url(cipher.getAuthTag());
  return next ? 'k' + keyId(key) + ':' + body : body;
}
function openWith(key, body) {
  try {
    const [iv, data, tag] = String(body).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, fromB64url(iv));
    decipher.setAuthTag(fromB64url(tag));
    const out = Buffer.concat([decipher.update(fromB64url(data)), decipher.final()]).toString('utf8');
    return { value: JSON.parse(out) };
  } catch (e) {
    return null;
  }
}
const KEY_ID = /^k([0-9a-f]{8}):/;
// { value, key: 'current' | 'next' } for the key that opens a value, or null when no key here opens it.
// A value with a key id is opened only with the key of that id. A value without one was written before key ids,
// or without SESSION_SECRET_NEXT: SESSION_SECRET is tried first, as before, then SESSION_SECRET_NEXT.
function unseal(token) {
  const s = String(token);
  const m = KEY_ID.exec(s);
  for (const k of keys()) {
    if (m && k.id !== m[1]) continue;
    const r = openWith(k.key, m ? s.slice(m[0].length) : s);
    if (r) return { value: r.value, key: k.name };
  }
  return null;
}
function open(token) { const r = unseal(token); return r ? r.value : null; }
// Which key opens a stored value: 'current' (SESSION_SECRET), 'next' (SESSION_SECRET_NEXT), or '' for none.
function sealedWith(token) { const r = unseal(token); return r ? r.key : ''; }
// The same content encrypted again the way seal() writes now, or null when no key here opens it.
function reseal(token) { const r = unseal(token); return r ? seal(r.value) : null; }

function random(bytes) { return b64url(crypto.randomBytes(bytes || 16)); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function timingEqual(a, b) {
  const A = Buffer.from(String(a)); const B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

module.exports = { seal, open, sealedWith, reseal, keyIds, signingSecret, verifyingSecrets, random, sha256, timingEqual, b64url };
