// Agent Graph hub: ONE page, MANY projects.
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
const STORE_DIR = path.join(HERE, '.agent-graph');
const STORE = path.join(STORE_DIR, 'projects.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const git = async (cwd, a) => (await run('git', a, { cwd })).stdout.trim();

// A project must be a folder that is a Git project with at least one commit.
async function resolveRepo(input) {
  const dir = path.resolve(String(input || '').trim().replace(/^["']|["']$/g, ''));
  if (!String(input || '').trim()) throw new Error('Enter the folder of your project.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`That folder doesn't exist: ${dir}`);
  let top;
  try { top = path.resolve(await git(dir, ['rev-parse', '--show-toplevel'])); }
  catch { throw new Error("That folder isn't a Git project yet. In that folder run: git init, add your files, and make a first commit. Then add it again."); }
  try { await git(top, ['rev-parse', 'HEAD']); }
  catch { throw new Error('That Git project has no commits yet. Make a first commit, then add it again.'); }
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
    { env: { ...process.env, AGENT_GRAPH_PARENT: String(process.pid) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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

async function addProject(input, name) {
  const top = await resolveRepo(input), id = idOf(top);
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

// ---------- http + websocket for the page ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end(fs.readFileSync(path.join(HERE, 'index.html')));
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
        try { const pr = await addProject(m.path, m.name); sendTo(ws, { type: 'hub_added', id: pr.id }); }
        catch (e) { sendTo(ws, { type: 'hub_error', msg: e.message }); }
      } else if (m.type === 'hub_remove') removeProject(m.id);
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
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Graph hub → http://localhost:${PORT}  (${projects.size} project${projects.size === 1 ? '' : 's'})`));
