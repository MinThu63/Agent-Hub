// Self-improvement, safely. Agent Hub works on its own source like any project (the dev copy); the installed app is
// the stable copy, which no agent can touch. A change reaches the stable copy only through a release:
//   1. the dev copy's main branch is clean;  2. the tests pass;  3. the dev build starts and passes a health check
//   (a real window that gets its projects over IPC);  4. an installer is built and kept with the earlier ones;
//   5. the boss approves the install.  If a new version then fails to start properly, the app rolls back by itself
//   (see bootDecision below and main.mjs).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stashEngine, redirectedBy } from './engine-store.mjs';

const run = promisify(execFile);

// Is this folder Agent Hub's own source?
export function isSelfRepo(dir) {
  try { const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); return p.name === 'agent-hub' && fs.existsSync(path.join(dir, 'main.mjs')) && fs.existsSync(path.join(dir, 'hub.mjs')); }
  catch { return false; }
}

// Run a command, streaming the tail of its output to `log`. Resolves { code, out }.
function step(cmd, args, cwd, env, timeoutMs, log) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, shell: process.platform === 'win32', windowsHide: true });
    let out = ''; const add = d => { out = (out + d).slice(-20000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const t = setTimeout(() => { add('\n[stopped: took too long]'); try { process.platform === 'win32' ? execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], () => {}) : p.kill(); } catch {} }, timeoutMs);
    p.on('error', e => { clearTimeout(t); resolve({ code: 1, out: out + '\n' + e.message }); });
    p.on('close', code => { clearTimeout(t); log?.(out.slice(-400)); resolve({ code: code ?? 1, out }); });
  });
}

// Build a release from the dev copy. progress(stage, detail) is called along the way.
// releasesDir: where installers are kept (newest 5). Returns { version, commit, installer, dir }.
export async function buildRelease(repo, releasesDir, progress = () => {}) {
  const git = a => run('git', a, { cwd: repo, windowsHide: true }).then(r => r.stdout.trim());
  progress('check', 'Checking the dev copy…');
  // A build started from inside a packaged app (such as Claude's own shell) would write the installer and engine into
  // that app's private copy of AppData, where the installed Agent Hub can't see them. Refuse.
  const by = redirectedBy(releasesDir);
  if (by) throw new Error(`This build was started from inside ${by}, so Windows would hide the installer and the Claude engine in ${by}'s private folder, where Agent Hub can't see them. Build from Agent Hub itself (Settings → Releases), with Agent Hub started from the Start menu.`);
  if (await git(['status', '--porcelain'])) throw new Error('The dev copy has uncommitted changes. Commit or merge them first.');
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const mainName = (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/main']).catch(() => '')) ? 'main' : (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/master']).catch(() => '')) ? 'master' : '';
  if (mainName && branch !== mainName) throw new Error(`Releases are built from ${mainName}, but the dev copy has "${branch}" checked out. Merge your work into ${mainName} and check it out first.`);
  const commit = await git(['rev-parse', '--short', 'HEAD']);
  const count = await git(['rev-list', '--count', 'HEAD']);
  const version = `1.0.${count}`;

  progress('tests', 'Running the tests…');
  const t = await step('npm', ['test'], repo, {}, 15 * 60 * 1000);
  if (t.code) throw Object.assign(new Error('The tests failed, so nothing was released.'), { out: t.out.slice(-4000) });

  progress('health', 'Starting the new version for a health check…');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-health-'));
  fs.mkdirSync(path.join(tmp, 'data')); fs.mkdirSync(path.join(tmp, 'ud'));
  const probe = path.join(tmp, 'repo'); fs.mkdirSync(probe);
  await run('git', ['init', '-q', '-b', 'main'], { cwd: probe }); await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: probe });
  fs.writeFileSync(path.join(tmp, 'data', 'projects.json'), JSON.stringify([{ path: probe, name: 'health-check' }]));
  const h = await step('npx', ['electron', '.'], repo, { AGENT_HUB_SMOKE: '1', AGENT_HUB_DATA: path.join(tmp, 'data'), AGENT_HUB_SMOKE_USERDATA: path.join(tmp, 'ud'), AGENT_HUB_ENGINE: path.join(repo, 'test', 'fake-engine.mjs') }, 3 * 60 * 1000);
  if (!/SMOKE PASS/.test(h.out)) throw Object.assign(new Error('The new version did not pass its health check, so nothing was released.'), { out: h.out.slice(-4000) });
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

  progress('build', 'Keeping the Claude engine for the installed app…');
  stashEngine(repo, path.join(path.dirname(releasesDir), 'engine'));
  progress('build', `Building the installer for ${version}…`);
  // Windows (e.g. antivirus scanning a freshly built file) sometimes refuses a step for a moment: try the build twice.
  let b = await step('npx', ['electron-builder', '--win', 'nsis', `-c.extraMetadata.version=${version}`], repo, {}, 20 * 60 * 1000);
  if (b.code) { progress('build', 'Building the installer again (the first try was refused by Windows)…'); await new Promise(r => setTimeout(r, 5000)); b = await step('npx', ['electron-builder', '--win', 'nsis', `-c.extraMetadata.version=${version}`], repo, {}, 20 * 60 * 1000); }
  if (b.code) { cleanDist(repo, version); throw Object.assign(new Error('Building the installer failed.'), { out: b.out.slice(-4000) }); }
  const built = fs.readdirSync(path.join(repo, 'dist')).filter(f => f.endsWith('.exe') && f.includes(version));
  if (!built.length) throw new Error('The installer was not found after the build.');

  const dir = path.join(releasesDir, version); fs.mkdirSync(dir, { recursive: true });
  const installer = path.join(dir, 'Agent-Hub-Setup.exe');
  fs.copyFileSync(path.join(repo, 'dist', built[0]), installer);
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ version, commit, branch, builtAt: Date.now(), tests: 'passed', health: 'passed' }, null, 1));
  pruneReleases(releasesDir, 5);
  progress('ready', `Version ${version} is ready to install.`);
  return { version, commit, installer, dir };
}

// Remove what a failed build left in dist/ for this version (a small stub installer, block maps, the uninstaller).
function cleanDist(repo, version) { try { for (const f of fs.readdirSync(path.join(repo, 'dist'))) if (f.includes(version) && /\.(exe|blockmap|yml)$/.test(f)) fs.rmSync(path.join(repo, 'dist', f), { force: true }); } catch {} }
export function listReleases(releasesDir) {
  let names = []; try { names = fs.readdirSync(releasesDir); } catch { return []; }
  return names.map(v => { try { return { ...JSON.parse(fs.readFileSync(path.join(releasesDir, v, 'release.json'), 'utf8')), installer: path.join(releasesDir, v, 'Agent-Hub-Setup.exe'), good: fs.existsSync(path.join(releasesDir, v, 'good')) && !fs.existsSync(path.join(releasesDir, v, 'bad')), bad: fs.existsSync(path.join(releasesDir, v, 'bad')) }; } catch { return null; } })
    .filter(r => r && fs.existsSync(r.installer)).sort((a, b) => cmpVer(b.version, a.version));
}
function pruneReleases(dir, keep) { for (const r of listReleases(dir).slice(keep)) { try { fs.rmSync(path.dirname(r.installer), { recursive: true, force: true }); } catch {} } }
export const cmpVer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

// Decide at startup what to do. boot: what was recorded at the last start of this version ({ version, attempts, ok }).
// Returns { action: 'run' | 'rollback', boot (the record to save now), to (release to roll back to) }.
// A version that started MAX_TRIES times without passing its health check is rolled back to the newest good release.
export const MAX_TRIES = 3;
export function bootDecision(boot, version, releases) {
  const same = boot && boot.version === version;
  const attempts = same && !boot.ok ? (boot.attempts || 0) + 1 : 1;
  const next = { version, attempts, ok: same ? !!boot.ok : false, at: Date.now() };
  if (same && boot.ok) return { action: 'run', boot: next };
  if (attempts > MAX_TRIES) {
    // Only ever back to an OLDER version that started fine (never forward, never to one marked bad): no ping-pong.
    const to = releases.find(r => r.good && !r.bad && cmpVer(r.version, version) < 0);
    if (to) return { action: 'rollback', boot: next, to };
  }
  return { action: 'run', boot: next };
}
