// Agent Hub: ONE window, MANY projects.
// Each project runs in its own server.mjs process (so agents, PMs and worktrees can never mix across
// projects). The hub keeps the project list and routes every message to the right project.
// It opens NO network port: the desktop app starts it with a private IPC channel, and it talks to each
// project server over that server's own IPC channel. Started by main.mjs only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ensureSandbox, sandboxStatus } from './core/sandbox.mjs';
import { isSelfRepo, buildRelease, listReleases } from './core/release.mjs';
import { startRemote, tailscaleIp, newToken, hashToken } from './core/remote.mjs';
import { newVapidKeys, sendPush, validSubscription } from './core/webpush.mjs';
import { notificationsFor } from './core/notify.mjs';
import { summarize, groupBy, compareVersions, report } from './core/metrics.mjs';
import { appCsp } from './lib.mjs';

if (typeof process.send !== 'function') { console.error('Agent Hub runs inside the desktop app. Start it with: npm start'); process.exit(1); }
// The app may send messages before the saved projects are loaded; hold them until then.
let hubReady = false; const early = [];
process.on('message', m => { if (hubReady) onAppMessage(m); else early.push(m); });
process.on('disconnect', () => process.exit(0)); // the app closed: stop every project (see shutdown)

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');
const repoArgs = process.argv.slice(2);
const RELEASES = process.env.AGENT_HUB_RELEASES || path.join(process.env.AGENT_HUB_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '.agent-hub'), 'releases');
let releasing = null; // { project, stage, detail } while a release is being built
const SECRETS = { sandboxToken: '' }; // given by the desktop app; passed to project servers in memory only
const STORE_DIR = process.env.AGENT_HUB_DATA || path.join(HERE, '.agent-hub');
// one-time migration of data from the old folder name
try { const old = path.join(HERE, '.agent-graph'); if (!process.env.AGENT_HUB_DATA && fs.existsSync(old) && !fs.existsSync(STORE_DIR)) fs.renameSync(old, STORE_DIR); } catch {}
const STORE = path.join(STORE_DIR, 'projects.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const git = async (cwd, a) => (await run('git', a, { cwd })).stdout.trim();

// ---- setting up a folder that isn't a Git project yet (only after the user confirms) ----
// What the first commit leaves out. These go in .git/info/exclude, which is local and never committed or shown.
const EXCLUDES = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.env', '.env.*', '*.log', '.DS_Store', 'Thumbs.db', '*.pem', '*.key'];
const SKIP_DIR = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__']);
const SKIP_FILE = f => /^\.env(\..*)?$/.test(f) || /\.(log|pem|key)$/i.test(f) || f === '.DS_Store' || f === 'Thumbs.db';
const MAX_FILES = 20000;
// Roughly what would be saved: file count and size (stops counting past MAX_FILES).
function previewFolder(dir) {
  let files = 0, bytes = 0; const stack = [dir];
  while (stack.length) {
    const d = stack.pop(); let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) stack.push(path.join(d, e.name)); }
      else if (e.isFile() && !SKIP_FILE(e.name)) {
        files++; try { bytes += fs.statSync(path.join(d, e.name)).size; } catch {}
        if (files > MAX_FILES) return { files, bytes, capped: true, empty: false };
      }
    }
  }
  return { files, bytes, capped: false, empty: files === 0 };
}
const needsSetup = (kind, preview) => Object.assign(new Error('This folder needs to be set up first.'), { setup: { kind, ...preview } });
async function firstCommit(top) {
  const preview = previewFolder(top);
  if (preview.capped) throw new Error(`That folder has more than ${MAX_FILES.toLocaleString()} files, which is too many to set up automatically. Choose the folder of one project, or set it up yourself with git.`);
  const ex = path.join(top, '.git', 'info', 'exclude');
  try {
    fs.mkdirSync(path.dirname(ex), { recursive: true });
    const cur = fs.existsSync(ex) ? fs.readFileSync(ex, 'utf8') : '';
    if (!cur.includes('# added by Agent Hub') && !cur.includes('# added by Agent Graph')) fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}# added by Agent Hub: keeps secrets and junk out of the first commit\n${EXCLUDES.join('\n')}\n`);
  } catch {}
  await git(top, ['add', '-A']);
  const id = []; // use the user's own Git identity if they have one; otherwise a neutral one just for this commit
  if (!(await git(top, ['config', 'user.name']).catch(() => ''))) id.push('-c', 'user.name=Agent Hub');
  if (!(await git(top, ['config', 'user.email']).catch(() => ''))) id.push('-c', 'user.email=agent-hub@localhost');
  await git(top, [...id, 'commit', '-q', '--allow-empty', '-m', 'Initial commit']);
}

// A project is a folder that is a Git project with at least one commit. If it isn't yet, offer to set it up
// (the caller must pass setup=true after the user confirms).
async function resolveRepo(input, setup = false) {
  const dir = path.resolve(String(input || '').trim().replace(/^["']|["']$/g, ''));
  if (!String(input || '').trim()) throw new Error('Enter the folder of your project.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`That folder doesn't exist: ${dir}`);
  let top = null;
  try { top = path.resolve(await git(dir, ['rev-parse', '--show-toplevel'])); } catch {}
  if (!top) {
    if (!setup) throw needsSetup('init', previewFolder(dir));
    await git(dir, ['init', '-q', '-b', 'main']); top = dir;
  }
  let hasCommit = true;
  try { await git(top, ['rev-parse', 'HEAD']); } catch { hasCommit = false; }
  if (!hasCommit) {
    if (!setup) throw needsSetup('commit', previewFolder(top));
    await firstCommit(top);
  }
  return top;
}

// ---------- project registry ----------
const projects = new Map(); // id -> { id, name, path, status, error, proc, state, restarts }
const idOf = p => 'p' + crypto.createHash('sha1').update(p.toLowerCase()).digest('hex').slice(0, 6);
const summary = p => ({ id: p.id, name: p.name, path: p.path, status: p.status, error: p.error });
const save = () => { fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify([...projects.values()].map(p => ({ path: p.path, name: p.name })), null, 1)); };

// Everything goes to the desktop app, which hands it to its window.
const broadcast = m => { try { if (process.connected) process.send(m); } catch {} };
const broadcastProjects = () => broadcast({ type: 'projects', list: [...projects.values()].map(summary) });

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], () => {});
  else proc.kill();
}

function onChild(pr, m) {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'ready') { pr.status = 'online'; pr.error = ''; toChild(pr, { type: 'secret', sandboxToken: SECRETS.sandboxToken }); for (const r of (pr.pendingReports || []).splice(0)) toChild(pr, r); broadcastProjects(); return; }
  if (m.type === 'state') { const notes = notificationsFor(pr, pr.state, m.state); pr.state = m.state; if (notes.length) pushAll(notes); }
  if (m.type === 'limit') { // the Claude usage allowance is shared by every project: pause them all until it resets
    for (const o of projects.values()) if (o !== pr) toChild(o, { type: 'limit_pause', resetsAt: m.resetsAt });
    return;
  }
  broadcast({ ...m, project: pr.id });
}
const toChild = (pr, m) => { try { if (pr.proc?.connected) { pr.proc.send(m); return true; } } catch {} return false; };

async function startProject(pr) {
  pr.status = 'starting'; pr.error = ''; pr.state = null; broadcastProjects();
  const proc = spawn(process.execPath, [SERVER, pr.path],
    { env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  pr.proc = proc; let tail = '';
  const onData = d => { tail = (tail + d).slice(-800); };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('exit', code => {
    if (pr.proc !== proc) return;
    pr.proc = null;
    if (!projects.has(pr.id)) return; // removed on purpose
    pr.status = 'offline'; pr.error = `Stopped (code ${code}). ${tail.trim().split('\n').slice(-2).join(' ')}`.slice(0, 300);
    if (code) crash('project server', `The project server for "${pr.name}" stopped with exit code ${code}. Last output:\n${tail.trim().slice(-1200)}`);
    broadcastProjects();
    if (code === 2 || code === 3) return; // a setup problem (no commits, detached HEAD, folder gone): restarting can't help
    pr.crashes = (pr.crashes || []).filter(t => Date.now() - t < 10 * 60 * 1000); pr.crashes.push(Date.now());
    if (pr.crashes.length <= 5) setTimeout(() => { if (projects.has(pr.id) && !pr.proc) startProject(pr); }, 2500);
    else { pr.error = `Stopped after crashing ${pr.crashes.length} times in 10 minutes. ${pr.error}`.slice(0, 300); broadcastProjects(); }
  });
  proc.on('message', m => { if (pr.proc === proc) onChild(pr, m); });
  proc.on('error', e => { tail += '\n' + e.message; });
  for (let i = 0; i < 60 && pr.proc === proc && pr.status !== 'online'; i++) await sleep(250);
  if (pr.proc === proc && pr.status !== 'online') { pr.status = 'offline'; pr.error = ('The project server did not start. ' + tail.trim()).slice(0, 300); broadcastProjects(); }
}

async function addProject(input, name, setup = false) {
  const top = await resolveRepo(input, setup), id = idOf(top);
  if (projects.has(id)) return projects.get(id);
  const pr = { id, path: top, name: (name || '').trim().slice(0, 40) || path.basename(top), status: 'starting', error: '', restarts: 0 };
  projects.set(id, pr); save(); broadcastProjects(); startProject(pr);
  return pr;
}
function removeProject(id) {
  const pr = projects.get(id); if (!pr) throw new Error('That project is no longer in the list.');
  projects.delete(id); save();
  killTree(pr.proc);
  broadcastProjects();
}

// ---------- setup check: is everything the app needs installed and signed in? ----------
async function probe(cmd, args, ms = 9000) {
  if (process.platform === 'win32' && /\s/.test(cmd) && !cmd.startsWith('"')) cmd = `"${cmd}"`; // shell mode splits on spaces
  try { const { stdout, stderr } = await run(cmd, args, { timeout: ms, windowsHide: true, shell: process.platform === 'win32' }); return { ok: true, out: String(stdout || stderr).trim() }; }
  catch (e) { return { ok: false, out: String(e.stdout || e.stderr || e.message || '').trim().slice(0, 200), missing: e.code === 'ENOENT' || /not recognized|not found/i.test(String(e.stderr || e.message)) }; }
}
async function setupCheck() {
  const items = [];
  const add = (id, label, ok, detail, fix) => items.push({ id, label, ok, detail, fix: ok ? '' : fix });
  const g = await probe('git', ['--version']); add('git', 'Git', g.ok, g.ok ? g.out : 'Not found', 'Install Git from git-scm.com, then restart Agent Hub.');
  const n = await probe(process.execPath, ['--version']); add('node', 'Node.js', n.ok, n.ok ? n.out : 'Not found', 'Install Node.js from nodejs.org (LTS).');
  const cl = process.env.CLAUDE_BIN || 'claude';
  const c = await probe(`"${cl}"`, ['--version']);
  add('claude', 'Claude Code', c.ok, c.ok ? c.out : 'Not installed', 'Install Claude Code (npm i -g @anthropic-ai/claude-code).');
  if (c.ok) {
    const s = await probe(`"${cl}"`, ['auth', 'status'], 12000);
    const signed = s.ok && !/not logged in|logged out|no account/i.test(s.out) && !/"loggedIn"\s*:\s*false/i.test(s.out);
    add('claude-login', 'Claude sign-in', signed, signed ? 'Signed in' : 'Not signed in', 'Open a terminal and run: claude auth login');
  }
  const sb = await sandboxStatus().catch(() => ({}));
  add('docker', 'Docker (for the sandbox)', !!sb.running, sb.running ? sb.version : sb.installed ? 'Installed, but Docker Desktop is not running' : 'Not installed', sb.installed ? 'Start Docker Desktop.' : 'Install Docker Desktop (WSL2) to run agents in a sandbox. Optional for normal projects.');
  if (sb.running) add('sandbox', 'Sandbox image', !!(sb.image && sb.network && sb.proxy), sb.image && sb.network && sb.proxy ? 'Ready (agents have no network except Claude)' : 'Not prepared yet', 'Press "Prepare sandbox" in Settings (first time takes a few minutes).');
  add('sandbox-login', 'Sandbox sign-in', !!SECRETS.sandboxToken, SECRETS.sandboxToken ? 'Set (stored encrypted by Windows)' : 'Not set', 'Run "claude setup-token" in a terminal and paste the token in Settings → Sandbox.');
  return items;
}

// ---------- messages from the app window ----------
async function onAppMessage(m) {
  if (!m || typeof m !== 'object') return;
  try {
    if (m.type === 'hub_hello') { // the window (re)loaded: send it everything it needs
      broadcast({ type: 'projects', list: [...projects.values()].map(summary) });
      for (const pr of projects.values()) if (pr.state) broadcast({ type: 'state', project: pr.id, state: pr.state });
      return;
    }
    if (m.type === 'hub_secret') { // from the desktop app only (the window cannot send this: it goes through main, which drops it)
      SECRETS.sandboxToken = typeof m.sandboxToken === 'string' ? m.sandboxToken : '';
      for (const pr of projects.values()) toChild(pr, { type: 'secret', sandboxToken: SECRETS.sandboxToken });
      return;
    }
    if (m.type === 'hub_remote_status') { broadcast(await remoteInfo()); return; }
    if (m.type === 'hub_remote_enable' || m.type === 'hub_remote_rotate') { // a new pairing link (an old one stops working)
      const token = newToken(); remoteCfg = { ...remoteCfg, enabled: true, tokenHash: hashToken(token) }; saveRemote();
      try { await restartRemote(); remoteLog({ kind: m.type === 'hub_remote_rotate' ? 'remote_new_link' : 'remote_on' }); broadcast({ ...(await remoteInfo()), link: `${remoteBase()}/#t=${token}` }); }
      catch (e) { remoteCfg.enabled = false; saveRemote(); broadcast({ ...(await remoteInfo()), error: e.message }); }
      return;
    }
    if (m.type === 'hub_remote_disable') { remoteCfg = { ...remoteCfg, enabled: false, tokenHash: '' }; saveRemote(); await stopRemote(); remoteLog({ kind: 'remote_off' }); broadcast(await remoteInfo()); return; }
    if (m.type === 'hub_crash') { crash(m.where || 'app', m.text || ''); return; }
    if (m.type === 'hub_releases') { broadcast(releaseInfo()); return; }
    if (m.type === 'hub_retro') { try { const id = startRetro(m.by); broadcast({ type: 'toast', msg: 'Retrospective sent to the PM of Agent Hub\'s own project — it will look at the numbers and propose improvements for you to approve.' }); broadcast({ type: 'retro_started', project: id }); } catch (e) { broadcast({ type: 'toast', msg: e.message, error: true }); } return; }
    if (m.type === 'hub_release_build') { // build a release from Agent Hub's own project (the dev copy)
      const pr = projects.get(m.project);
      if (!pr || !isSelfRepo(pr.path)) return broadcast({ type: 'toast', msg: 'Releases can only be built from Agent Hub\'s own project.', error: true });
      if (releasing) return broadcast({ type: 'toast', msg: 'A release is already being built.', error: true });
      releasing = { project: pr.id, stage: 'check', detail: 'Starting…' }; broadcast(releaseInfo());
      buildRelease(pr.path, RELEASES, (stage, detail) => { releasing = { project: pr.id, stage, detail }; broadcast(releaseInfo()); })
        .then(r => { releasing = null; broadcast({ type: 'toast', msg: `✓ Version ${r.version} passed its tests and health check and is ready to install (Settings → Releases).` }); broadcast(releaseInfo()); })
        .catch(e => { releasing = null; broadcast({ type: 'toast', msg: 'Release stopped: ' + e.message, error: true }); broadcast({ ...releaseInfo(), failed: { msg: e.message, out: e.out || '' } }); });
      return;
    }
    if (m.type === 'hub_stop_all') { // the big red button: every project at once
      for (const pr of projects.values()) toChild(pr, { type: 'stop_all', by: m.by || 'desktop' });
      return;
    }
    if (m.type === 'hub_sandbox_prepare') {
      ensureSandbox(msg => broadcast({ type: 'toast', msg })).then(() => setupCheck()).then(items => broadcast({ type: 'hub_check', items }))
        .catch(e => broadcast({ type: 'toast', msg: 'Sandbox: ' + e.message, error: true }));
      return;
    }
    if (m.type === 'hub_add') {
      try { const pr = await addProject(m.path, m.name, m.setup === true); broadcast({ type: 'hub_added', id: pr.id }); }
      catch (e) { broadcast({ type: 'hub_error', msg: e.message, setup: e.setup }); }
    } else if (m.type === 'hub_remove') removeProject(m.id);
    else if (m.type === 'hub_check') broadcast({ type: 'hub_check', items: await setupCheck() });
    else { // everything else belongs to one project's server
      const pr = projects.get(m.project);
      const { project, ...rest } = m;
      // Messages only the hub itself may send to a project (the sandbox token, the shared usage-limit pause, crash reports).
      if (['secret', 'limit_pause', 'self_report', 'hello'].includes(rest.type)) return;
      if (!pr || !toChild(pr, rest)) broadcast({ type: 'toast', msg: `${pr?.name || 'That project'} isn't running right now`, error: true });
    }
  } catch (e) { broadcast({ type: 'toast', msg: e.message, error: true }); }
}

// ---------- remote access (phone, over Tailscale only; see core/remote.mjs) ----------
const REMOTE_FILE = path.join(STORE_DIR, 'remote.json');
let remoteCfg = (() => { try { return { port: 47800, ...JSON.parse(fs.readFileSync(REMOTE_FILE, 'utf8')) }; } catch { return { enabled: false, tokenHash: '', port: 47800 }; } })();
let remoteSrv = null, remoteIp = '';
const saveRemote = () => { fs.mkdirSync(STORE_DIR, { recursive: true }); fs.writeFileSync(REMOTE_FILE, JSON.stringify(remoteCfg)); };
const remoteLog = e => { try { fs.appendFileSync(path.join(STORE_DIR, 'remote-audit.jsonl'), JSON.stringify({ t: Date.now(), ...e }) + '\n'); } catch {} };
const REMOTE_PAGE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui', 'remote.html'), 'utf8');
const REMOTE_CSP = appCsp(REMOTE_PAGE).replace("connect-src 'none'", "connect-src 'self'").replace("worker-src 'none'", "worker-src 'self'; manifest-src 'self'");
async function stopRemote() { if (remoteSrv) { await new Promise(r => remoteSrv.close(() => r())); remoteSrv.closeAllConnections?.(); remoteSrv = null; } }
// The secure (https) address: a certificate for this computer's Tailscale name, made and renewed by Tailscale itself
// ("tailscale cert"). Needs "HTTPS Certificates" switched on once in the Tailscale admin console. Without it, the phone
// page stays on plain http (still encrypted by Tailscale), without notifications or the microphone.
let remoteDns = '', remoteSecureWhy = '';
async function tailscaleCert() {
  if (process.env.AGENT_HUB_REMOTE_TEST_BIND) return { error: 'test' };
  let st; try { st = JSON.parse((await run('tailscale', ['status', '--json'], { timeout: 15000, windowsHide: true })).stdout); } catch { return { error: 'Tailscale is not answering.' }; }
  const dns = String(st.Self?.DNSName || '').replace(/\.$/, '');
  if (!dns) return { error: 'This computer has no Tailscale name (turn on MagicDNS in the Tailscale admin console).' };
  if (!(st.CertDomains || []).length) return { dns, error: 'HTTPS certificates are not enabled for your Tailscale network (Tailscale admin console → DNS → HTTPS Certificates → Enable).' };
  const dir = path.join(STORE_DIR, 'tls'), cf = path.join(dir, 'cert.pem'), kf = path.join(dir, 'key.pem');
  let need = true;
  try { const c = new crypto.X509Certificate(fs.readFileSync(cf)); need = Date.parse(c.validTo) - Date.now() < 30 * 864e5 || !String(c.subjectAltName || '').includes(dns); } catch {}
  if (need) {
    fs.mkdirSync(dir, { recursive: true });
    try { await run('tailscale', ['cert', '--cert-file', cf, '--key-file', kf, dns], { timeout: 180000, windowsHide: true }); }
    catch (e) { return { dns, error: 'Tailscale could not issue a certificate: ' + String(e.stderr || e.message).trim().split('\n').pop().slice(0, 200) }; }
  }
  return { dns, renewed: need, tls: { cert: fs.readFileSync(cf), key: fs.readFileSync(kf) } };
}
// While on the plain address, look every 10 minutes whether HTTPS got switched on in Tailscale, and move over by itself.
setInterval(async () => {
  if (!remoteSrv || remoteDns || process.env.AGENT_HUB_REMOTE_TEST_BIND) return;
  const c = await tailscaleCert().catch(() => null);
  if (c?.tls) { await restartRemote().catch(e => console.error('remote https:', e.message)); broadcast({ type: 'toast', msg: 'Remote access moved to the secure address ' + remoteBase() + ' — open a new pairing link on your phone (Settings → Remote access → New link).' }); broadcast(await remoteInfo()); }
}, 10 * 60 * 1000).unref();
setInterval(async () => { // renew the certificate in time (they last 90 days)
  if (!remoteSrv || !remoteDns) return;
  const c = await tailscaleCert().catch(() => null); if (c?.tls && c.renewed) restartRemote().catch(e => console.error('remote renew:', e.message));
}, 24 * 3600 * 1000).unref();
const REMOTE_FILES = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let icon = Buffer.alloc(0); try { icon = fs.readFileSync(path.join(here, 'build', 'icon.png')); } catch {}
  return {
    '/sw.js': { type: 'text/javascript; charset=utf-8', body: fs.readFileSync(path.join(here, 'ui', 'sw.js')) },
    '/manifest.webmanifest': { type: 'application/manifest+json', body: JSON.stringify({ name: 'Agent Hub', short_name: 'Agent Hub', start_url: '/', scope: '/', display: 'standalone', background_color: '#17191c', theme_color: '#17191c', icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' }] }) },
    '/icon.png': { type: 'image/png', body: icon },
  };
})();
// ---- notifications: subscriptions of the boss's phones, kept with the remote settings ----
const pushKeys = () => (remoteCfg.vapid ||= newVapidKeys(), saveRemote(), remoteCfg.vapid);
const pushSubject = () => remoteDns ? `https://${remoteDns}` : 'mailto:agent-hub@localhost';
const pushApi = {
  get publicKey() { return pushKeys().publicKey; },
  subscribe(sub, who) {
    if (!validSubscription(sub)) return { ok: false, error: 'Not a valid notification subscription' };
    remoteCfg.push = (remoteCfg.push || []).filter(s => s.endpoint !== sub.endpoint).concat([{ endpoint: sub.endpoint, keys: sub.keys, from: who, at: Date.now() }]).slice(-10);
    saveRemote(); remoteLog({ kind: 'push_on', from: who }); return { ok: true };
  },
  unsubscribe(endpoint) { remoteCfg.push = (remoteCfg.push || []).filter(s => s.endpoint !== endpoint); saveRemote(); remoteLog({ kind: 'push_off' }); },
  async test(endpoint) {
    const s = (remoteCfg.push || []).find(x => x.endpoint === endpoint); if (!s) return { ok: false, error: 'This phone is not subscribed' };
    const r = await sendPush(s, { title: 'Agent Hub', body: 'Notifications work. You will hear from your agents here.', url: '#', tag: 'test' }, pushKeys(), pushSubject());
    return { ok: r.status >= 200 && r.status < 300, error: r.error };
  },
};
let lastLimitPush = 0;
function pushAll(notes) {
  if (!remoteSrv || !(remoteCfg.push || []).length) return;
  for (const n of notes) {
    if (n.kind === 'limit') { if (Date.now() - lastLimitPush < 10 * 60 * 1000) continue; lastLimitPush = Date.now(); } // one for all projects
    for (const s of [...remoteCfg.push]) sendPush(s, n, pushKeys(), pushSubject()).then(r => {
      if (r.status === 404 || r.status === 410) { remoteCfg.push = remoteCfg.push.filter(x => x.endpoint !== s.endpoint); saveRemote(); } // that phone unsubscribed
      else if (!(r.status >= 200 && r.status < 300)) remoteLog({ kind: 'push_failed', status: r.status, error: r.error });
    });
  }
}
async function restartRemote() {
  await stopRemote();
  if (!remoteCfg.enabled || !remoteCfg.tokenHash) return;
  remoteIp = process.env.AGENT_HUB_REMOTE_TEST_BIND || await tailscaleIp(); // the test override binds to 127.0.0.1
  if (!remoteIp) throw new Error('Tailscale is not running or not signed in on this computer. Start Tailscale, then try again.');
  const cert = await tailscaleCert().catch(e => ({ error: e.message }));
  remoteDns = cert.tls ? cert.dns : ''; remoteSecureWhy = cert.tls ? '' : cert.error === 'test' ? '' : cert.error || '';
  remoteSrv = await startRemote({ ip: remoteIp, port: remoteCfg.port, tokenHash: remoteCfg.tokenHash, tls: cert.tls || null, dnsName: remoteDns, files: REMOTE_FILES, push: pushApi,
    page: REMOTE_PAGE, csp: REMOTE_CSP, getState: remoteState, getChat: remoteChat, getAgent: remoteAgent, act: remoteAct, log: remoteLog });
}
const remoteBase = () => remoteDns ? `https://${remoteDns}:${remoteCfg.port}` : `http://${remoteIp}:${remoteCfg.port}`;
async function remoteInfo() { const ip = remoteIp || await tailscaleIp(); return { type: 'remote', enabled: !!remoteCfg.enabled && !!remoteSrv, ip, port: remoteCfg.port, tailscale: !!ip, secure: !!remoteDns, address: remoteSrv ? remoteBase() : '', secureWhy: remoteSecureWhy, phones: (remoteCfg.push || []).length }; }
// What the phone sees: a summary only (no code, no diffs, no file contents).
function remoteState() {
  let limit = 0;
  const list = [...projects.values()].map(p => {
    const st = p.state || {}; if (st.plan?.status === 'rejected') limit = Math.max(limit, st.plan.resetsAt || 0);
    const pmLog = st.pm?.log || [];
    return { id: p.id, name: p.name, online: p.status === 'online', sensitive: !st.settings || st.settings.level === 'sensitive', // not loaded yet: treated as sensitive (view-only) until it is
      agents: (st.worktrees || []).filter(w => w.agent).map(w => ({ branch: w.br, status: w.agent.status, role: w.agent.role || 'builder', stalled: !!w.agent.stalled, pauseUntil: w.agent.pauseUntil || 0, task: String(w.agent.task || '').slice(0, 200), req: w.agent.req ? { id: w.agent.req.id, text: String(w.agent.req.text || '').slice(0, 400) } : null })),
      merged: (st.merged || []).length,
      pm: (() => { const last = pmLog.filter(e => (e.kind === 'text' && e.text) || e.kind === 'user').slice(-1)[0];
        return { status: st.pm ? ({ running: 'thinking', paused: 'paused' }[st.pm.status] || 'ready') : 'not started', lastId: pmLog.length ? pmLog[pmLog.length - 1].id : 0,
          preview: last ? `${last.kind === 'user' ? 'You: ' : ''}${String(last.text).replace(/^\[from the boss's phone\] /, '').replace(/[`*#>_]/g, '').replace(/\s+/g, ' ').slice(0, 160)}` : '' }; })(),
      proposals: pmLog.reduce((n, e) => n + (e.blocks || []).reduce((k, b) => k + (b.type === 'plan' && !b.dismissed ? b.tasks.filter(t => t.state === 'todo' && !t.approved).length : b.type === 'actions' ? b.items.filter(i => i.status === 'proposed').length : 0), 0), 0) };
  });
  return { projects: list, limit };
}
// The PM conversation of one project, for the phone: full texts (no code, no diffs), newest last.
function remoteChat(projectId) {
  const p = projects.get(projectId); if (!p) return null;
  const st = p.state || {}, log = st.pm?.log || [];
  const items = [];
  for (const e of log.slice(-80)) {
    if (e.kind === 'user') items.push({ id: e.id, t: e.t, from: 'boss', images: (e.images || []).slice(0, 4), phone: /^\[from the boss's phone\] /.test(e.text), text: String(e.text || '').replace(/^\[from the boss's phone\] /, '').slice(0, 6000) });
    else if (e.kind === 'text') {
      if (e.text) items.push({ id: e.id, t: e.t, from: 'pm', text: String(e.text).slice(0, 8000) });
      for (const [bi, b] of (e.blocks || []).entries()) {
        if (b.type === 'plan') items.push({ id: e.id + '-p' + bi, t: e.t, from: 'card', card: { type: 'plan', entry: e.id, block: bi, summary: b.summary || '', output: b.output || '', dismissed: !!b.dismissed,
          tasks: (b.tasks || []).map(t => ({ id: t.id, title: t.title, branch: t.branch, state: t.state || 'todo', approved: !!t.approved, blocked: !!t.blocked, queued: !!t.queued, after: t.after || [], role: t.role || 'builder', error: t.error || '' })) } });
        else if (b.type === 'actions') items.push({ id: e.id + '-a' + bi, t: e.t, from: 'card', card: { type: 'actions', entry: e.id, block: bi, items: (b.items || []).map(i => ({ do: i.do, branch: i.branch, why: i.why || '', status: i.status, note: i.note || '' })) } });
      }
    } else if (e.kind === 'note') items.push({ id: e.id, t: e.t, from: 'note', text: String(e.text || '').slice(0, 1500) });
  }
  return { project: p.id, name: p.name, sensitive: !st.settings || st.settings.level === 'sensitive', pm: st.pm ? st.pm.status : 'none', items };
}
// One agent for the phone: what it was asked, what it said and did (tool steps as short lines), and what is pending.
function remoteAgent(projectId, branch) {
  const p = projects.get(projectId); if (!p) return null;
  const w = (p.state?.worktrees || []).find(x => x.br === branch && x.agent); if (!w) return null;
  const a = w.agent, items = [];
  for (const e of (a.log || []).slice(-120)) {
    const kind = { user: 'boss', text: 'agent', note: 'note', tool: 'tool', ask: 'ask', sub: 'tool' }[e.kind]; if (!kind) continue;
    items.push({ id: e.id, t: e.t, from: kind, images: (e.images || []).slice(0, 4), text: String(e.text || '').replace(/^\[from the boss's phone\] /, '').slice(0, kind === 'tool' ? 200 : 6000), res: e.res || '' });
  }
  const rv = a.review;
  return { project: p.id, projectName: p.name, branch, status: a.status, role: a.role || 'builder', task: String(a.task || '').slice(0, 200), prompt: String(a.prompt || '').slice(0, 3000),
    error: a.error || '', req: a.req ? { id: a.req.id, text: String(a.req.text || '').slice(0, 600) } : null, ahead: w.ahead || 0, merged: !!w.merged, queued: a.queued || '',
    review: rv ? { status: rv.status, verdict: rv.verdict || '', summary: String(rv.summary || '').slice(0, 600), issues: (rv.comments || []).filter(c => c.status === 'open' && c.sev === 'issue').length } : null,
    sensitive: !p.state?.settings || p.state.settings.level === 'sensitive', items };
}
function remoteAct(projectId, msg) {
  if (msg.type === 'hub_stop_all') { for (const pr of projects.values()) toChild(pr, { type: 'stop_all', by: 'remote' }); return; }
  const pr = projects.get(projectId); if (pr) toChild(pr, msg);
}

// ---------- releases and crash reports (self-improvement) ----------
// ---------- learning across all projects (phase 9): task outcomes, per version, and the retrospective ----------
function allOutcomes(sinceMs = 0) {
  const out = [];
  let files = []; try { files = fs.readdirSync(STORE_DIR).filter(f => /^outcomes-[0-9a-f]+\.jsonl$/.test(f)); } catch {}
  for (const f of files) for (const line of String(fs.readFileSync(path.join(STORE_DIR, f), 'utf8')).split('\n')) { if (!line) continue; try { const o = JSON.parse(line); if ((o.endedAt || o.t || 0) >= sinceMs) out.push(o); } catch {} }
  return out;
}
function recentCrashes(sinceMs) { try { return String(fs.readFileSync(CRASHES, 'utf8')).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(c => c && c.t >= sinceMs); } catch { return []; } }
// How each Agent Hub version did, and whether the installed one does clearly worse than the last good one before it.
function versionStats() {
  const cur = process.env.AGENT_HUB_VERSION || '', rels = listReleases(RELEASES), byV = new Map(groupBy(allOutcomes(), 'version').map(g => [g.key, g]));
  const prevGood = rels.find(r => r.good && r.version !== cur && byV.has(r.version));
  return { byVersion: [...byV.values()].filter(g => g.key !== '?').slice(-8), compare: compareVersions(byV.get(cur), prevGood ? byV.get(prevGood.version) : null), against: prevGood?.version || '' };
}
const RETRO_FILE = path.join(STORE_DIR, 'retro.json');
function startRetro(by = 'desktop') {
  const self = [...projects.values()].find(p => isSelfRepo(p.path));
  if (!self) throw new Error('Add Agent Hub\'s own source folder as a project first: the retrospective is a conversation with its PM.');
  const since = Date.now() - 30 * 864e5, outcomes = allOutcomes(since);
  if (outcomes.length < 3) throw new Error(`Only ${outcomes.length} finished task(s) in the last 30 days — use Agent Hub a bit more first, so there is something to learn from.`);
  const vs = versionStats();
  const text = [
    '[Retrospective — Agent Hub improving itself. Requested by the boss.]',
    'Here is how Agent Hub did over the last 30 days, measured from its own logs across all projects:',
    report(outcomes, recentCrashes(since)),
    vs.compare.worse.length ? `Compared with version ${vs.against}, this version did worse: ${vs.compare.worse.join('; ')}.` : '',
    '',
    'You are the PM of Agent Hub\'s own code (this repository). Find the 1-3 changes that would most improve these numbers (fewer fix rounds, more first-try merges, fewer tokens per task, fewer times the boss has to step in, no crashes): better instructions for the PM or workers, better defaults, better checks, or code fixes. Read the relevant code first. Then propose them as ONE plan with propose_plan; every task must say how to check the improvement (a test where possible). Save general lessons with save_lesson (scope "all"). Keep it small and safe: the boss approves the plan, and a new version only reaches the installed app through a tested, health-checked release.',
  ].filter(s => s !== '').join('\n');
  if (!toChild(self, { type: 'send', branch: '@pm', text, by })) throw new Error('Agent Hub\'s own project isn\'t running right now.');
  try { fs.writeFileSync(RETRO_FILE, JSON.stringify({ last: Date.now() })); } catch {}
  return self.id;
}
// Once a week, a reminder (a notification, if the phone has them on) — the retrospective itself only runs when asked,
// so it never spends the Claude allowance by surprise.
setInterval(() => {
  let last = 0; try { last = JSON.parse(fs.readFileSync(RETRO_FILE, 'utf8')).last || 0; } catch { try { fs.writeFileSync(RETRO_FILE, JSON.stringify({ last: Date.now() })); } catch {} return; }
  if (Date.now() - last < 7 * 864e5 || allOutcomes(last).length < 3) return;
  try { fs.writeFileSync(RETRO_FILE, JSON.stringify({ last: Date.now() - 6 * 864e5 })); } catch {} // remind again in a day if ignored
  pushAll([{ title: 'Agent Hub: weekly check-up', body: 'There is enough new work to learn from. Run a retrospective from Settings → Releases in Agent Hub\'s own project.', url: '#', tag: 'retro', kind: 'retro' }]);
  broadcast({ type: 'toast', msg: 'Time for Agent Hub\'s weekly check-up: Settings → Releases → Run a retrospective (in Agent Hub\'s own project).' });
}, 6 * 3600 * 1000).unref();
const releaseInfo = () => ({ type: 'releases', current: process.env.AGENT_HUB_VERSION || '', list: listReleases(RELEASES).map(r => ({ version: r.version, commit: r.commit, builtAt: r.builtAt, good: r.good })), building: releasing, stats: versionStats(), overall: summarize(allOutcomes(Date.now() - 30 * 864e5)),
  self: [...projects.values()].filter(p => isSelfRepo(p.path)).map(p => p.id) });
const CRASHES = path.join(STORE_DIR, 'crashes.jsonl'), recentCrash = new Map();
// A crash is kept on disk and, when Agent Hub's own project is open, handed to its PM to look into (it can only propose a fix).
function crash(where, text) {
  const sig = (where + ':' + text).replace(/\d+/g, '#').slice(0, 160);
  if (Date.now() - (recentCrash.get(sig) || 0) < 10 * 60 * 1000) return; // the same problem at most once per 10 minutes
  recentCrash.set(sig, Date.now());
  try { fs.mkdirSync(STORE_DIR, { recursive: true }); fs.appendFileSync(CRASHES, JSON.stringify({ t: Date.now(), where, text: String(text).slice(0, 3000), version: process.env.AGENT_HUB_VERSION || '' }) + '\n'); } catch {}
  const rep = { type: 'self_report', where, text: String(text).slice(0, 3000), version: process.env.AGENT_HUB_VERSION || '' };
  for (const pr of projects.values()) if (isSelfRepo(pr.path) && !toChild(pr, rep)) (pr.pendingReports ||= []).push(rep); // its server is down (maybe the crash itself): deliver when it is back
}

// ---------- startup / shutdown ----------
function shutdown() { for (const pr of projects.values()) { if (pr.proc?.exitCode === null) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pr.proc.pid), '/T', '/F']); else pr.proc.kill(); } } }
process.on('exit', shutdown);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

let saved = [];
if (fs.existsSync(STORE)) {
  try { saved = JSON.parse(fs.readFileSync(STORE, 'utf8')); if (!Array.isArray(saved)) throw new Error('not a list'); }
  catch { saved = []; const aside = `${STORE}.corrupt-${Date.now()}`; try { fs.renameSync(STORE, aside); } catch {} setTimeout(() => broadcast({ type: 'toast', msg: `Your project list could not be read, so it was kept aside as ${path.basename(aside)} and the list starts empty. Add your projects again (their data is still there).`, error: true }), 4000); }
}
for (const s of [...saved, ...repoArgs.map(p => ({ path: p }))]) {
  try { await addProject(s.path, s.name); }
  catch (e) { // keep it visible (offline) so the user can see why and remove it
    const id = idOf(path.resolve(s.path)); if (!projects.has(id)) projects.set(id, { id, path: path.resolve(s.path), name: s.name || path.basename(s.path), status: 'offline', error: e.message, restarts: 99 });
  }
}
if (remoteCfg.enabled) restartRemote().catch(e => console.error('remote access:', e.message)); // was on before: back on (Tailscale only)
hubReady = true;
broadcast({ type: 'projects', list: [...projects.values()].map(summary) });
for (const m of early.splice(0)) onAppMessage(m);
