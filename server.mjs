// Agent Graph server: real git graph + Claude agents in worktrees.
// Usage: node server.mjs <path-to-git-repo> [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { query } from '@anthropic-ai/claude-agent-sdk';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.argv[2] || '.');
const PORT = Number(process.argv[3] || 3000);
const WT_ROOT = path.join(path.dirname(REPO), path.basename(REPO) + '-worktrees');
const CLAUDE_BIN = process.env.CLAUDE_BIN || undefined; // optional override

const git = async (args, cwd = REPO) => {
  const { stdout } = await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
};

let MAIN = 'main';
const agents = new Map(); // branch -> agent
const pending = new Map(); // requestId -> resolve fn

// ---------- git state ----------
async function readState() {
  const branches = (await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean);
  const order = [MAIN, ...branches.filter(b => b !== MAIN)];
  const raw = await git(['log', '--all', '--topo-order', '--format=%H%x1f%h%x1f%P%x1f%s%x1f%an%x1f%ar', '--max-count=200']).catch(() => '');
  const commits = raw ? raw.split('\n').map(l => {
    const [H, h, P, s, an, ar] = l.split('\x1f');
    return { full: H, id: h, p: P ? P.split(' ') : [], msg: s, author: an, when: ar };
  }) : [];
  // claim commits per branch by walking first parents (main first)
  const byFull = new Map(commits.map(c => [c.full, c]));
  for (const b of order) {
    let cur = (await git(['rev-parse', b]).catch(() => ''));
    while (cur && byFull.has(cur) && !byFull.get(cur).br) {
      const c = byFull.get(cur); c.br = b; cur = c.p[0];
    }
  }
  for (const c of commits) { c.br ||= MAIN; }
  for (const c of commits) c.p = c.p.map(x => byFull.get(x)?.id).filter(Boolean);
  // worktrees
  const wtRaw = await git(['worktree', 'list', '--porcelain']);
  const wts = wtRaw.split('\n\n').map(b => {
    const o = {}; b.split('\n').forEach(l => { const [k, ...v] = l.split(' '); o[k] = v.join(' '); });
    return { path: o.worktree, br: (o.branch || '').replace('refs/heads/', '') };
  }).filter(w => w.br);
  const worktrees = [];
  for (const b of order) {
    const wt = wts.find(w => w.br === b);
    if (!wt && !agents.has(b)) continue;
    const a = agents.get(b);
    let dirty = 0;
    if (wt) dirty = (await git(['status', '--porcelain'], wt.path).catch(() => '')).split('\n').filter(Boolean).length;
    worktrees.push({ br: b, path: wt?.path, dirty, agent: a ? publicAgent(a) : null });
  }
  return { repo: path.basename(REPO), main: MAIN, lanes: order, commits, worktrees };
}
const publicAgent = a => ({ name: a.name, h: a.h, status: a.status, task: a.task, req: a.req || null, error: a.error || null,
  prompt: a.prompt, log: a.log.slice(-300) });
// kinds: user | text | tool | ask | note
const addLog = (a, text, kind = 'note') => {
  const last = a.log[a.log.length - 1];
  if (kind !== 'user' && kind !== 'ask' && last?.text === text && last.kind === kind) return last;
  const e = { t: Date.now(), kind, text: String(text).slice(0, 4000) }; a.log.push(e); return e;
};
// Inbox lets a running agent receive follow-up messages from the user.
const mkInbox = a => {
  a.inbox = []; a.wake = null; a.closed = false;
  a.next = () => new Promise(res => { if (a.inbox.length) return res(a.inbox.shift()); if (a.closed) return res(null); a.wake = res; });
  a.push = t => { if (a.wake) { const w = a.wake; a.wake = null; w(t); } else a.inbox.push(t); };
  a.close = () => { a.closed = true; if (a.wake) { const w = a.wake; a.wake = null; w(null); } };
};
async function finishTurn(a) {
  try { // commit leftover work so it shows on the graph
    if ((await git(['status', '--porcelain'], a.dir)).length) {
      await git(['add', '-A'], a.dir);
      const who = a.h === 'gemini' ? 'Gemini' : 'Claude';
      await git(['-c', `user.name=${who} Agent`, '-c', 'user.email=agent@local', 'commit', '-m', `agent: ${(a.lastPrompt || a.prompt).slice(0, 60)}`], a.dir);
    }
  } catch (e) { addLog(a, 'Auto-commit failed: ' + e.message, 'note'); }
  a.status = a.inbox.length ? 'running' : 'done'; a.task = a.inbox.length ? 'Thinking…' : 'Finished'; broadcast();
}

// Everything the Changes tab needs for one branch, plus the merge gate.
async function changesFor(branch) {
  if (branch === MAIN) throw new Error('This is the main branch');
  const base = await git(['merge-base', MAIN, branch]);
  const tip = await git(['rev-parse', branch]);
  const lines = s => s.split('\n').filter(Boolean);
  const stat = new Map(lines(await git(['diff', '--name-status', base, tip])).map(l => { const [s, ...f] = l.split('\t'); return [f[f.length - 1], s[0]]; }));
  const files = lines(await git(['diff', '--numstat', base, tip])).map(l => {
    const [ad, de, ...f] = l.split('\t'); const file = f[f.length - 1];
    return { file, add: ad === '-' ? 0 : +ad, del: de === '-' ? 0 : +de, st: stat.get(file) || 'M' };
  });
  let patch = await git(['diff', '--no-color', base, tip]);
  const truncated = patch.length > 400000; if (truncated) patch = patch.slice(0, 400000);
  const commits = lines(await git(['log', '--format=%h%x1f%s%x1f%ar', `${base}..${branch}`])).map(l => { const [id, msg, when] = l.split('\x1f'); return { id, msg, when }; });
  const [behind, ahead] = (await git(['rev-list', '--left-right', '--count', `${MAIN}...${branch}`])).split(/\s+/).map(Number);
  const a = agents.get(branch);
  const wtDir = a?.dir || path.join(WT_ROOT, branch.replace(/[\\/]/g, '-'));
  const uncommitted = fs.existsSync(wtDir) ? lines(await git(['status', '--porcelain'], wtDir).catch(() => '')).length : 0;
  let reason = '';
  if (a && (a.status === 'running' || a.status === 'waiting')) reason = `${a.name} is still working`;
  else if (uncommitted) reason = `${uncommitted} uncommitted change${uncommitted > 1 ? 's' : ''} in the worktree`;
  else if (!ahead) reason = 'No new commits to merge';
  return { branch, ahead, behind, files, patch, truncated, commits, uncommitted, gate: { ok: !reason, reason } };
}

// ---------- broadcast ----------
const wss = new WebSocketServer({ noServer: true });
let timer;
const broadcast = () => { clearTimeout(timer); timer = setTimeout(async () => {
  try { const s = JSON.stringify({ type: 'state', state: await readState() });
    for (const c of wss.clients) if (c.readyState === 1) c.send(s); } catch (e) { console.error('state', e.message); }
}, 60); };
const notify = (msg, error = false) => { const s = JSON.stringify({ type: 'toast', msg, error });
  for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

// ---------- agents ----------
const toolLabel = (n, i) => ({
  Bash: `Run: ${i.command}`, Edit: `Edit ${i.file_path}`, Write: `Write ${i.file_path}`,
  Read: `Read ${i.file_path}`, MultiEdit: `Edit ${i.file_path}`,
  Glob: `Find ${i.pattern}`, Grep: `Search ${i.pattern}`,
}[n] || n);

// Ask the user (via the graph) to allow/deny an action. Resolves true/false.
const askUser = (a, tool, text) => new Promise(resolve => {
  const id = Math.random().toString(36).slice(2);
  a.status = 'waiting'; a.task = text; a.req = { id, tool, text };
  const entry = addLog(a, text, 'ask');
  pending.set(id, ok => {
    pending.delete(id); a.req = null; a.status = 'running';
    a.task = ok ? 'Running approved action' : 'Action denied';
    entry.res = ok ? 'allowed' : 'denied';
    broadcast(); resolve(ok);
  });
  broadcast();
});

async function runClaude(a) {
  async function* inputs() {
    for (;;) { const t = await a.next(); if (t === null) return;
      yield { type: 'user', message: { role: 'user', content: t }, parent_tool_use_id: null }; }
  }
  const q = query({
    prompt: inputs(),
    options: {
      cwd: a.dir, permissionMode: 'acceptEdits', abortController: a.ctl,
      ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      canUseTool: async (tool, input) => (await askUser(a, tool, toolLabel(tool, input)))
        ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this action.' },
    },
  });
  for await (const m of q) {
    if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type === 'tool_use') { a.task = toolLabel(c.name, c.input || {}); addLog(a, a.task, 'tool'); }
        else if (c.type === 'text' && c.text.trim()) { a.task = c.text.replace(/\s+/g, ' ').trim().slice(0, 60); addLog(a, c.text.trim(), 'text'); }
      }
      broadcast();
    } else if (m.type === 'result') {
      if (m.is_error) addLog(a, 'Error: ' + (m.result || 'agent error'), 'note');
      await finishTurn(a);
    }
  }
}

// Gemini CLI driven over ACP (Agent Client Protocol): JSON-RPC lines on stdio.
const GEMINI_MODEL = /^[\w.-]+$/.test(process.env.GEMINI_MODEL || '') ? process.env.GEMINI_MODEL : 'gemini-3.1-flash-lite';
async function runGemini(a) {
  const dir = a.dir;
  const p = spawn(`gemini --acp --skip-trust -m ${GEMINI_MODEL}`, { cwd: dir, shell: true, env: process.env, windowsHide: true });
  const kill = () => { try { execFile('taskkill', ['/PID', String(p.pid), '/T', '/F']); } catch {} p.kill(); };
  a.ctl.signal.addEventListener('abort', kill);
  let stderr = '', text = '', nextId = 0; const waiting = new Map();
  p.stderr.on('data', d => { stderr = (stderr + d).slice(-600); });
  const out = m => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId; waiting.set(id, { resolve, reject }); out({ id, method, params });
  });
  const exited = new Promise((_, reject) => p.on('exit', code => {
    for (const w of waiting.values()) w.reject(new Error(a.ctl.signal.aborted ? 'Stopped' : `Gemini exited (${code}) ${stderr.trim().slice(-200)}`));
    reject(new Error('exited'));
  }));
  exited.catch(() => {});
  readline.createInterface({ input: p.stdout }).on('line', async line => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined && m.id && waiting.has(m.id)) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      return m.error ? w.reject(new Error(m.error.message || 'Gemini error')) : w.resolve(m.result);
    }
    if (m.method === 'session/request_permission') {
      const opts = m.params.options || [], tc = m.params.toolCall || {};
      const ok = await askUser(a, tc.kind || 'tool', tc.title || 'Gemini action');
      const pick = ok ? opts.find(o => o.kind === 'allow_once') : opts.find(o => o.kind === 'reject_once');
      return out({ id: m.id, result: { outcome: pick ? { outcome: 'selected', optionId: pick.optionId } : { outcome: 'cancelled' } } });
    }
    if (m.method === 'session/update') {
      const u = m.params.update || {};
      if (u.sessionUpdate === 'tool_call') { a.task = u.title || 'Working'; addLog(a, a.task, 'tool'); broadcast(); }
      else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        text += u.content.text; a.task = text.replace(/\s+/g, ' ').trim().slice(0, 60); broadcast();
      }
    } else if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: 'Not supported' } });
  });
  try {
    await Promise.race([call('initialize', { protocolVersion: 1, clientCapabilities: {} }), exited]);
    await Promise.race([call('authenticate', { methodId: 'gemini-api-key' }), exited]);
    const ns = await Promise.race([call('session/new', { cwd: dir, mcpServers: [] }), exited]);
    await call('session/set_mode', { sessionId: ns.sessionId, modeId: 'autoEdit' }).catch(() => {}); // edits auto-allowed; shell still asks
    for (;;) { // one prompt per user message; the process stays alive between turns
      const t = await Promise.race([a.next(), exited]);
      if (t === null) break;
      text = ''; // drop internal chunks (e.g. mode-change notice) emitted before the real answer
      await Promise.race([call('session/prompt', { sessionId: ns.sessionId, prompt: [{ type: 'text', text: t }] }), exited]);
      if (text.trim()) addLog(a, text.trim(), 'text');
      await finishTurn(a);
    }
  } finally { a.ctl.signal.removeEventListener('abort', kill); kill(); }
}

async function startAgent(branch, prompt, harness = 'claude') {
  if (agents.has(branch)) throw new Error(`Agent already exists on ${branch}`);
  if (!['claude', 'gemini'].includes(harness)) throw new Error('Unknown agent type');
  if (harness === 'gemini' && !process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set for the server');
  const dir = path.join(WT_ROOT, branch.replace(/[\\/]/g, '-'));
  fs.mkdirSync(WT_ROOT, { recursive: true });
  const exists = (await git(['branch', '--list', branch])).length > 0;
  await git(exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, MAIN]);
  const a = { name: `${branch}-agent`, status: 'running', task: 'Starting…', dir, branch, prompt, h: harness, log: [], ctl: new AbortController() };
  mkInbox(a); addLog(a, prompt, 'user'); a.inbox.push(prompt);
  agents.set(branch, a); broadcast();

  (async () => {
    try { await (harness === 'gemini' ? runGemini(a) : runClaude(a)); }
    catch (e) { a.status = 'idle'; a.error = a.ctl.signal.aborted ? 'Stopped' : e.message; a.task = a.error; a.req = null; addLog(a, a.error, 'note'); }
    broadcast();
  })();
}

// Send a follow-up message to a running or finished agent.
function sendToAgent(branch, raw) {
  const a = agents.get(branch), text = (raw || '').trim();
  if (!a) throw new Error('No agent on this branch');
  if (!text) return;
  if (a.status === 'idle') throw new Error(`${a.name} has stopped — start a new agent on a new branch`);
  if (a.req) pending.get(a.req.id)?.(false); // replying instead of approving = deny, then redirect
  a.lastPrompt = text; addLog(a, text, 'user');
  a.status = 'running'; a.task = 'Thinking…'; a.push(text);
}

// ---------- actions ----------
async function action(msg) {
  const { type, branch } = msg;
  switch (type) {
    case 'start': return startAgent(msg.branch.trim(), msg.prompt.trim(), msg.harness || 'claude');
    case 'resolve': { const f = pending.get(msg.id); if (f) f(!!msg.allow); return; }
    case 'send': return sendToAgent(branch, msg.text);
    case 'stop': agents.get(branch)?.ctl.abort(); return;
    case 'commit': {
      const wt = (await readState()).worktrees.find(w => w.br === branch);
      await git(['add', '-A'], wt.path);
      await git(['-c', 'user.name=You', '-c', 'user.email=you@local', 'commit', '-m', msg.message || 'manual commit'], wt.path);
      return;
    }
    case 'merge': {
      const gate = (await changesFor(branch)).gate;
      if (!gate.ok) throw new Error(`Can't merge: ${gate.reason}`);
      try { await git(['merge', '--no-ff', '-m', `merge: ${branch} into ${MAIN}`, branch]); }
      catch (e) { await git(['merge', '--abort']).catch(() => {}); throw new Error('Merge conflict — merge aborted'); }
      cleanup(branch, false); notify(`Merged ${branch}`); return;
    }
    case 'rebase': {
      const wt = (await readState()).worktrees.find(w => w.br === branch);
      try { await git(['rebase', MAIN], wt.path); } catch { await git(['rebase', '--abort'], wt.path).catch(() => {}); throw new Error('Rebase conflict — aborted'); }
      return;
    }
    case 'push': await git(['push', '-u', 'origin', branch]); notify(`Pushed ${branch}`); return;
    case 'delete': {
      if (branch === MAIN) throw new Error('Cannot delete main');
      agents.get(branch)?.ctl.abort(); cleanup(branch, true); return;
    }
  }
}
async function cleanup(branch, deleteBranch) {
  const live = agents.get(branch);
  live?.close?.(); // ends the agent's session (its process exits)
  agents.delete(branch);
  if (live) await new Promise(r => setTimeout(r, 1200)); // let the process release the folder (Windows)
  const dir = path.join(WT_ROOT, branch.replace(/[\\/]/g, '-'));
  await git(['worktree', 'remove', '--force', dir]).catch(() => {});
  if (deleteBranch) await git(['branch', '-D', branch]).catch(() => {});
  broadcast();
}

// ---------- http + ws ----------
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(fs.readFileSync(path.join(HERE, 'index.html')));
  } else { res.writeHead(404); res.end(); }
});
server.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req)));
wss.on('connection', async ws => {
  ws.send(JSON.stringify({ type: 'state', state: await readState() }));
  ws.on('message', async raw => {
    try {
      const m = JSON.parse(raw);
      if (m.type === 'changes') ws.send(JSON.stringify({ type: 'changes', branch: m.branch, data: await changesFor(m.branch).catch(e => ({ branch: m.branch, error: e.message })) }));
      else await action(m);
    } catch (e) { notify(e.message, true); }
    broadcast();
  });
});

if (!fs.existsSync(REPO)) { console.error(`Folder not found: ${REPO}\nUsage: node server.mjs <path-to-git-repo> [port]`); process.exit(1); }
try { MAIN = await git(['symbolic-ref', '--short', 'HEAD']); }
catch { console.error(`Not a git repo with at least one commit: ${REPO}\nRun: git init -b main && git add -A && git commit -m init`); process.exit(1); }
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Graph → http://localhost:${PORT}  (repo: ${REPO}, main: ${MAIN})`));
