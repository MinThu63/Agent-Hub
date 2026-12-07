// The Claude engine is kept once per SDK version in the data folder, not in every installer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { engineVersion, stashEngine, pickEngine, storedEngine } from '../core/engine-store.mjs';
import { tmp, ROOT } from './helpers.mjs';

function fakeApp(version, withExe = true) {
  const d = tmp('app'), p = path.join(d, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64');
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ version }));
  if (withExe) fs.writeFileSync(path.join(p, process.platform === 'win32' ? 'claude.exe' : 'claude'), 'engine ' + version);
  return d;
}

test('the engine is stored once per version, old versions are pruned, and the app picks the stored one', () => {
  const store = tmp('engine');
  assert.equal(engineVersion(fakeApp('0.3.1')), '0.3.1');
  const p = stashEngine(fakeApp('0.3.1'), store);
  assert.equal(p, storedEngine(store, '0.3.1')); assert.equal(fs.readFileSync(p, 'utf8'), 'engine 0.3.1');
  fs.writeFileSync(p, 'kept'); stashEngine(fakeApp('0.3.1'), store); assert.equal(fs.readFileSync(p, 'utf8'), 'kept', 'not copied again');
  for (const v of ['0.3.2', '0.3.10', '0.4.0']) stashEngine(fakeApp(v), store);
  assert.deepEqual(fs.readdirSync(store).sort(), ['0.3.10', '0.3.2', '0.4.0'], 'the 3 newest are kept');
  const installed = fakeApp('0.4.0', false); // an installed app: no engine inside
  assert.equal(pickEngine(installed, store, {}), storedEngine(store, '0.4.0'));
  assert.equal(pickEngine(installed, store, { CLAUDE_BIN: 'x' }), 'x', 'an explicit override wins');
  assert.equal(pickEngine(fakeApp('9.9.9', false), store, {}), '', 'no stored copy: none picked');
  assert.throws(() => stashEngine(fakeApp('1.0.0', false), store), /missing/);
});

test('installers leave the engine out', () => {
  const files = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build.files;
  assert.ok(files.includes('!node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe'));
});

test('a missing engine is put back from Agent Hub\'s own dev copy (same version only)', async () => {
  const { restoreEngine } = await import('../core/engine-store.mjs');
  const store = tmp('engine'), installed = fakeApp('0.5.0', false);
  const other = fakeApp('0.4.9'), self = fakeApp('0.5.0'), notSelf = fakeApp('0.5.0');
  assert.equal(restoreEngine(installed, store, [other], () => true), '', 'a different version is not used');
  assert.equal(restoreEngine(installed, store, [notSelf], d => d === self), '', 'only Agent Hub\'s own source');
  const got = restoreEngine(installed, store, ['C:/nope', other, self], d => d === self || d === other);
  assert.equal(got, storedEngine(store, '0.5.0')); assert.equal(fs.readFileSync(got, 'utf8'), 'engine 0.5.0');
});

test('writes outside AppData, or not redirected, are not reported as hidden', async () => {
  const { redirectedBy } = await import('../core/engine-store.mjs');
  const fakeLocal = tmp('local'); fs.mkdirSync(path.join(fakeLocal, 'Packages', 'Some.App_abcdefghijklm', 'LocalCache', 'Roaming'), { recursive: true });
  const fakeRoaming = tmp('roaming');
  assert.equal(redirectedBy(path.join(fakeRoaming, 'Agent Hub'), { APPDATA: fakeRoaming, LOCALAPPDATA: fakeLocal }), '');
  assert.equal(redirectedBy(tmp('elsewhere'), { APPDATA: fakeRoaming, LOCALAPPDATA: fakeLocal }), '');
  assert.deepEqual(fs.readdirSync(path.join(fakeRoaming, 'Agent Hub')), [], 'the probe file is cleaned up');
});
