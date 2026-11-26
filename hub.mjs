// Agent Hub: ONE page, MANY projects.
// Each project runs in its own server.mjs process (so agents, PMs and worktrees can never mix across
// projects). The hub serves the page, keeps the project list, and routes every message to the right project.
// Usage: node hub.mjs [path-to-project ...] [port]      (port defaults to 3000)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');
const args = process.argv.slice(2);
const portArg = args.find(a => /^\d{2,5}$/.test(a));
const PORT = Number(portArg || process.env.PORT || 3000);
const repoArgs = args.filter(a => a !== portArg);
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
const projects = new Map(); // id -> { id, name, path, status, error, port, proc, ws, state, restarts }
const idOf = p => 'p' + crypto.createHash('sha1').update(p.toLowerCase()).digest('hex').slice(0, 6);
const summary = p => ({ id: p.id, name: p.name, path: p.path, status: p.status, error: p.error });
const save = () => { fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify([...projects.values()].map(p => ({ path: p.path, name: p.name })), null, 1)); };

const clients = new Set();
const sendTo = (ws, m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
const broadcast = m => { const s = JSON.stringify(m); for (const c of clients) if (c.readyState === 1) c.send(s); };
const broadcastProjects = () => broadcast({ type: 'projects', list: [...projects.values()].map(summary) });

const freePort = () => new Promise((res, rej) => {
  const s = net.createServer(); s.on('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], () => {});
  else proc.kill();
}

function onChild(pr, raw) {
  let m; try { m = JSON.parse(raw); } catch { return; }
  if (m.type === 'state') pr.state = m.state;
  broadcast({ ...m, project: pr.id });
}
function tryConnect(pr) {
  return new Promise(res => {
    const ws = new WebSocket(`ws://127.0.0.1:${pr.port}`); let opened = false;
    ws.on('open', () => { opened = true; pr.ws = ws; pr.status = 'online'; pr.error = ''; pr.restarts = 0; broadcastProjects(); res(true); });
    ws.on('message', raw => onChild(pr, raw));
    ws.on('error', () => { if (!opened) res(false); });
    ws.on('close', () => { if (pr.ws === ws) { pr.ws = null; if (pr.status === 'online') { pr.status = 'offline'; broadcastProjects(); } } });
  });
}

async function startProject(pr) {
  pr.status = 'starting'; pr.error = ''; pr.state = null; broadcastProjects();
  pr.port = await freePort();
  const proc = spawn(process.execPath, [SERVER, pr.path, String(pr.port)],
    { env: { ...process.env, AGENT_HUB_PARENT: String(process.pid) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  pr.proc = proc; let tail = '';
  const onData = d => { tail = (tail + d).slice(-800); };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('exit', code => {
    if (pr.proc !== proc) return;
    pr.proc = null; try { pr.ws?.close(); } catch {} pr.ws = null;
    if (!projects.has(pr.id)) return; // removed on purpose
    pr.status = 'offline'; pr.error = `Stopped (code ${code}). ${tail.trim().split('\n').slice(-2).join(' ')}`.slice(0, 300);
    broadcastProjects();
    if (pr.restarts++ < 5) setTimeout(() => { if (projects.has(pr.id) && !pr.proc) startProject(pr); }, 2500);
  });
  for (let i = 0; i < 40 && pr.proc === proc; i++) { await sleep(300); if (await tryConnect(pr)) return; }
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
  try { pr.ws?.close(); } catch {} killTree(pr.proc);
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
  const gm = await probe('gemini', ['--version']); const gk = !!process.env.GEMINI_API_KEY;
  add('gemini', 'Gemini (optional)', gm.ok && gk, gm.ok ? (gk ? 'Ready' : 'CLI found, but GEMINI_API_KEY is not set') : 'Gemini CLI not installed', 'Install the Gemini CLI and set the GEMINI_API_KEY environment variable. Skip this if you don\'t use Gemini.');
  const dk = !!process.env.DEEPSEEK_API_KEY;
  add('deepseek', 'DeepSeek (optional)', dk, dk ? 'Key found' : 'DEEPSEEK_API_KEY is not set', 'Set the DEEPSEEK_API_KEY environment variable. Skip this if you don\'t use DeepSeek.');
  return items;
}

// ---------- http + websocket for the page ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end(fs.readFileSync(path.join(HERE, 'index.html')));
  } else if (req.url === '/vendor/three.min.js') { // 3D library, served from this install (works offline)
    try { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=86400' }); res.end(fs.readFileSync(path.join(HERE, 'node_modules', 'three', 'build', 'three.min.js'))); }
    catch { res.writeHead(404); res.end(); }
  } else { res.writeHead(404); res.end(); }
});
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req)));
wss.on('connection', ws => {
  clients.add(ws); ws.on('close', () => clients.delete(ws));
  sendTo(ws, { type: 'projects', list: [...projects.values()].map(summary) });
  for (const pr of projects.values()) if (pr.state) sendTo(ws, { type: 'state', project: pr.id, state: pr.state });
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    try {
      if (m.type === 'hub_add') {
        try { const pr = await addProject(m.path, m.name, m.setup === true); sendTo(ws, { type: 'hub_added', id: pr.id }); }
        catch (e) { sendTo(ws, { type: 'hub_error', msg: e.message, setup: e.setup }); }
      } else if (m.type === 'hub_remove') removeProject(m.id);
      else if (m.type === 'hub_check') sendTo(ws, { type: 'hub_check', items: await setupCheck() });
      else { // everything else belongs to one project's server
        const pr = projects.get(m.project);
        if (!pr?.ws || pr.ws.readyState !== 1) return sendTo(ws, { type: 'toast', msg: `${pr?.name || 'That project'} isn't running right now`, error: true });
        const { project, ...rest } = m; pr.ws.send(JSON.stringify(rest));
      }
    } catch (e) { sendTo(ws, { type: 'toast', msg: e.message, error: true }); }
  });
});

// ---------- startup / shutdown ----------
function shutdown() { for (const pr of projects.values()) { if (pr.proc?.exitCode === null) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pr.proc.pid), '/T', '/F']); else pr.proc.kill(); } } }
process.on('exit', shutdown);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

let saved = [];
try { saved = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch {}
for (const s of [...saved, ...repoArgs.map(p => ({ path: p }))]) {
  try { await addProject(s.path, s.name); }
  catch (e) { // keep it visible (offline) so the user can see why and remove it
    const id = idOf(path.resolve(s.path)); if (!projects.has(id)) projects.set(id, { id, path: path.resolve(s.path), name: s.name || path.basename(s.path), status: 'offline', error: e.message, restarts: 99 });
  }
}
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Hub → http://localhost:${PORT}  (${projects.size} project${projects.size === 1 ? '' : 's'})`));
