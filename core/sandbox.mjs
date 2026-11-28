// Running agents inside Docker (Docker Desktop on WSL2). Each agent gets its own short-lived container:
//  - it sees only its own worktree, mounted at /work (read-only for reviewers);
//  - it has no network except Claude's API, through the allow-list proxy on an internal Docker network;
//  - no host environment, no host secrets: only the sandbox sign-in token for Claude;
//  - no extra Linux capabilities, no privilege escalation, limited memory, CPU and processes.
// The project's tests run in the same image with no network at all.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SDK_VERSION = (() => { try { return createRequire(import.meta.url)('@anthropic-ai/claude-agent-sdk/package.json').version; } catch { return '0.3.326'; } })();
export const IMAGE = `agenthub-sandbox:${SDK_VERSION}`;
export const NET = 'agenthub-internal', PROXY = 'agenthub-proxy';
const docker = (args, opts = {}) => run('docker', args, { windowsHide: true, maxBuffer: 16 << 20, timeout: 60000, ...opts });

// Is Docker installed and running, and is the sandbox ready?
export async function sandboxStatus() {
  const s = { installed: false, running: false, image: false, network: false, proxy: false, version: '', image_name: IMAGE };
  try { s.version = (await docker(['--version'], { timeout: 8000 })).stdout.trim(); s.installed = true; } catch { return s; }
  try { await docker(['info', '--format', '{{.ServerVersion}}'], { timeout: 15000 }); s.running = true; } catch { return s; }
  s.image = !!(await docker(['image', 'inspect', IMAGE, '--format', '{{.Id}}']).catch(() => null));
  s.network = !!(await docker(['network', 'inspect', NET, '--format', '{{.Internal}}']).then(r => r.stdout.trim() === 'true').catch(() => false));
  s.proxy = (await docker(['inspect', PROXY, '--format', '{{.State.Running}}']).then(r => r.stdout.trim()).catch(() => '')) === 'true';
  return s;
}

// Build the image and start the network and proxy if needed. Idempotent; safe to call before every agent.
let preparing = null, swept = false;
export function ensureSandbox(progress = () => {}) {
  return preparing ||= (async () => {
    try {
      const s = await sandboxStatus();
      if (!s.installed) throw new Error('Docker is not installed. Install Docker Desktop (with WSL2) to use the sandbox.');
      if (!s.running) throw new Error('Docker Desktop is not running. Start it, then try again.');
      if (!s.image) {
        progress('Building the sandbox image (first time only, a few minutes)…');
        await docker(['build', '--build-arg', `SDK_VERSION=${SDK_VERSION}`, '-t', IMAGE, path.join(HERE, '..', 'sandbox')], { timeout: 20 * 60 * 1000 });
      }
      if (!s.network) { await docker(['network', 'rm', NET]).catch(() => {}); await docker(['network', 'create', '--internal', NET]); }
      if (!s.proxy) {
        await docker(['rm', '-f', PROXY]).catch(() => {});
        await docker(['run', '-d', '--name', PROXY, '--restart', 'unless-stopped', '--network', 'bridge', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
          '--memory', '256m', '--pids-limit', '64', '--read-only', IMAGE, 'node', '/opt/proxy.mjs']);
        await docker(['network', 'connect', '--alias', 'proxy', NET, PROXY]);
      }
      if (!swept) { swept = true; await sweepSandbox().catch(() => {}); } // leftovers from an earlier run, once per start
      progress('Sandbox ready.');
      return true;
    } finally { preparing = null; }
  })();
}

const HARDEN = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', '4g', '--cpus', '2', '--init'];
const winToDocker = p => path.resolve(p); // Docker Desktop accepts Windows paths for bind mounts

// Covers the worktree's ".git" pointer inside the container with an empty, read-only file. Without this, an agent could
// point it at a git folder it controls (with core.fsmonitor or hooks) and the host's own git would run its commands.
const GITMASK = path.join(HERE, '..', 'sandbox', 'gitmask');
const maskGit = () => ['-v', `${winToDocker(GITMASK)}:/work/.git:ro`];

// Each agent gets its own internal network shared only with the proxy, so agent containers can't reach one another.
async function agentNetwork(id) {
  const net = `agenthub-n-${id}`;
  await docker(['network', 'create', '--internal', '--label', 'agenthub.agent-net=1', net]);
  await docker(['network', 'connect', '--alias', 'proxy', net, PROXY]);
  return net;
}
function dropNetwork(net) {
  execFile('docker', ['network', 'disconnect', '-f', net, PROXY], { windowsHide: true }, () => execFile('docker', ['network', 'rm', net], { windowsHide: true }, () => {}));
}
// Networks and containers left behind by a crash are removed when the sandbox is prepared again.
export async function sweepSandbox() {
  const nets = (await docker(['network', 'ls', '-q', '--filter', 'label=agenthub.agent-net=1']).catch(() => ({ stdout: '' }))).stdout.split(/s+/).filter(Boolean);
  for (const n of nets) { const used = (await docker(['network', 'inspect', n, '--format', '{{len .Containers}}']).catch(() => ({ stdout: '0' }))).stdout.trim(); if (used === '0' || used === '1') dropNetwork(n); }
}

// For the Agent SDK's spawnClaudeCodeProcess option: run Claude Code inside a fresh container.
// The SDK's own arguments are kept; its host command and environment are replaced. The container is started
// asynchronously (its network is created first), so the streams the SDK gets are relays.
export function sandboxSpawner({ dir, token, readOnly = false, label = '' }) {
  return o => {
    const id = crypto.randomBytes(5).toString('hex'), name = `agenthub-${id}`;
    // Only what Claude Code needs from the SDK's environment (its protocol settings), never host secrets.
    const keep = Object.entries(o.env || {}).filter(([k, v]) => v != null && /^CLAUDE_(AGENT_SDK_|CODE_(ENTRYPOINT|EMIT_|ENABLE_SDK|EAGER_FLUSH|SDK_|DISABLE_CRON|STARTUP_FAILURE))/.test(k));
    const env = [...keep, ['HTTPS_PROXY', 'http://proxy:3128'], ['HTTP_PROXY', 'http://proxy:3128'], ['NO_PROXY', 'localhost,127.0.0.1']];
    const stdin = new PassThrough(), stdout = new PassThrough(), ev = new EventEmitter();
    let child = null, killed = false, exitCode = null, signalCode = null, net = '', err = '';
    const finish = (code, sig) => { if (exitCode !== null) return; exitCode = code ?? 1; signalCode = sig || null; if (!stdout.writableEnded) stdout.end(); if (net) dropNetwork(net); ev.emit('exit', exitCode, signalCode); };
    const stop = () => execFile('docker', ['rm', '-f', name], { windowsHide: true }, () => {});
    (async () => {
      try { net = await agentNetwork(id); } catch (e) { err = 'Could not create the sandbox network: ' + e.message; stdout.end(); return finish(1, null); }
      if (killed) return finish(1, 'SIGTERM');
      // The token is passed through the docker CLI's environment ("-e NAME" without a value), so it never appears
      // on a command line that other programs on this computer can list.
      const args = ['run', '-i', '--rm', '--name', name, '--label', `agenthub.agent=${label}`, '--network', net, ...HARDEN,
        '-v', `${winToDocker(dir)}:/work${readOnly ? ':ro' : ''}`, ...maskGit(), '-w', '/work', '-e', 'CLAUDE_CODE_OAUTH_TOKEN',
        ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGE, 'claude', ...o.args];
      child = spawn('docker', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token || '' } });
      stdin.pipe(child.stdin); child.stdout.pipe(stdout);
      child.stderr.on('data', d => { err = (err + d).slice(-2000); });
      child.on('error', e => { err += e.message; ev.emit('error', e); });
      child.on('exit', (code, sig) => finish(code, sig));
    })();
    o.signal?.addEventListener('abort', () => { killed = true; stop(); child?.kill(); });
    const w = {
      stdin, stdout,
      get killed() { return killed; }, get exitCode() { return exitCode; }, get signalCode() { return signalCode; },
      kill(sig) { killed = true; stop(); if (child) child.kill(sig); else finish(1, sig || 'SIGTERM'); return true; },
      on(e, f) { ev.on(e, f); return w; }, once(e, f) { ev.once(e, f); return w; },
      off(e, f) { ev.off(e, f); return w; }, removeListener(e, f) { ev.removeListener(e, f); return w; },
      get stderrTail() { return err; },
    };
    return w;
  };
}

// Run a command (the project's tests) in the sandbox image with NO network. Resolves { code, out, killed }.
// Returns { promise, stop } through the optional onStart callback so "Stop all" can end it.
export function runInSandbox(dir, command, timeoutMs = 180000, onStart = () => {}) {
  return new Promise(resolve => {
    const name = `agenthub-test-${crypto.randomBytes(5).toString('hex')}`;
    const child = spawn('docker', ['run', '--rm', '--name', name, '--network', 'none', ...HARDEN, '-v', `${winToDocker(dir)}:/work`, ...maskGit(), '-w', '/work', IMAGE, 'bash', '-lc', command], { windowsHide: true });
    let out = ''; const add = d => { out = (out + d).slice(-200000); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    let killed = false;
    const kill = () => { killed = true; execFile('docker', ['rm', '-f', name], { windowsHide: true }, () => {}); };
    onStart(kill);
    const t = setTimeout(kill, timeoutMs);
    child.on('error', e => { clearTimeout(t); resolve({ code: 1, out: 'Could not start Docker: ' + e.message, killed }); });
    child.on('close', code => { clearTimeout(t); resolve({ code: code ?? 1, out, killed }); });
  });
}

// What a sandboxed agent is told about its surroundings (added to Claude Code's own system prompt).
export const SANDBOX_NOTE = [
  'You are running inside an Agent Hub sandbox (a Linux container). Your task folder is /work.',
  'IMPORTANT — saving your work: do NOT use git at all (no git status, add, commit, diff or log). Git cannot see this project\'s history from inside the sandbox, so git commands fail here, and that is expected, not a problem. Agent Hub commits everything you changed in /work automatically as soon as you finish your turn. Never tell the boss that you "could not commit" or that "git fails": your work IS saved.',
  'To see what you changed, read the files or compare them yourself. In your final reply, list the files you created or changed.',
  'There is no internet access except to Claude itself: package installs that need the internet will fail, so work with what is already in the folder.',
].join('\n');

// The links (symlinks) inside a worktree, as seen from Linux (Windows can't read links made there). Paths relative to it.
export function listSymlinks(dir) {
  return docker(['run', '--rm', '--network', 'none', ...HARDEN, '-v', `${winToDocker(dir)}:/work:ro`, ...maskGit(), '-w', '/work', IMAGE,
    'find', '.', '-path', './.git', '-prune', '-o', '-type', 'l', '-print'], { timeout: 120000 })
    .then(r => r.stdout.split('\n').map(s => s.trim().replace(/^\.\//, '')).filter(Boolean).slice(0, 500));
}
