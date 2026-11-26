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
let preparing = null;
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
      progress('Sandbox ready.');
      return true;
    } finally { preparing = null; }
  })();
}

const HARDEN = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '512', '--memory', '4g', '--cpus', '2', '--init'];
const winToDocker = p => path.resolve(p); // Docker Desktop accepts Windows paths for bind mounts

// For the Agent SDK's spawnClaudeCodeProcess option: run Claude Code inside a fresh container.
// The SDK's own arguments are kept; its host command and environment are replaced.
export function sandboxSpawner({ dir, token, readOnly = false, label = '' }) {
  return o => {
    const name = `agenthub-${crypto.randomBytes(5).toString('hex')}`;
    // Only what Claude Code needs from the SDK's environment (its protocol settings), never host secrets.
    const keep = Object.entries(o.env || {}).filter(([k, v]) => v != null && /^CLAUDE_(AGENT_SDK_|CODE_(ENTRYPOINT|EMIT_|ENABLE_SDK|EAGER_FLUSH|SDK_|DISABLE_CRON|STARTUP_FAILURE))/.test(k));
    const env = [...keep, ['CLAUDE_CODE_OAUTH_TOKEN', token || ''], ['HTTPS_PROXY', 'http://proxy:3128'], ['HTTP_PROXY', 'http://proxy:3128'], ['NO_PROXY', 'localhost,127.0.0.1']];
    const args = ['run', '-i', '--rm', '--name', name, '--label', `agenthub.agent=${label}`, '--network', NET, ...HARDEN,
      '-v', `${winToDocker(dir)}:/work${readOnly ? ':ro' : ''}`, '-w', '/work', ...env.flatMap(([k, v]) => ['-e', `${k}=${v}`]), IMAGE, 'claude', ...o.args];
    const child = spawn('docker', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = ''; child.stderr.on('data', d => { err = (err + d).slice(-2000); });
    const stop = () => execFile('docker', ['rm', '-f', name], { windowsHide: true }, () => {});
    o.signal?.addEventListener('abort', () => { stop(); child.kill(); });
    const w = {
      stdin: child.stdin, stdout: child.stdout,
      get killed() { return child.killed; }, get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
      kill(sig) { stop(); return child.kill(sig); },
      on(e, f) { child.on(e, f); return w; }, once(e, f) { child.once(e, f); return w; },
      off(e, f) { child.off(e, f); return w; }, removeListener(e, f) { child.removeListener(e, f); return w; },
      get stderrTail() { return err; },
    };
    return w;
  };
}

// Run a command (the project's tests) in the sandbox image with NO network. Resolves { code, out, killed }.
export function runInSandbox(dir, command, timeoutMs = 180000) {
  return new Promise(resolve => {
    const name = `agenthub-test-${crypto.randomBytes(5).toString('hex')}`;
    const child = spawn('docker', ['run', '--rm', '--name', name, '--network', 'none', ...HARDEN, '-v', `${winToDocker(dir)}:/work`, '-w', '/work', IMAGE, 'bash', '-lc', command], { windowsHide: true });
    let out = ''; const add = d => { out = (out + d).slice(-200000); };
    child.stdout.on('data', add); child.stderr.on('data', add);
    let killed = false;
    const t = setTimeout(() => { killed = true; execFile('docker', ['rm', '-f', name], { windowsHide: true }, () => {}); }, timeoutMs);
    child.on('error', e => { clearTimeout(t); resolve({ code: 1, out: 'Could not start Docker: ' + e.message, killed }); });
    child.on('close', code => { clearTimeout(t); resolve({ code: code ?? 1, out, killed }); });
  });
}

// What a sandboxed agent is told about its surroundings (added to Claude Code's own system prompt).
export const SANDBOX_NOTE = 'You are running inside an Agent Hub sandbox (a Linux container). Your task folder is /work. There is no internet access except to Claude itself, and git cannot see this project\'s history from here: do not run git commands; Agent Hub saves your work automatically when you finish. Package installs that need the internet will fail; work with what is in the folder.';
