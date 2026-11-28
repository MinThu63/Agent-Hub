// Images in the chat: they reach Claude as real image blocks, the chat keeps only a small preview, bad ones are refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { remoteAction } from '../core/remote.mjs';
import { FAKE, tmp, makeRepo, startChild, killTree, agentOf } from './helpers.mjs';

const ENV = { AGENT_HUB_ENGINE: FAKE };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const THUMB = 'data:image/png;base64,' + PNG;

test('phone messages carry photos through (at most 4), and a photo alone is a message', () => {
  const imgs = Array.from({ length: 6 }, () => ({ mime: 'image/png', data: PNG, thumb: THUMB, extra: 'x' }));
  const a = remoteAction({ type: 'agent_send', branch: 'feat/x', text: 'look', images: imgs }, { id: 'p1' });
  assert.equal(a.images.length, 4); assert.deepEqual(Object.keys(a.images[0]).sort(), ['data', 'mime', 'thumb']);
  const p = remoteAction({ type: 'pm', text: '', images: imgs.slice(0, 1) }, { id: 'p1' });
  assert.match(p.text, /attached image/); assert.equal(p.images.length, 1);
  assert.throws(() => remoteAction({ type: 'pm', text: '  ' }, { id: 'p1' }), /Empty/);
});

test('end to end: an image reaches the agent, the chat keeps the preview, bad images are refused', { timeout: 90000 }, async () => {
  const repo = makeRepo(), data = tmp('data'), s = startChild('server.mjs', [repo], data, ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    s.send({ type: 'start', branch: 'feat/img', prompt: 'WRITE a.txt hi' });
    await s.waitState(st => agentOf(st, 'feat/img')?.status === 'done', 20000, 'first task');
    s.send({ type: 'send', branch: 'feat/img', text: 'SEE_IMAGES', images: [{ mime: 'image/png', data: PNG, thumb: THUMB }] });
    const st = await s.waitState(st => agentOf(st, 'feat/img')?.log.some(l => /SAW \[IMAGE image\/png/.test(l.text || '')), 20000, 'the agent saw the image');
    const mine = agentOf(st, 'feat/img').log.filter(l => l.kind === 'user').pop();
    assert.deepEqual(mine.images, [THUMB], 'the chat keeps the small preview');
    assert.ok(!JSON.stringify(st).includes('"data":"' + PNG), 'the full image is not sent around in the state');
    s.send({ type: 'send', branch: 'feat/img', text: 'SEE_IMAGES', images: [{ mime: 'application/x-msdownload', data: PNG }] });
    const bad = await s.waitFor(m => m.type === 'toast' && m.error, 20000);
    assert.match(bad.msg, /JPEG, PNG, GIF or WebP/);
  } finally { killTree(s); }
});

test('a screenshot shown to the PM goes to the workers of the plan it proposes', { timeout: 90000 }, async () => {
  const repo = makeRepo(), s = startChild('server.mjs', [repo], tmp('data'), ENV);
  try {
    await s.waitFor(m => m.type === 'ready');
    const plan = { summary: 'fix what the screenshot shows', output: 'the fix in main', tasks: [{ id: 'a', branch: 'feat/shot', title: 'look at the screenshot', prompt: 'SEE_IMAGES\nWRITE s.txt fixed', files: ['s.txt'] }] };
    s.send({ type: 'send', branch: '@pm', text: 'PLAN ' + JSON.stringify(plan), images: [{ mime: 'image/png', data: PNG, thumb: THUMB }] });
    const st = await s.waitState(st => st.pm?.log.some(e => e.blocks?.[0]?.type === 'plan'), 30000, 'the plan');
    const entry = st.pm.log.filter(e => e.blocks?.[0]?.type === 'plan').at(-1);
    assert.equal(entry.blocks[0].images, 1, 'the plan card says an image goes along');
    assert.match(JSON.stringify(st.pm.log), /image\(s\) the boss sent you go to each task/);
    s.send({ type: 'pm_plan', entry: entry.id, block: 0, task: 'all' });
    const w = await s.waitState(st => agentOf(st, 'feat/shot')?.log.some(l => /SAW \[IMAGE image\/png/.test(l.text || '')), 30000, 'the worker saw the screenshot');
    assert.deepEqual(agentOf(w, 'feat/shot').log.find(l => l.kind === 'user').images, [THUMB]);
  } finally { killTree(s); }
});
