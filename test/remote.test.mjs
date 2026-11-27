// Remote access (phone over Tailscale). In tests it binds to 127.0.0.1 instead of the Tailscale address.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { remoteAction } from '../core/remote.mjs';
import { FAKE, tmp, makeRepo, startChild, killTree, sleep } from './helpers.mjs';

test('the phone can do the boss\'s work on every project, and nothing outside its list', () => {
  const normal = { id: 'p1', sensitive: false }, sens = { id: 'p2', sensitive: true };
  assert.deepEqual(remoteAction({ type: 'stop_all' }), { type: 'hub_stop_all', by: 'remote' });
  assert.equal(remoteAction({ type: 'stop', branch: 'feat/x' }, sens).type, 'stop');
  assert.equal(remoteAction({ type: 'resolve', id: 'r1', allow: true }, normal).via, 'remote');
  assert.match(remoteAction({ type: 'pm', text: 'hi' }, normal).text, /from the boss's phone/);
  // sensitive projects too (the boss's choice): approvals and messages work from the phone
  assert.equal(remoteAction({ type: 'resolve', id: 'r1', allow: true }, sens).via, 'remote');
  assert.match(remoteAction({ type: 'pm', text: 'hi' }, sens).text, /from the boss's phone/);
  // working from the phone: approvals, plans, agent messages, merges (the merge gate still decides)
  assert.equal(remoteAction({ type: 'plan', entry: 5, block: 0, task: 'all' }, normal).type, 'pm_plan');
  assert.equal(remoteAction({ type: 'actions', entry: 5, block: 0, idx: 1, skip: true }, normal).skip, true);
  assert.equal(remoteAction({ type: 'merge', branch: 'feat/x' }, normal).type, 'merge');
  assert.match(remoteAction({ type: 'agent_send', branch: 'feat/x', text: 'hi' }, normal).text, /from the boss's phone/);
  for (const t of ['plan', 'actions', 'merge', 'agent_send', 'resume', 'review']) assert.doesNotThrow(() => remoteAction({ type: t, branch: 'feat/x', entry: 1, block: 0, task: 'all', idx: 0, text: 'x' }, sens), t);
  assert.throws(() => remoteAction({ type: 'merge', branch: '../x' }, normal), /Unknown branch/);
  for (const t of ['start', 'set_setting', 'push', 'delete', 'gate_ack', 'app_install', 'pm_plan', 'pm_act'])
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
    // a sensitive project can be worked on from the phone too; things outside the phone's list are still refused
    const msg = await req(port, 'POST', '/api/act', { headers: { authorization: `Bearer ${token}` }, body: { type: 'pm', project: p.id, text: 'hello' } });
    assert.equal(msg.status, 200);
    const setting = await req(port, 'POST', '/api/act', { headers: { authorization: `Bearer ${token}` }, body: { type: 'set_setting', project: p.id, key: 'level', value: 'normal' } });
    assert.equal(setting.status, 403, 'settings can never be changed from the phone');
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

test('working from the phone: chat with the PM, approve its plan, open an agent, merge', { timeout: 120000 }, async () => {
  const data = tmp('data'), port = 47000 + Math.floor(Math.random() * 900);
  fs.writeFileSync(path.join(data, 'remote.json'), JSON.stringify({ enabled: false, tokenHash: '', port }));
  const hub = startChild('hub.mjs', [], data, { AGENT_HUB_ENGINE: FAKE, AGENT_HUB_REMOTE_TEST_BIND: '127.0.0.1' });
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_add', path: makeRepo(), name: 'shop' });
    const added = await hub.waitFor(m => m.type === 'hub_added');
    await hub.waitFor(m => m.type === 'state' && m.project === added.id, 30000);
    hub.send({ type: 'set_setting', key: 'autopilot', value: false, project: added.id });
    hub.send({ type: 'hub_remote_enable' });
    const token = (await hub.waitFor(m => m.type === 'remote' && m.link, 15000)).link.split('#t=')[1];
    const H = { authorization: `Bearer ${token}` };
    const plan = { summary: 's', output: 'o', tasks: [{ id: 't1', branch: 'feat/page', title: 'Page', prompt: 'WRITE page.html a page for the shop' }] };
    assert.equal((await req(port, 'POST', '/api/act', { headers: H, body: { type: 'pm', project: added.id, text: 'PLAN ' + JSON.stringify(plan) } })).status, 200);
    let chat; for (let i = 0; i < 40; i++) { chat = (await req(port, 'GET', `/api/chat?project=${added.id}`, { headers: H })).body; if (chat.items.some(e => e.from === 'card')) break; await sleep(300); }
    assert.ok(chat.items.some(e => e.from === 'boss' && e.phone && /^PLAN /.test(e.text)), 'my own message is in the chat, marked as from the phone');
    const card = chat.items.find(e => e.from === 'card').card;
    assert.equal(card.type, 'plan'); assert.equal(card.tasks[0].id, 't1');
    assert.equal((await req(port, 'POST', '/api/act', { headers: H, body: { type: 'plan', project: added.id, entry: card.entry, block: card.block, task: 'all' } })).status, 200);
    let ag; for (let i = 0; i < 60; i++) { const r = await req(port, 'GET', `/api/agent?project=${added.id}&branch=feat/page`, { headers: H }); if (r.status === 200 && r.body.status === 'done') { ag = r.body; break; } await sleep(300); }
    assert.ok(ag, 'the agent started from the phone and finished'); assert.ok(ag.items.some(e => e.from === 'agent'));
    assert.equal((await req(port, 'POST', '/api/act', { headers: H, body: { type: 'merge', project: added.id, branch: 'feat/page' } })).status, 200);
    let merged = 0; for (let i = 0; i < 40 && !merged; i++) { merged = (await req(port, 'GET', '/api/state', { headers: H })).body.projects[0].merged; await sleep(300); }
    assert.equal(merged, 1, 'merged from the phone (through the merge gate)');
  } finally { killTree(hub); }
});
