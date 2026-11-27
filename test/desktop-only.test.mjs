// Regression tests for "desktop only": the hub and project servers must work over IPC and open NO network port.
// (Before this change any web page could connect to the app's local port and run commands: see ROADMAP.md.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${name}-`));
function makeRepo() {
  const dir = tmp('repo');
  const g = a => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g(['init', '-q', '-b', 'main']); g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}
function startChild(file, args, data) {
  const p = spawn(process.execPath, [path.join(ROOT, file), ...args], { env: { ...process.env, AGENT_HUB_DATA: data }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  const msgs = []; let waiters = [];
  p.on('message', m => { msgs.push(m); waiters = waiters.filter(w => !w(m)); });
  p.stderr.on('data', () => {}); p.stdout.on('data', () => {});
  p.waitFor = (pred, ms = 20000) => new Promise((res, rej) => {
    const hit = msgs.find(pred); if (hit) return res(hit);
    const t = setTimeout(() => rej(new Error('timed out waiting for a message')), ms);
    waiters.push(m => { if (pred(m)) { clearTimeout(t); res(m); return true; } return false; });
  });
  return p;
}
function killTree(p) {
  if (p.exitCode !== null) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } else p.kill('SIGKILL');
}
// Every TCP port the process or any of its child processes is listening on.
function listeningPorts(rootPid) {
  if (process.platform === 'win32') {
    // Windows reuses process numbers, and a process keeps its parent's number after that parent is gone. So a "child"
    // only counts if it started after its parent (otherwise unrelated programs get counted as ours).
    const ps = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='T';e={$_.CreationDate.ToFileTimeUtc()}} | ConvertTo-Json -Compress"], { encoding: 'utf8', maxBuffer: 32 << 20 }));
    const started = new Map(ps.map(p => [p.ProcessId, Number(p.T)]));
    const tree = new Set([rootPid]); let grew = true;
    while (grew) { grew = false; for (const p of ps) if (tree.has(p.ParentProcessId) && !tree.has(p.ProcessId) && Number(p.T) >= (started.get(p.ParentProcessId) || 0)) { tree.add(p.ProcessId); grew = true; } }
    const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' }) + execFileSync('netstat', ['-ano', '-p', 'TCPv6'], { encoding: 'utf8' });
    return out.split(/\r?\n/).map(l => l.trim().split(/\s+/)).filter(c => c[0]?.startsWith('TCP') && c[3] === 'LISTENING' && tree.has(Number(c[4]))).map(c => c[1]);
  }
  let out = ''; try { out = execFileSync('lsof', ['-a', '-iTCP', '-sTCP:LISTEN', '-nP', '-g', String(rootPid)], { encoding: 'utf8' }); } catch {}
  return out.split('\n').slice(1).filter(Boolean);
}

test('a project server refuses to start without the app (no IPC channel)', () => {
  let code = 0;
  try { execFileSync(process.execPath, [path.join(ROOT, 'server.mjs'), makeRepo()], { stdio: 'ignore', timeout: 20000 }); } catch (e) { code = e.status; }
  assert.equal(code, 1);
});

test('a project server works over IPC and opens no port', { timeout: 60000 }, async () => {
  const p = startChild('server.mjs', [makeRepo()], tmp('data'));
  try {
    await p.waitFor(m => m.type === 'ready');
    const st = await p.waitFor(m => m.type === 'state');
    assert.equal(st.state.main, 'main');
    assert.deepEqual(st.state.workers, ['claude'], 'Claude is the only agent type');
    p.send({ type: 'menu', rid: 7, branch: 'main' });
    const menu = await p.waitFor(m => m.type === 'menu' && m.rid === 7);
    assert.ok(menu.data.items.some(i => i.id === 'merge'));
    assert.deepEqual(listeningPorts(p.pid), [], 'the project server must not listen on any port');
  } finally { killTree(p); }
});

test('messages sent right after start are not lost', { timeout: 60000 }, async () => {
  const p = startChild('server.mjs', [makeRepo()], tmp('data'));
  try {
    p.send({ type: 'menu', rid: 1, branch: 'main' }); // before the server has finished loading
    const menu = await p.waitFor(m => m.type === 'menu' && m.rid === 1);
    assert.equal(menu.data.branch, 'main');
  } finally { killTree(p); }
});

test('the hub works over IPC, runs projects, and nothing in its process tree opens a port', { timeout: 90000 }, async () => {
  const hub = startChild('hub.mjs', [], tmp('data'));
  try {
    await hub.waitFor(m => m.type === 'projects');
    hub.send({ type: 'hub_add', path: makeRepo(), name: 'probe' });
    const added = await hub.waitFor(m => m.type === 'hub_added');
    await hub.waitFor(m => m.type === 'projects' && m.list.some(x => x.id === added.id && x.status === 'online'), 40000);
    hub.send({ type: 'menu', rid: 3, branch: 'main', project: added.id });
    const menu = await hub.waitFor(m => m.type === 'menu' && m.rid === 3 && m.project === added.id);
    assert.ok(menu.data.items.length > 0);
    // The old attack: a web page connected to the app's port and changed the test command, which then ran in a shell.
    // There must be no port to connect to anywhere in the app.
    assert.deepEqual(listeningPorts(hub.pid), [], 'the hub and its project servers must not listen on any port');
  } finally { killTree(hub); }
});

test('the UI has no network connection and Gemini/DeepSeek are gone', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.ok(!/new WebSocket|location\.host/.test(ui), 'the page must not open a network connection');
  for (const f of ['index.html', 'server.mjs', 'hub.mjs', 'main.mjs', 'lib.mjs', 'preload.cjs'])
    assert.ok(!/gemini|deepseek/i.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), `${f} still mentions Gemini or DeepSeek`);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(!pkg.dependencies.ws, 'the WebSocket library is no longer needed');
});

test('every script in the page parses (a syntax error would leave the window blank)', () => {
  const ui = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const blocks = [...ui.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(blocks.length >= 2);
  for (const [i, b] of blocks.entries()) assert.doesNotThrow(() => new Function(b), `script block ${i}`);
  assert.doesNotThrow(() => new Function(fs.readFileSync(path.join(ROOT, 'ui', 'studio.js'), 'utf8')), 'ui/studio.js');
});
