// Whole flows on a fake Claude engine (no Claude usage): plan -> approve -> build -> merge, the concurrency cap,
// the usage-limit pause and resume, a restart in the middle of a task, and PM proposals that get rejected.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FAKE, tmp, makeRepo, git, startChild, killTree, agentOf, sleep } from './helpers.mjs';

const ENV = { AGENT_HUB_ENGINE: FAKE, AGENT_HUB_LIMIT_MIN_MS: '1500', AGENT_HUB_LIMIT_SLACK_MS: '500' };
const lastPmEntry = st => st.pm?.log.filter(e => e.blocks?.length).at(-1);

test('plan -> approve -> three workers (two at a time) -> all merged by autopilot', { timeout: 120000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    const plan = { summary: 'three files', output: 'a.txt, b.txt, c.txt in main', tasks: ['a', 'b', 'c'].map(x => ({ id: x, branch: `feat/${x}`, title: `file ${x}`, prompt: `SLEEP 1500\nWRITE ${x}.txt hello ${x}`, files: [`${x}.txt`] })) };
    s.send({ type: 'send', branch: '@pm', text: 'PLAN ' + JSON.stringify(plan) });
    const st = await s.waitState(st => lastPmEntry(st)?.blocks[0].type === 'plan', 30000, 'the plan');
    const entry = lastPmEntry(st);
    assert.equal(entry.blocks[0].tasks.length, 3);
    s.send({ type: 'pm_plan', entry: entry.id, block: 0, task: 'all' });
    let maxWorking = 0;
    const done = await s.waitState(st => { maxWorking = Math.max(maxWorking, st.working); return st.merged.filter(m => /^feat\//.test(m.branch)).length === 3; }, 90000, 'all three merged');
    assert.ok(maxWorking <= 2, `at most 2 workers at once (saw ${maxWorking})`);
    assert.ok(maxWorking >= 1);
    for (const x of ['a', 'b', 'c']) assert.equal(fs.readFileSync(path.join(repo, `${x}.txt`), 'utf8').trim(), `hello ${x}`);
    assert.equal(done.merged.length, 3);
  } finally { killTree(s); }
});

test('the usage limit pauses work (never "finished") and it resumes by itself after the reset', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data'), s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'start', branch: 'feat/lim', prompt: 'LIMIT\nWRITE lim.txt after the limit' });
    await s.waitState(st => agentOf(st, 'feat/lim')?.status === 'paused', 20000, 'paused');
    const paused = s.state;
    assert.equal(paused.plan.status, 'rejected');
    assert.ok(!paused.merged.some(m => m.branch === 'feat/lim'), 'nothing merged while paused');
    const lim = await s.waitFor(m => m.type === 'limit', 5000, 'the limit message for the hub');
    assert.ok(lim.resetsAt > Date.now() - 60000);
    await s.waitState(st => st.merged.some(m => m.branch === 'feat/lim'), 40000, 'resumed and merged');
    assert.equal(fs.readFileSync(path.join(repo, 'lim.txt'), 'utf8').trim(), 'after the limit');
    const log = fs.readFileSync(path.join(data, fs.readdirSync(data).find(f => f.startsWith('events-'))), 'utf8');
    assert.match(log, /"to":"paused"/); assert.match(log, /"kind":"limit"/); assert.match(log, /"kind":"merge"/);
  } finally { killTree(s); }
});

test('a restart in the middle of a task: the worker comes back with its task and finishes it', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data');
  let s = startChild('server.mjs', [repo], data, { ...ENV });
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false });
    s.send({ type: 'start', branch: 'feat/slow', prompt: 'SLEEP 2500\nWRITE slow.txt survived a restart' });
    await s.waitState(st => agentOf(st, 'feat/slow')?.status === 'running', 15000, 'running');
    await sleep(800); killTree(s); await sleep(500);
    const taskFile = fs.readdirSync(data).find(f => f.startsWith('tasks-'));
    assert.ok(taskFile, 'the task is on disk');
    assert.match(fs.readFileSync(path.join(data, taskFile), 'utf8'), /survived a restart/);
    s = startChild('server.mjs', [repo], data, { ...ENV });
    await s.waitFor(m => m.type === 'ready');
    const st = await s.waitState(st => agentOf(st, 'feat/slow')?.status === 'done', 40000, 'finished after the restart');
    assert.equal(agentOf(st, 'feat/slow').prompt, 'SLEEP 2500\nWRITE slow.txt survived a restart');
    assert.equal(git(repo, 'show', 'feat/slow:slow.txt'), 'survived a restart');
  } finally { killTree(s); }
});

test('a worker whose task was never saved is not resumed', { timeout: 60000 }, async () => {
  const repo = makeRepo(), data = tmp('data');
  const wt = path.join(path.dirname(repo), path.basename(repo) + '-worktrees', 'feat-ghost');
  git(repo, 'worktree', 'add', '-b', 'feat/ghost', wt);
  const s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    const st = await s.waitState(st => !!agentOf(st, 'feat/ghost'), 15000, 'restored');
    assert.equal(agentOf(st, 'feat/ghost').taskUnknown, true);
    s.send({ type: 'resume', branch: 'feat/ghost' });
    const t = await s.waitFor(m => m.type === 'toast' && m.error, 10000, 'a refusal');
    assert.match(t.msg, /task .* unknown/i);
  } finally { killTree(s); }
});

test('a bad PM proposal is rejected with reasons the PM can act on', { timeout: 60000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'send', branch: '@pm', text: 'PLAN ' + JSON.stringify({ summary: 'x', output: 'y', tasks: [{ id: 't1', branch: 'main', title: 'bad', prompt: 'short' }] }) });
    const st = await s.waitState(st => st.pm?.log.some(e => e.kind === 'text' && /TOOL ERROR/.test(e.text)), 20000, 'the tool error');
    const msg = st.pm.log.find(e => /TOOL ERROR/.test(e.text)).text;
    assert.match(msg, /not a usable branch name/);
    assert.ok(!st.pm.log.some(e => e.blocks?.length), 'nothing was put in front of the boss');
  } finally { killTree(s); }
});

test('a QA worker may only write test files', { timeout: 60000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false });
    s.send({ type: 'start', branch: 'qa/one', role: 'qa', prompt: 'WRITE test/a.test.js ok\nWRITE src/impl.js sneaky' });
    const st = await s.waitState(st => agentOf(st, 'qa/one')?.status === 'done', 20000, 'qa done');
    const said = agentOf(st, 'qa/one').log.filter(l => l.kind === 'text').map(l => l.text).join(' ');
    assert.match(said, /wrote test\/a\.test\.js/);
    assert.match(said, /could not write src\/impl\.js/);
  } finally { killTree(s); }
});

test('a sensitive project asks before every command and never merges by itself', { timeout: 90000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'level', value: 'sensitive' });
    s.send({ type: 'set_setting', key: 'askEdits', value: false });
    await s.waitState(st => st.settings.level === 'sensitive' && st.sandbox.on, 10000, 'sensitive + sandbox on');
    s.send({ type: 'start', branch: 'feat/s', prompt: 'RUN git status\nWRITE s.txt secret work' });
    const st = await s.waitState(st => agentOf(st, 'feat/s')?.status === 'waiting', 15000, 'asked even for a harmless command');
    assert.match(agentOf(st, 'feat/s').req.text, /git status/);
    s.send({ type: 'resolve', id: agentOf(st, 'feat/s').req.id, allow: true });
    await s.waitFor(m => m.type === 'toast' && /passed every check/.test(m.msg), 30000, 'ready, waiting for the boss');
    await sleep(4000);
    assert.ok(!s.state.merged.some(m => m.branch === 'feat/s'), 'not merged without the boss');
    s.send({ type: 'push', branch: 'feat/s' });
    const t = await s.waitFor(m => m.type === 'toast' && m.error && /pushing is turned off/.test(m.msg), 10000, 'push refused');
    assert.ok(t);
    s.send({ type: 'merge', branch: 'feat/s' });
    await s.waitState(st => st.merged.some(m => m.branch === 'feat/s'), 20000, 'merged after the boss clicks');
    assert.equal(git(repo, 'show', 'main:s.txt'), 'secret work');
  } finally { killTree(s); }
});

test('a secret blocks the merge until it is removed or confirmed, and the confirmation is logged', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data'), s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'autopilot', value: false });
    s.send({ type: 'start', branch: 'feat/key', prompt: "WRITE cfg.js const key = 'AKIAABCDEFGHIJKLMNOP';" });
    await s.waitState(st => agentOf(st, 'feat/key')?.status === 'done', 20000, 'done');
    s.send({ type: 'changes', branch: 'feat/key' });
    const ch = (await s.waitFor(m => m.type === 'changes' && m.branch === 'feat/key', 10000)).data;
    assert.equal(ch.gate.ok, false); assert.match(ch.gate.reason, /secret/);
    assert.equal(ch.findings.secrets[0].kind, 'AWS access key');
    const key = ch.findings.tip + ':' + ch.findings.secrets.map(x => `${x.kind}|${x.file}|${x.line ?? ''}`).sort().join(',');
    s.send({ type: 'gate_ack', branch: 'feat/key', what: 'secrets', key });
    await s.waitFor(m => m.type === 'toast' && /not a secret/.test(m.msg), 10000, 'confirmed');
    s.send({ type: 'merge', branch: 'feat/key' });
    await s.waitState(st => st.merged.some(m => m.branch === 'feat/key'), 20000, 'merged after confirming');
    s.send({ type: 'audit' });
    const audit = (await s.waitFor(m => m.type === 'audit', 10000)).items;
    assert.ok(audit.some(e => e.kind === 'confirm' && e.what === 'secrets'));
    assert.ok(audit.some(e => e.kind === 'merge' && e.agent === 'feat/key'));
  } finally { killTree(s); }
});

test('a task over its time budget is stopped, and Stop all stops everything', { timeout: 90000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'set_setting', key: 'taskTurns', value: 1 });
    s.send({ type: 'set_setting', key: 'maxAgents', value: 3 });
    s.send({ type: 'start', branch: 'feat/a', prompt: 'SLEEP 60000' });
    s.send({ type: 'start', branch: 'feat/b', prompt: 'SLEEP 60000' });
    await s.waitState(st => agentOf(st, 'feat/a')?.status === 'running' && agentOf(st, 'feat/b')?.status === 'running', 15000, 'both running');
    s.send({ type: 'stop_all' });
    const st = await s.waitState(st => agentOf(st, 'feat/a')?.status === 'idle' && agentOf(st, 'feat/b')?.status === 'idle', 15000, 'both stopped');
    assert.match(agentOf(st, 'feat/a').error, /Stop everything/);
    // budget: one turn allowed; a resumed agent that has used it is stopped
    s.send({ type: 'set_setting', key: 'taskTurns', value: 0 }); s.send({ type: 'set_setting', key: 'taskMinutes', value: 0 });
    s.send({ type: 'start', branch: 'feat/c', prompt: 'WRITE c.txt one' });
    await s.waitState(st => agentOf(st, 'feat/c')?.status === 'done', 15000, 'c done');
    s.send({ type: 'set_setting', key: 'taskTurns', value: 1 });
    s.send({ type: 'send', branch: 'feat/c', text: 'SLEEP 60000' });
    const st2 = await s.waitState(st => agentOf(st, 'feat/c')?.status === 'idle', 30000, 'stopped by budget');
    assert.match(agentOf(st2, 'feat/c').error, /budget/);
  } finally { killTree(s); }
});

test('a crash report about Agent Hub itself lands in its own PM chat', { timeout: 60000 }, async () => {
  const repo = makeRepo({ 'package.json': JSON.stringify({ name: 'agent-hub' }), 'main.mjs': '', 'hub.mjs': '' });
  const s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    const st0 = await s.waitState(st => st.self === true, 10000, 'knows it is Agent Hub\'s own project');
    assert.equal(st0.self, true);
    s.send({ type: 'self_report', where: 'window', text: "TypeError: Cannot read properties of undefined (reading 'x')", version: '1.0.42' });
    const st = await s.waitState(st => st.pm?.log.some(e => /reported a problem in its window/.test(e.text)), 10000, 'the note in the PM chat');
    assert.match(st.pm.log.find(e => /reported a problem/.test(e.text)).text, /TypeError/);
  } finally { killTree(s); }
});
