// Phone, part 2: notifications (what is worth one, the encryption), the pairing cookie, and the Home Screen app files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { notificationsFor } from '../core/notify.mjs';
import { encryptPayload, decryptPayload, validSubscription } from '../core/webpush.mjs';
import { FAKE, tmp, makeRepo, startChild, killTree } from './helpers.mjs';

const P = { id: 'p1', name: 'Shop' };
const st = (agents = {}, extra = {}) => ({ main: 'main', worktrees: Object.entries(agents).map(([br, a]) => ({ br, agent: { status: 'running', task: '', ...a } })), pm: { status: 'done', log: [] }, merged: [], plan: { status: 'allowed' }, ...extra });

test('notifications: only real news, each once', () => {
  assert.deepEqual(notificationsFor(P, null, st()), [], 'the first state after a start is the baseline');
  const ask = notificationsFor(P, st({ 'feat/a': {} }), st({ 'feat/a': { status: 'waiting', req: { id: 'r1', text: 'Run: npm test' } } }));
  assert.equal(ask.length, 1); assert.equal(ask[0].title, 'Shop: feat/a needs you'); assert.equal(ask[0].body, 'Wants to run: npm test'); assert.equal(ask[0].url, '#p/p1/team');
  assert.equal(notificationsFor(P, st({ 'feat/a': { req: { id: 'r1', text: 'x' } } }), st({ 'feat/a': { req: { id: 'r1', text: 'x' } } })).length, 0, 'the same request is not repeated');
  const done = notificationsFor(P, st({ 'feat/a': {} }), st({ 'feat/a': { status: 'done', task: 'Finished' } }));
  assert.equal(done[0].title, 'Shop: feat/a finished');
  const failed = notificationsFor(P, st({ 'feat/a': {} }), st({ 'feat/a': { status: 'idle', error: 'Invalid API key' } }));
  assert.equal(failed[0].title, 'Shop: feat/a stopped');
  assert.equal(notificationsFor(P, st({ 'feat/a': {} }), st({ 'feat/a': { status: 'idle', error: 'Stopped by "Stop everything"' } })).length, 0, 'a stop the boss asked for is not news');
  const reply = notificationsFor(P, st({}, { pm: { status: 'running', log: [{ id: 1, kind: 'user', text: 'hi' }] } }), st({}, { pm: { status: 'done', log: [{ id: 1, kind: 'user', text: 'hi' }, { id: 2, kind: 'text', text: 'Hello **boss**' }] } }));
  assert.equal(reply[0].title, 'Shop: the PM replied'); assert.equal(reply[0].body, 'Hello boss');
  assert.equal(notificationsFor(P, st({}, { pm: { status: 'running', log: [] } }), st({}, { pm: { status: 'running', log: [{ id: 2, kind: 'text', text: 'part' }] } })).length, 0, 'not while the PM is still replying');
  const plan = notificationsFor(P, st(), st({}, { pm: { status: 'done', log: [{ id: 3, kind: 'text', text: '', blocks: [{ type: 'plan', tasks: [{ state: 'todo', approved: false }, { state: 'todo', approved: false }] }] }] } }));
  assert.equal(plan[0].title, 'Shop: the PM needs your OK'); assert.match(plan[0].body, /2 proposals/);
  const merged = notificationsFor(P, st(), st({}, { merged: [{ branch: 'feat/a' }] }));
  assert.equal(merged[0].title, 'Shop: feat/a merged');
  const lim = notificationsFor(P, st(), st({}, { plan: { status: 'rejected', resetsAt: Date.now() + 3600000 } }));
  assert.equal(lim[0].title, 'Claude usage limit reached');
});

test('notification encryption matches the web push standard (RFC 8291 example) and only the phone can read it', () => {
  const sub = { endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } };
  const out = encryptPayload('When I grow up, I want to be a watermelon', sub, { senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', salt: 'DGv6ra1nlYgDCS1FRnbzlw' });
  assert.equal(out.toString('base64url'), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys(); const auth = crypto.randomBytes(16);
  const mine = { endpoint: 'https://fcm.googleapis.com/x', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
  assert.equal(decryptPayload(encryptPayload('{"title":"hi"}', mine), ua.getPrivateKey(), ua.getPublicKey(), auth), '{"title":"hi"}');
  assert.equal(validSubscription(mine), true);
  assert.equal(validSubscription({ endpoint: 'http://evil/x', keys: mine.keys }), false, 'only https push services');
});

function req(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch {} resolve({ status: res.statusCode, body: j, text: d, headers: res.headers }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}

test('pairing cookie, Home Screen app files, and phones registering for notifications', { timeout: 90000 }, async () => {
  const data = tmp('data'), port = 47000 + Math.floor(Math.random() * 900);
  fs.writeFileSync(path.join(data, 'remote.json'), JSON.stringify({ enabled: false, tokenHash: '', port }));
  const hub = startChild('hub.mjs', [], data, { AGENT_HUB_ENGINE: FAKE, AGENT_HUB_REMOTE_TEST_BIND: '127.0.0.1' });
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_remote_enable' });
    const token = (await hub.waitFor(m => m.type === 'remote' && m.link, 15000)).link.split('#t=')[1];
    const page = await req(port, 'GET', '/');
    assert.match(page.headers['content-security-policy'], /worker-src 'self'/); assert.match(page.text, /rel="manifest"/);
    assert.match((await req(port, 'GET', '/sw.js')).text, /showNotification/);
    assert.equal(JSON.parse((await req(port, 'GET', '/manifest.webmanifest')).text).display, 'standalone');
    assert.equal((await req(port, 'GET', '/icon.png')).headers['content-type'], 'image/png');
    // the key signs the phone in once; after that the cookie alone does
    const first = await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${token}` } });
    const cookie = String(first.headers['set-cookie'] || '');
    assert.match(cookie, /ah_pair=/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
    assert.ok(first.body.pushKey, 'the page gets the key it needs to subscribe');
    const byCookie = await req(port, 'GET', '/api/state', { headers: { cookie: cookie.split(';')[0] } });
    assert.equal(byCookie.status, 200, 'signed in by the cookie alone (the browser forgot its stored key)');
    assert.equal((await req(port, 'GET', '/api/state', { headers: { cookie: 'ah_pair=' + 'x'.repeat(43) } })).status, 401, 'a wrong cookie is refused');
    // notifications: a phone registers, and can remove itself again
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const sub = { endpoint: 'https://web.push.apple.com/QAbc', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
    assert.equal((await req(port, 'POST', '/api/push/subscribe', { headers: { authorization: `Bearer ${token}` }, body: { endpoint: 'http://evil', keys: {} } })).status, 400);
    assert.equal((await req(port, 'POST', '/api/push/subscribe', { headers: { authorization: `Bearer ${token}` }, body: sub })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'remote.json'), 'utf8')).push.length, 1);
    assert.equal((await req(port, 'POST', '/api/push/subscribe', { body: sub })).status, 401, 'only a paired phone can register');
    assert.equal((await req(port, 'POST', '/api/push/unsubscribe', { headers: { authorization: `Bearer ${token}` }, body: { endpoint: sub.endpoint } })).status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'remote.json'), 'utf8')).push.length, 0);
  } finally { killTree(hub); }
});
