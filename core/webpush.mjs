// Web Push (RFC 8030 / 8291 / 8292) without any extra library: notifications to the boss's phone, through the phone
// maker's own push service (for an iPhone, Apple's), encrypted end to end so the push service can't read them.
import crypto from 'node:crypto';
import https from 'node:https';

const b64u = buf => Buffer.from(buf).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');

// A new VAPID key pair (identifies this Agent Hub to push services). Kept with the remote-access settings.
export function newVapidKeys() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}
function vapidPrivateKeyObject({ publicKey, privateKey }) {
  const pub = unb64u(publicKey);
  return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64u(unb64u(privateKey)), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
}
// The Authorization header for one push service (RFC 8292).
export function vapidHeader(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: vapidPrivateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// Encrypt a payload for one subscription (RFC 8291, aes128gcm). Returns the request body.
export function encryptPayload(payload, sub, test = {}) { // test: fixed sender key and salt, only for the RFC example
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1'); if (test.senderPrivate) ecdh.setPrivateKey(unb64u(test.senderPrivate)); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const salt = test.salt ? unb64u(test.salt) : crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}

// Send one notification. Resolves { status } (201 = delivered to the push service; 404/410 = subscription gone).
export function sendPush(sub, data, keys, subject, { ttl = 86400, urgency = 'high' } = {}) {
  return new Promise(resolve => {
    let url; try { url = new URL(sub.endpoint); } catch { return resolve({ status: 0, error: 'bad endpoint' }); }
    if (url.protocol !== 'https:') return resolve({ status: 0, error: 'not https' });
    const body = encryptPayload(JSON.stringify(data), sub);
    const req = https.request(url, { method: 'POST', timeout: 15000, headers: {
      'content-type': 'application/octet-stream', 'content-encoding': 'aes128gcm', 'content-length': body.length,
      ttl: String(ttl), urgency, authorization: vapidHeader(sub.endpoint, keys, subject) } }, res => {
      let t = ''; res.on('data', d => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, error: res.statusCode >= 300 ? t.slice(0, 200) : '' }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => resolve({ status: 0, error: e.message }));
    req.end(body);
  });
}

// What the push services accept as a subscription (from the phone). Anything else is refused.
export function validSubscription(s) {
  try {
    const u = new URL(s.endpoint);
    return u.protocol === 'https:' && s.endpoint.length < 2000 && unb64u(s.keys.p256dh).length === 65 && unb64u(s.keys.auth).length === 16;
  } catch { return false; }
}

// For tests: decrypt what encryptPayload produced, with the phone's private key (RFC 8291, receiver side).
export function decryptPayload(body, uaPrivateKey, uaPublic, authSecret) {
  const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.setPrivateKey(uaPrivateKey);
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hmac(hmac(authSecret, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return pt.subarray(0, pt.lastIndexOf(2)).toString();
}
