// Shared test helpers: temp git repos, starting a hub or project server over IPC, waiting for messages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FAKE = path.join(ROOT, 'test', 'fake-engine.mjs');
export const tmp = name => fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${name}-`));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export function makeRepo(files = {}) {
  const dir = tmp('repo');
  const g = a => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g(['init', '-q', '-b', 'main']);
  for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
  g(['add', '-A']); g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}
export const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();

// Start hub.mjs or server.mjs with a private IPC channel. env adds to the environment (e.g. the fake engine).
export function startChild(file, args, data, env = {}) {
  const p = spawn(process.execPath, [path.join(ROOT, file), ...args], { env: { ...process.env, AGENT_HUB_DATA: data, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  const msgs = []; let waiters = [];
  p.log = '';
  p.on('message', m => { msgs.push(m); if (m.type === 'state') p.state = m.state; waiters = waiters.filter(w => !w(m)); });
  p.stderr.on('data', d => { p.log += d; }); p.stdout.on('data', d => { p.log += d; });
  p.msgs = msgs;
  p.waitFor = (pred, ms = 30000, what = 'a message') => new Promise((res, rej) => {
    const hit = msgs.find(pred); if (hit) return res(hit);
    const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\n--- server output ---\n${p.log.slice(-2000)}`)), ms);
    waiters.push(m => { if (pred(m)) { clearTimeout(t); res(m); return true; } return false; });
  });
  // wait until the latest state satisfies pred
  p.waitState = (pred, ms = 30000, what = 'a state') => p.waitFor(m => m.type === 'state' && pred(m.state), ms, what).then(m => m.state);
  return p;
}
export function killTree(p) {
  if (!p || p.exitCode !== null) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } else p.kill('SIGKILL');
}
export const agentOf = (state, br) => state.worktrees.find(w => w.br === br)?.agent;
