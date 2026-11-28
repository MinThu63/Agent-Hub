// Phase 9: measuring how tasks go, lessons, version comparison, and the retrospective.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { outcomeOf, summarize, compareVersions, report } from '../core/metrics.mjs';
import { Lessons, lessonsText } from '../core/lessons.mjs';
import { FAKE, tmp, makeRepo, startChild, killTree, agentOf, sleep } from './helpers.mjs';

const ENV = { AGENT_HUB_ENGINE: FAKE };

test('a task\'s outcome is measured from the event log', () => {
  const t = 1000, ev = [
    { t, kind: 'start', agent: 'feat/a', role: 'builder', model: 'sonnet' },
    { t: t + 60000, kind: 'test', agent: 'feat/a', pass: false },
    { t: t + 61000, kind: 'fix_request', agent: 'feat/a', why: 'tests' },
    { t: t + 90000, kind: 'approval', agent: 'feat/a', allowed: true },
    { t: t + 120000, kind: 'state', agent: 'feat/a', to: 'done', tok: 5000 },
    { t: t + 130000, kind: 'merge', agent: 'feat/a' },
    { t, kind: 'start', agent: 'feat/b', model: 'haiku' }, { t: t + 5000, kind: 'state', agent: 'feat/b', to: 'done', tok: 800 }, { t: t + 6000, kind: 'merge', agent: 'feat/b' },
  ];
  const a = outcomeOf('feat/a', ev, { version: '1.0.9', project: 'shop' });
  assert.equal(a.merged, true); assert.equal(a.firstTry, false, 'a failing test run means not first try');
  assert.equal(a.fixRounds, 1); assert.equal(a.testFails, 1); assert.equal(a.tokens, 5000); assert.equal(a.interventions, 1); assert.equal(a.model, 'sonnet');
  const b = outcomeOf('feat/b', ev); assert.equal(b.firstTry, true);
  const s = summarize([a, b]); assert.equal(s.tasks, 2); assert.equal(s.firstTryRate, 50); assert.equal(s.tokensPerMerged, 2900);
  assert.match(report([a, b], [{ where: 'window', text: 'TypeError: x' }]), /First-try success: 50%/);
});

test('a version is only called worse with enough tasks and a clear margin', () => {
  const good = { tasks: 10, firstTryRate: 80, mergeRate: 90, tokensPerMerged: 10000, avgInterventions: 1 };
  assert.equal(compareVersions({ ...good, tasks: 3 }, good).verdict, 'not enough tasks yet');
  assert.equal(compareVersions({ ...good, firstTryRate: 75 }, good).verdict, 'fine');
  const bad = compareVersions({ ...good, firstTryRate: 50, tokensPerMerged: 20000 }, good);
  assert.equal(bad.verdict, 'worse'); assert.equal(bad.worse.length, 2);
});

test('lessons: kept, de-duplicated, editable, and given to agents newest first', () => {
  const f = path.join(tmp('les'), 'l.json'), L = new Lessons(f);
  L.add('Run npm ci before the tests in this project.'); L.add('run npm ci before the tests in this project.'); // same lesson
  assert.equal(L.list.length, 1);
  assert.throws(() => L.add('short'), /few words/);
  const second = L.add('Ask the boss before changing colours.', 'boss');
  L.edit(second.id, 'Ask the boss before changing any colours.');
  assert.equal(new Lessons(f).list.find(l => l.id === second.id).text, 'Ask the boss before changing any colours.', 'saved to disk');
  const g = new Lessons(path.join(tmp('les'), 'g.json')); g.add('Prefer one bigger task over many tiny ones.');
  const txt = lessonsText(L, g);
  assert.match(txt, /In this project:/); assert.match(txt, /In all projects:/); assert.match(txt, /npm ci/);
  L.remove(second.id); assert.equal(new Lessons(f).list.length, 1);
});

test('end to end: the PM saves a lesson, workers receive it, and a finished task is measured', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data'), s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'send', branch: '@pm', text: 'LESSON Run the linter before saying a task is done.' });
    const st = await s.waitState(st => (st.lessons?.project || []).length === 1, 20000, 'the lesson');
    assert.equal(st.lessons.project[0].source, 'pm');
    s.send({ type: 'start', branch: 'feat/l', prompt: 'SHOW_INSTRUCTIONS\nWRITE l.txt learned' });
    const done = await s.waitState(st => agentOf(st, 'feat/l')?.status === 'done', 20000, 'worker done');
    assert.match(agentOf(done, 'feat/l').log.filter(l => l.kind === 'text').map(l => l.text).join(' '), /Run the linter before saying a task is done/, 'the worker got the lesson');
    const merged = await s.waitState(st => st.merged.some(m => m.branch === 'feat/l'), 30000, 'merged by autopilot');
    await sleep(500);
    const after = await s.waitState(st => st.outcomes?.tasks >= 1, 15000, 'measured');
    assert.equal(after.outcomes.firstTryRate, 100);
    const lines = fs.readFileSync(path.join(data, fs.readdirSync(data).find(f => f.startsWith('outcomes-'))), 'utf8').trim().split('\n');
    assert.equal(JSON.parse(lines[0]).branch, 'feat/l'); void merged;
  } finally { killTree(s); }
});

test('the retrospective hands Agent Hub\'s own numbers to its own PM', { timeout: 90000 }, async () => {
  const data = tmp('data');
  const lines = [1, 2, 3, 4].map(i => JSON.stringify({ branch: 'feat/' + i, project: 'shop', version: '1.0.9', startedAt: Date.now() - 3600e3, endedAt: Date.now() - 1000, merged: i !== 4, firstTry: i < 3, fixRounds: i === 3 ? 2 : 0, reviewIssues: 0, testFails: i === 3 ? 1 : 0, tokens: 1000 * i, minutes: 5, interventions: 1, denials: 0, stalls: 0, budgetStops: 0 }));
  fs.writeFileSync(path.join(data, 'outcomes-aaaaaaaa.jsonl'), lines.join('\n') + '\n');
  const hub = startChild('hub.mjs', [], data, ENV);
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_retro' });
    assert.match((await hub.waitFor(m => m.type === 'toast' && m.error, 10000)).msg, /Agent Hub's own source/, 'needs Agent Hub\'s own project');
    hub.send({ type: 'hub_add', path: makeRepo({ 'package.json': JSON.stringify({ name: 'agent-hub' }), 'main.mjs': '', 'hub.mjs': '' }), name: 'Agent Hub (source)' });
    const added = await hub.waitFor(m => m.type === 'hub_added');
    await hub.waitFor(m => m.type === 'state' && m.project === added.id, 30000);
    hub.send({ type: 'hub_retro' });
    await hub.waitFor(m => m.type === 'retro_started', 10000);
    const st = (await hub.waitFor(m => m.type === 'state' && m.project === added.id && m.state.pm?.log.some(e => e.kind === 'user' && /Retrospective/.test(e.text)), 20000)).state;
    const msg = st.pm.log.find(e => /Retrospective/.test(e.text)).text;
    assert.match(msg, /Tasks: 4 \(3 merged/); assert.match(msg, /First-try success: 50%/); assert.match(msg, /propose_plan/);
  } finally { killTree(hub); }
});
