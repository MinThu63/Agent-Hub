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
  prompt: a.prompt, log: a.log.slice(-40), reply: a.reply || '' });
const addLog = (a, text) => { if (a.log[a.log.length - 1]?.text !== text) a.log.push({ t: Date.now(), text }); };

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
}[n] || n);

// Ask the user (via the graph) to allow/deny an action. Resolves true/false.
const askUser = (a, tool, text) => new Promise(resolve => {
  const id = Math.random().toString(36).slice(2);
  a.status = 'waiting'; a.task = text; a.req = { id, tool, text };
  addLog(a, '⏸ Asked permission: ' + text);
  pending.set(id, ok => {
    pending.delete(id); a.req = null; a.status = 'running';
    a.task = ok ? 'Running approved action' : 'Action denied';
    addLog(a, ok ? '✅ You allowed it' : '⛔ You denied it');
    broadcast(); resolve(ok);
  });
  broadcast();
});

// Gemini CLI driven over ACP (Agent Client Protocol): JSON-RPC lines on stdio.
const GEMINI_MODEL = /^[\w.-]+$/.test(process.env.GEMINI_MODEL || '') ? process.env.GEMINI_MODEL : 'gemini-3.1-flash-lite';
async function runGemini(a, dir, prompt) {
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
      if (u.sessionUpdate === 'tool_call') { a.task = u.title || 'Working'; addLog(a, '🔧 ' + a.task); broadcast(); }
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
    text = ''; // drop internal chunks (e.g. mode-change notice) emitted before the real answer
    await Promise.race([call('session/prompt', { sessionId: ns.sessionId, prompt: [{ type: 'text', text: prompt }] }), exited]);
    a.reply = text.trim(); if (a.reply) addLog(a, '💬 ' + a.reply.slice(0, 400));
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
  const a = { name: `${branch}-agent`, status: 'running', task: 'Starting…', dir, branch, prompt, h: harness, log: [], reply: '', ctl: new AbortController() };
  agents.set(branch, a); broadcast();

  (async () => {
    try {
      if (harness === 'gemini') await runGemini(a, dir, prompt);
      else {
      const q = query({
        prompt,
        options: {
          cwd: dir, permissionMode: 'acceptEdits', abortController: a.ctl,
          ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
          canUseTool: (tool, input) => new Promise(resolve => {
            const id = Math.random().toString(36).slice(2);
            a.status = 'waiting'; a.task = toolLabel(tool, input);
            a.req = { id, tool, text: toolLabel(tool, input) };
            addLog(a, '⏸ Asked permission: ' + a.req.text);
            pending.set(id, ok => {
              pending.delete(id); a.req = null; a.status = 'running';
              a.task = ok ? 'Running approved action' : 'Action denied';
              addLog(a, ok ? '✅ You allowed it' : '⛔ You denied it');
              broadcast();
              resolve(ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this action.' });
            });
            broadcast();
          }),
        },
      });
      for await (const m of q) {
        if (m.type === 'assistant') {
          const tu = m.message?.content?.find?.(c => c.type === 'tool_use');
          const tx = m.message?.content?.find?.(c => c.type === 'text');
          if (tu) { a.task = toolLabel(tu.name, tu.input || {}); addLog(a, '🔧 ' + a.task); }
          if (tx) { if (!tu) a.task = tx.text.replace(/\s+/g, ' ').slice(0, 60); addLog(a, '💬 ' + tx.text.trim().slice(0, 400)); }
          broadcast();
        } else if (m.type === 'result') {
          if (m.is_error) throw new Error(m.result || 'Agent error');
          a.reply = m.result || '';
        }
      }
      }
      // commit any leftover work so it shows on the graph
      if ((await git(['status', '--porcelain'], dir)).length) {
        await git(['add', '-A'], dir);
        await git(['-c', `user.name=${harness === 'gemini' ? 'Gemini' : 'Claude'} Agent`, '-c', 'user.email=agent@local', 'commit', '-m', `agent: ${prompt.slice(0, 60)}`], dir);
      }
      a.status = 'done'; a.task = 'Finished';
    } catch (e) {
      a.status = 'idle'; a.error = a.ctl.signal.aborted ? 'Stopped' : e.message; a.task = a.error;
    }
    broadcast();
  })();
}

// ---------- actions ----------
async function action(msg) {
  const { type, branch } = msg;
  switch (type) {
    case 'start': return startAgent(msg.branch.trim(), msg.prompt.trim(), msg.harness || 'claude');
    case 'resolve': { const f = pending.get(msg.id); if (f) f(!!msg.allow); return; }
    case 'stop': agents.get(branch)?.ctl.abort(); return;
    case 'commit': {
      const wt = (await readState()).worktrees.find(w => w.br === branch);
      await git(['add', '-A'], wt.path);
      await git(['-c', 'user.name=You', '-c', 'user.email=you@local', 'commit', '-m', msg.message || 'manual commit'], wt.path);
      return;
    }
    case 'merge': {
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
  agents.delete(branch);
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
    try { await action(JSON.parse(raw)); } catch (e) { notify(e.message, true); }
    broadcast();
  });
});

MAIN = await git(['symbolic-ref', '--short', 'HEAD']);
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Graph → http://localhost:${PORT}  (repo: ${REPO}, main: ${MAIN})`));
