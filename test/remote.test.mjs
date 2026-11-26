// Remote access (phone over Tailscale). In tests it binds to 127.0.0.1 instead of the Tailscale address.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { remoteAction } from '../core/remote.mjs';
import { FAKE, tmp, makeRepo, startChild, killTree, sleep } from './helpers.mjs';

test('the phone can only do a few things, and nothing but stop on a sensitive project', () => {
  const normal = { id: 'p1', sensitive: false }, sens = { id: 'p2', sensitive: true };
  assert.deepEqual(remoteAction({ type: 'stop_all' }), { type: 'hub_stop_all', by: 'remote' });
  assert.equal(remoteAction({ type: 'stop', branch: 'feat/x' }, sens).type, 'stop');
  assert.equal(remoteAction({ type: 'resolve', id: 'r1', allow: true }, normal).via, 'remote');
  assert.match(remoteAction({ type: 'pm', text: 'hi' }, normal).text, /from the boss's phone/);
  assert.throws(() => remoteAction({ type: 'resolve', id: 'r1', allow: true }, sens), /sensitive/);
  assert.throws(() => remoteAction({ type: 'pm', text: 'hi' }, sens), /sensitive/);
  for (const t of ['merge', 'start', 'set_setting', 'push', 'delete', 'gate_ack', 'app_install'])
    assert.throws(() => remoteAction({ type: t }, normal), /not available remotely/, t);
});

function req(port, method, p, { headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: host || `127.0.0.1:${port}`, ...headers, ...(body ? { 'content-type': 'application/json' } : {}) } }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch {} resolve({ status: res.statusCode, body: j, text: d, headers: res.headers }); });
    });
    r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
  });
}

test('remote access: pairing, tokens, other websites, lockout, and view-only sensitive projects', { timeout: 120000 }, async () => {
  const data = tmp('data'), port = 47000 + Math.floor(Math.random() * 900);
  fs.writeFileSync(path.join(data, 'remote.json'), JSON.stringify({ enabled: false, tokenHash: '', port }));
  const hub = startChild('hub.mjs', [], data, { AGENT_HUB_ENGINE: FAKE, AGENT_HUB_REMOTE_TEST_BIND: '127.0.0.1' });
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_add', path: makeRepo(), name: 'secret-proj' });
    const added = await hub.waitFor(m => m.type === 'hub_added');
    await hub.waitFor(m => m.type === 'projects' && m.list.some(x => x.id === added.id && x.status === 'online'), 40000);
    hub.send({ type: 'set_setting', key: 'level', value: 'sensitive', project: added.id });
    await hub.waitFor(m => m.type === 'state' && m.project === added.id && m.state.settings.level === 'sensitive', 15000);

    // off by default: nothing listens
    await assert.rejects(req(port, 'GET', '/'));
    hub.send({ type: 'hub_remote_enable' });
    const on = await hub.waitFor(m => m.type === 'remote' && (m.link || m.error), 15000);
    assert.ok(on.link, on.error); const token = on.link.split('#t=')[1];
    assert.match(on.link, new RegExp(`^http://127\\.0\\.0\\.1:${port}/#t=`));

    const page = await req(port, 'GET', '/');
    assert.equal(page.status, 200); assert.match(page.headers['content-security-policy'], /connect-src 'self'/);
    assert.equal((await req(port, 'GET', '/api/state')).status, 401, 'no token');
    assert.equal((await req(port, 'GET', '/api/state', { headers: { authorization: 'Bearer nope' } })).status, 401, 'wrong token');
    assert.equal((await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' } })).status, 403, 'another website');
    assert.equal((await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${token}` }, host: `evil.example:${port}` })).status, 421, 'DNS rebinding');

    const st = await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${token}` } });
    assert.equal(st.status, 200); const p = st.body.projects.find(x => x.name === 'secret-proj');
    assert.equal(p.sensitive, true);
    const refused = await req(port, 'POST', '/api/act', { headers: { authorization: `Bearer ${token}` }, body: { type: 'pm', project: p.id, text: 'merge everything' } });
    assert.equal(refused.status, 403); assert.match(refused.body.error, /sensitive/);
    const merge = await req(port, 'POST', '/api/act', { headers: { authorization: `Bearer ${token}` }, body: { type: 'merge', project: p.id, branch: 'x' } });
    assert.equal(merge.status, 403);
    const stop = await req(port, 'POST', '/api/act', { headers: { authorization: `Bearer ${token}` }, body: { type: 'stop_all' } });
    assert.equal(stop.status, 200);
    await hub.waitFor(m => m.type === 'toast' && /Stopped everything/.test(m.msg), 10000, 'stop all reached the project');

    // a new link unpairs the old one; repeated wrong tokens lock the address out
    hub.send({ type: 'hub_remote_rotate' });
    const rot = await hub.waitFor(m => m.type === 'remote' && m.link && m.link !== on.link, 15000);
    assert.equal((await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${token}` } })).status, 401, 'old link no longer works');
    for (let i = 0; i < 5; i++) await req(port, 'GET', '/api/state', { headers: { authorization: 'Bearer wrong' } });
    assert.equal((await req(port, 'GET', '/api/state', { headers: { authorization: `Bearer ${rot.link.split('#t=')[1]}` } })).status, 429, 'locked out after 5 wrong tries');

    hub.send({ type: 'hub_remote_disable' });
    await hub.waitFor(m => m.type === 'remote' && m.enabled === false, 10000);
    await sleep(300); await assert.rejects(req(port, 'GET', '/'), 'off again: nothing listens');
    const audit = fs.readFileSync(path.join(data, 'remote-audit.jsonl'), 'utf8');
    assert.match(audit, /remote_on/); assert.match(audit, /remote_denied/); assert.match(audit, /remote_action/); assert.match(audit, /remote_off/);
  } finally { killTree(hub); }
});
