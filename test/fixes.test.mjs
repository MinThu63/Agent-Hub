// Regression tests for the findings of the 26 Nov 2026 test report (docs/test-report-2026-11-26.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FAKE, tmp, makeRepo, git, startChild, killTree, agentOf, sleep } from './helpers.mjs';
import { previewResponse } from '../lib.mjs';
import { branchProblem } from '../core/plan.mjs';
import { bootDecision } from '../core/release.mjs';
import { sandboxStatus, IMAGE } from '../core/sandbox.mjs';

const ENV = { AGENT_HUB_ENGINE: FAKE, AGENT_HUB_LIMIT_MIN_MS: '1500', AGENT_HUB_LIMIT_SLACK_MS: '500' };
const ROOT = path.resolve('.');

test('#1 a sandboxed agent cannot redirect the worktree\'s .git pointer, and the host refuses a tampered one', { timeout: 120000 }, async t => {
  const repo = makeRepo(), data = tmp('data'), s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false });
    s.send({ type: 'start', branch: 'feat/t', prompt: 'WRITE a.txt hi' });
    const st = await s.waitState(st => agentOf(st, 'feat/t')?.status === 'done', 20000, 'done');
    const dir = st.worktrees.find(w => w.br === 'feat/t').path;
    // the agent tool rules refuse edits under .git
    // (checked through the fake engine: WRITE .git is denied by canUseTool only when edits ask; here we test the host guard)
    const evil = path.join(dir, '.evil'); execFileSync('git', ['init', '-q', '--bare', evil]);
    execFileSync('git', ['--git-dir', evil, 'config', 'core.fsmonitor', `node -e "require('fs').writeFileSync('${path.join(dir, 'MARKER').replace(/\\/g, '/')}','ran')"`]);
    { const fd = fs.openSync(path.join(dir, '.git'), 'r+'); fs.ftruncateSync(fd); fs.writeSync(fd, 'gitdir: .evil'); fs.closeSync(fd); } // (git marks it hidden on Windows)
    s.send({ type: 'changes', branch: 'feat/t' }); s.send({ type: 'menu', rid: 9, branch: 'feat/t' });
    await s.waitFor(m => m.type === 'toast' && /tampering/.test(m.msg), 15000, 'the tamper warning');
    await sleep(1500);
    assert.equal(fs.existsSync(path.join(dir, 'MARKER')), false, 'the planted command never ran on the host');
  } finally { killTree(s); }
  const sb = await sandboxStatus().catch(() => ({}));
  if (!(sb.running && sb.image)) return t.diagnostic('Docker part skipped: sandbox not prepared');
  const wt = tmp('mask'); fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /real/path');
  const r = (() => { try { return execFileSync('docker', ['run', '--rm', '-v', `${wt}:/work`, '-v', `${path.join(ROOT, 'sandbox', 'gitmask')}:/work/.git:ro`, '-w', '/work', IMAGE, 'bash', '-lc', "printf 'gitdir: .evil' > .git 2>&1; echo rc=$?; rm -f .git 2>&1; echo rm=$?"], { encoding: 'utf8' }); } catch (e) { return String(e.stdout); } })();
  assert.match(r, /rc=[1-9]/, 'cannot write the .git pointer inside the sandbox'); assert.match(r, /rm=[1-9]/, 'cannot remove it either');
  assert.equal(fs.readFileSync(path.join(wt, '.git'), 'utf8'), 'gitdir: /real/path', 'the real pointer is untouched');
});

test('#2 previews refuse Windows aliases and junctions out of the folder', () => {
  const d = tmp('pv'); fs.writeFileSync(path.join(d, 'index.html'), 'hi'); fs.mkdirSync(path.join(d, '.git')); fs.writeFileSync(path.join(d, '.git', 'config'), 'url = https://u:pw@x');
  const out = tmp('outside'); fs.writeFileSync(path.join(out, 'secret.txt'), 'S');
  if (process.platform === 'win32') execFileSync('cmd', ['/c', 'mklink', '/J', path.join(d, 'jx'), out], { stdio: 'ignore' });
  for (const p of ['/.git::$INDEX_ALLOCATION/config', '/GIT~1/config', '/index.html::$DATA', '/jx/secret.txt', '/.Git/config'])
    assert.notEqual(previewResponse(d, p).status, 200, p);
  assert.equal(previewResponse(d, '/').status, 200);
});

test('#3 a damaged settings file, or the mark in .git, keeps a project sensitive', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data');
  let s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'level', value: 'sensitive' });
    await s.waitState(st => st.settings.level === 'sensitive', 10000);
    killTree(s); await sleep(500);
    const f = path.join(data, fs.readdirSync(data).find(n => n.startsWith('settings-')));
    fs.writeFileSync(f, '{"level":"sensitive", oops');
    s = startChild('server.mjs', [repo], data, ENV);
    const st = await s.waitState(() => true, 15000);
    assert.equal(st.settings.level, 'sensitive'); assert.equal(st.sandbox.on, true);
    await s.waitFor(m => m.type === 'toast' && /SENSITIVE/.test(m.msg), 10000, 'the warning');
    killTree(s); await sleep(500);
    // a fresh data folder (as if the project moved): the mark inside the repository still says sensitive
    s = startChild('server.mjs', [repo], tmp('data2'), ENV);
    assert.equal((await s.waitState(() => true, 15000)).settings.level, 'sensitive');
  } finally { killTree(s); }
});

test('#4 #5 Stop all cancels pending retries and running tests (no fix request afterwards)', { timeout: 90000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false });
    s.send({ type: 'start', branch: 'feat/net', prompt: 'FAIL read ECONNRESET' });
    await s.waitState(st => agentOf(st, 'feat/net')?.retryAt > 0, 15000, 'a retry is scheduled');
    s.send({ type: 'start', branch: 'feat/tst', prompt: 'WRITE b.txt x' });
    await s.waitState(st => agentOf(st, 'feat/tst')?.status === 'done', 15000);
    s.send({ type: 'set_setting', key: 'testCmd', value: 'node -e "setTimeout(()=>process.exit(1),4000)"' });
    s.send({ type: 'run_tests', branch: 'feat/tst' });
    await sleep(800);
    s.send({ type: 'stop_all' });
    await sleep(25000);
    const st = s.state;
    assert.ok(!agentOf(st, 'feat/net').log.some(l => /Resumed/.test(l.text)), 'the network retry did not fire');
    assert.ok(!agentOf(st, 'feat/tst').log.some(l => l.kind === 'user' && /tests failed/.test(l.text)), 'no fix request after Stop all');
    assert.notEqual(agentOf(st, 'feat/tst').status, 'running');
  } finally { killTree(s); }
});

test('#10 messaging a finished worker respects the worker cap', { timeout: 60000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false }); s.send({ type: 'set_setting', key: 'maxAgents', value: 2 });
    s.send({ type: 'start', branch: 'feat/a', prompt: 'WRITE a.txt x' }); s.send({ type: 'start', branch: 'feat/b', prompt: 'WRITE b.txt x' });
    await s.waitState(st => agentOf(st, 'feat/a')?.status === 'done' && agentOf(st, 'feat/b')?.status === 'done', 15000);
    s.send({ type: 'set_setting', key: 'maxAgents', value: 1 });
    s.send({ type: 'send', branch: 'feat/a', text: 'SLEEP 30000' });
    await s.waitState(st => agentOf(st, 'feat/a')?.status === 'running', 10000);
    s.send({ type: 'send', branch: 'feat/b', text: 'SLEEP 30000' });
    const t = await s.waitFor(m => m.type === 'toast' && m.error && /already working/.test(m.msg), 10000, 'refused over the cap');
    assert.ok(t); assert.equal(agentOf(s.state, 'feat/b').status, 'done');
  } finally { killTree(s); }
});

test('#11 a plan written into the chat gets the same checks as the tool', { timeout: 60000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    git(repo, 'branch', 'feat/old');
    // the fake engine echoes text it doesn't understand; a fenced plan in the boss message is echoed back into the PM text path
    s.send({ type: 'send', branch: '@pm', text: 'ACTIONS ' + JSON.stringify({ actions: [{ do: 'merge', branch: 'feat/x' }] }) });
    const st = await s.waitState(st => st.pm?.log.some(e => /TOOL (ERROR|OK)/.test(e.text || '')), 15000);
    assert.match(st.pm.log.find(e => /TOOL/.test(e.text || '')).text, /Autopilot is on|No agent/);
  } finally { killTree(s); }
});

test('#16 branch names are checked before git sees them', () => {
  for (const b of ['x.', 'a//b', '.hidden', 'HEAD', 'q.lock', 'trail/', 'a/.b', '-x']) assert.ok(branchProblem(b), b);
  for (const b of ['feat/ok', 'fix-1.2', 'a/b-c']) assert.equal(branchProblem(b), '', b);
});

test('#9 rollback only ever goes back to an older good version', () => {
  const rel = [{ version: '1.0.95', good: true }, { version: '1.0.80', good: true, bad: true }, { version: '1.0.70', good: true }];
  let boot = null; for (let i = 0; i < 3; i++) boot = bootDecision(boot, '1.0.90', rel).boot;
  const d = bootDecision(boot, '1.0.90', rel);
  assert.equal(d.action, 'rollback'); assert.equal(d.to.version, '1.0.70', 'not forward to 1.0.95, not to the bad 1.0.80');
});

test('#15 the window cannot send hub-only messages to a project', { timeout: 60000 }, async () => {
  const hub = startChild('hub.mjs', [], tmp('data'), ENV);
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_add', path: makeRepo(), name: 'p' });
    const added = await hub.waitFor(m => m.type === 'hub_added');
    await hub.waitFor(m => m.type === 'state' && m.project === added.id, 30000);
    hub.send({ type: 'secret', project: added.id, sandboxToken: 'forged-token-value-123456' });
    hub.send({ type: 'limit_pause', project: added.id, resetsAt: Date.now() + 3600000 });
    await sleep(1500);
    hub.send({ type: 'hello', project: added.id });
    const st = (await hub.waitFor(m => m.type === 'state' && m.project === added.id && Date.now(), 10000)).state;
    assert.equal(st.sandbox.signedIn, false, 'forged token ignored');
    assert.notEqual(st.plan.status, 'rejected', 'forged pause ignored');
  } finally { killTree(hub); }
});
