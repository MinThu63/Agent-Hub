import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { classifyError, kindOfSdkError, limitFromEvent, resetFromText, toMs } from '../core/limits.mjs';
import { validatePlan, validateActions } from '../core/plan.mjs';
import { writeAtomic, readJson, AppendLog } from '../core/store.mjs';
import { tmp } from './helpers.mjs';

test('usage limits are never mistaken for "finished" or a short retry', () => {
  assert.equal(classifyError("You've hit your 5-hour limit · resets 7:50pm (Asia/Singapore)"), 'limit');
  assert.equal(classifyError('Claude usage limit reached. Your limit will reset at 3pm.'), 'limit');
  assert.equal(classifyError('429 Too Many Requests'), 'network');
  assert.equal(classifyError('API Error: 529 overloaded'), 'network');
  assert.equal(classifyError('Invalid API key · Please run /login'), 'auth');
  assert.equal(classifyError('ECONNRESET'), 'network');
  assert.equal(classifyError('Something else went wrong'), 'other');
  assert.equal(kindOfSdkError('rate_limit'), 'limit');
  assert.equal(kindOfSdkError('authentication_failed'), 'auth');
  assert.equal(kindOfSdkError('overloaded'), 'network');
});

test('limit events and reset times', () => {
  const l = limitFromEvent({ status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour', utilization: 1 });
  assert.equal(l.blocked, true); assert.equal(l.resetsAt, 1_900_000_000_000); assert.equal(l.type, 'five_hour');
  assert.equal(limitFromEvent({ status: 'allowed_warning', utilization: 0.8 }).warning, true);
  assert.equal(toMs(1_900_000_000_000), 1_900_000_000_000);
  const now = new Date(2026, 10, 26, 14, 0).getTime();
  assert.equal(new Date(resetFromText('resets 7:50pm', now)).getHours(), 19);
  assert.equal(new Date(resetFromText('resets 9am', now)).getDate(), 27); // already past today: tomorrow
  assert.equal(resetFromText('no time here', now), now + 3600000);
});

test('plans: every problem is reported, good tasks are kept', () => {
  const r = validatePlan({ summary: 's', output: 'o', tasks: [
    { id: 't1', branch: 'feat/ok', title: 'ok', prompt: 'Build the thing in a.js and touch nothing else.', files: ['a.js'] },
    { id: 't2', branch: 'main', title: 'bad', prompt: 'Build the thing in b.js and touch nothing else.' },
    { id: 't3', branch: 'feat/short', title: 'short', prompt: 'too short' },
    { id: 't4', branch: 'feat/exists', title: 'old', prompt: 'Build the thing in c.js and touch nothing else.' },
    { id: 't5', branch: 'feat/x', title: 'x', prompt: 'Build the thing in a.js and touch nothing else.', files: ['a.js'], after: ['nope'], role: 'qa', model: 'opus' },
  ] }, { main: 'main', existing: new Set(['feat/exists']) });
  assert.deepEqual(r.block.tasks.map(t => t.branch), ['feat/ok', 'feat/x']);
  assert.equal(r.errors.length, 4); // main, too short, exists, unknown "after"
  assert.equal(r.block.tasks[1].role, 'qa'); assert.equal(r.block.tasks[1].model, 'opus');
  assert.ok(r.block.warnings.some(w => /a\.js/.test(w)), 'parallel tasks on the same file are flagged');
  const cyc = validatePlan({ tasks: [{ id: 'a', branch: 'f/a', prompt: 'x'.repeat(30), after: ['b'] }, { id: 'b', branch: 'f/b', prompt: 'y'.repeat(30), after: ['a'] }] });
  assert.ok(cyc.errors.some(e => /cycle/.test(e)));
  assert.equal(validatePlan({ tasks: [] }).block, null);
});

test('actions are checked against the live agents', () => {
  const agents = { 'feat/a': { status: 'idle', name: 'a' }, 'feat/b': { status: 'running', name: 'b' } };
  const r = validateActions({ actions: [{ do: 'resume', branch: 'feat/a' }, { do: 'resume', branch: 'feat/b' }, { do: 'tell', branch: 'feat/a', text: 'hi' }, { do: 'explode', branch: 'feat/a' }, { do: 'stop', branch: 'feat/zz' }] }, { agentOf: b => agents[b] });
  assert.deepEqual(r.block.items.map(i => `${i.do} ${i.branch}`), ['resume feat/a']);
  assert.equal(r.errors.length, 4);
});

test('saving is atomic, a corrupt file is kept aside, and the log is append-only', () => {
  const dir = tmp('store'), f = path.join(dir, 'x.json');
  writeAtomic(f, JSON.stringify({ a: 1 })); assert.deepEqual(readJson(f, null), { a: 1 });
  assert.deepEqual(fs.readdirSync(dir), ['x.json'], 'no temporary files left behind');
  fs.writeFileSync(f, '{"broken'); assert.deepEqual(readJson(f, { fresh: true }), { fresh: true });
  assert.ok(fs.readdirSync(dir).some(n => n.startsWith('x.json.corrupt-')));
  const log = new AppendLog(path.join(dir, 'e.jsonl'));
  log.add({ kind: 'a' }); log.add({ kind: 'b' }); fs.appendFileSync(path.join(dir, 'e.jsonl'), '{"half');
  assert.deepEqual(log.tail(10).map(e => e.kind), ['a', 'b']);
});
