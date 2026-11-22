// Agent Hub server: real git graph + Claude agents in worktrees.
// Usage: node server.mjs <path-to-git-repo> [port]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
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
  // PM proposals about a branch that is gone or already merged can no longer be acted on: close them so they don't keep asking for approval
  const liveBr = new Set(worktrees.map(w => w.br));
  for (const e of pm?.log || []) for (const b of e.blocks || []) if (b.type === 'actions') for (const it of b.items)
    if (it.status === 'proposed' && it.branch && !liveBr.has(it.branch)) { it.status = 'skipped'; it.note = 'That branch is already merged or removed.'; }
  return { repo: path.basename(REPO), main: MAIN, lanes: order, commits, worktrees, pm: await pmView(), workers: WORKERS(), merged: await mergedList() };
}
const publicAgent = a => ({ name: a.name, h: a.h, status: a.status, task: a.task, req: a.req || null, error: a.error || null,
  prompt: a.prompt, log: a.log.slice(-300), review: a.review || null, subs: (a.subs || []).slice(-12),
  since: a.since || 0, touched: touchedFiles(a).length });
// Files an agent has written or edited this session, taken from its activity log (shows progress before anything is committed).
const touchedFiles = a => [...new Set(a.log.filter(l => l.kind === 'tool' && /^(Edit|Write) /.test(l.text)).map(l => l.text.replace(/^(Edit|Write) /, '')))];
const fmtAge = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`; };

// Read-only shell commands that never need approval. Strict on purpose: one simple command, no shell
// operators, no redirects, no substitution, and no git flags that can write files or run programs.
const READONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base', 'name-rev']);
const READONLY_PLAIN = new Set(['ls', 'dir', 'pwd', 'whoami', 'cat', 'head', 'tail', 'wc']);
function isReadOnlyCommand(cmd) {
  if (typeof cmd !== 'string' || cmd.length > 300 || /[;&|<>`$(){}\\\n\r"'*?!]/.test(cmd)) return false;
  const [bin, ...args] = cmd.trim().split(/\s+/);
  if (args.some(x => !/^[\w.\/@:^~=,+-]+$/.test(x) || /^(--output|-O|--ext-diff|--textconv|--open-files-in-pager|--exec|-c$|-C$)/.test(x))) return false;
  if (READONLY_PLAIN.has(bin)) return true;
  if (bin !== 'git') return false;
  const sub = args[0] === '--no-pager' ? args[1] : args[0];
  if (READONLY_GIT.has(sub)) return true;
  if (sub === 'branch') return args.slice(1).every(x => /^(-a|-r|-v|-vv|--list|--show-current)$/.test(x));
  return false;
}
// kinds: user | text | tool | ask | note
let LOGSEQ = 0;
const addLog = (a, text, kind = 'note') => {
  const last = a.log[a.log.length - 1];
  if (kind !== 'user' && kind !== 'ask' && last?.text === text && last.kind === kind) return last;
  const e = { id: ++LOGSEQ, t: Date.now(), kind, text: String(text).slice(0, 4000) }; a.log.push(e); return e;
};
// Inbox lets a running agent receive follow-up messages from the user.
const mkInbox = a => {
  a.inbox = []; a.wake = null; a.closed = false;
  a.next = () => new Promise(res => { if (a.inbox.length) return res(a.inbox.shift()); if (a.closed) return res(null); a.wake = res; });
  a.push = t => { if (a.wake) { const w = a.wake; a.wake = null; w(t); } else a.inbox.push(t); };
  a.close = () => { a.closed = true; if (a.wake) { const w = a.wake; a.wake = null; w(null); } };
};
async function finishTurn(a) {
  // SAFETY: the PM works in the main folder and is read-only — it must never auto-commit anything.
  if (a.pm) { a.status = a.inbox.length ? 'running' : 'done'; a.task = a.inbox.length ? 'Thinking…' : 'Ready'; broadcast(); return; }
  for (const s of a.subs || []) if (s.status === 'running') { s.status = 'done'; s.endedAt ||= Date.now(); } // helpers can't outlive the turn
  try { // commit leftover work so it shows on the graph
    if ((await git(['status', '--porcelain'], a.dir)).length) {
      await git(['add', '-A'], a.dir);
      const who = { gemini: 'Gemini', deepseek: 'DeepSeek' }[a.h] || 'Claude';
      await git(['-c', `user.name=${who} Agent`, '-c', 'user.email=agent@local', 'commit', '-m', `agent: ${(a.lastPrompt || a.prompt).slice(0, 60)}`], a.dir);
    }
  } catch (e) { addLog(a, 'Auto-commit failed: ' + e.message, 'note'); }
  a.status = a.inbox.length ? 'running' : 'done'; a.task = a.inbox.length ? 'Thinking…' : 'Finished'; if (a.inbox.length) a.since = Date.now(); broadcast();
  const lastText = [...a.log].reverse().find(l => l.kind === 'text')?.text || '';
  pmEvent(a, 'finished its work', lastText.replace(/\s+/g, ' ').slice(0, 220));
}

const lines = s => s.split('\n').filter(Boolean);

// Branches merged into main through this app, newest first. Read from git history, so it survives restarts
// and still shows branches whose agent and worktree are long gone.
async function mergedList(limit = 15) {
  try {
    const out = await git(['log', MAIN, '--first-parent', '--merges', '-n', String(limit), '--format=%h%x09%cI%x09%s']);
    return lines(out).map(l => { const [hash, at, subj] = l.split('\t'); const m = /^merge: (.+) into /.exec(subj || ''); return m ? { branch: m[1], hash, at } : null; }).filter(Boolean);
  } catch { return []; }
}

// Would merging this branch into main conflict? A dry run (git merge-tree) touches nothing; returns the conflicting files.
async function conflictFiles(branch) {
  try { await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', MAIN, branch]); return []; }
  catch (e) {
    if (e.code !== 1) return []; // exit 1 = conflicts; anything else (old git, error) = don't claim a conflict
    return lines(String(e.stdout || '')).slice(1).map(s => s.trim()).filter(Boolean); // first line is the result tree id
  }
}

// Facts about a branch that decide which git actions are possible right now.
async function branchInfo(branch) {
  const isMain = branch === MAIN;
  const [behind, ahead] = isMain ? [0, 0]
    : (await git(['rev-list', '--left-right', '--count', `${MAIN}...${branch}`])).split(/\s+/).map(Number);
  const a = agents.get(branch);
  const dir = isMain ? REPO : (a?.dir || path.join(WT_ROOT, branch.replace(/[\\/]/g, '-')));
  const hasWt = fs.existsSync(dir);
  const uncommitted = hasWt ? lines(await git(['status', '--porcelain'], dir).catch(() => '')).length : 0;
  const working = !!a && (a.status === 'running' || a.status === 'waiting');
  let reason = '';
  const conflicts = !isMain && ahead ? await conflictFiles(branch) : [];
  const openIssues = a?.review?.status === 'done' ? a.review.comments.filter(c => c.status === 'open' && c.sev === 'issue').length : 0;
  if (working) reason = `${a.name} is still working`;
  else if (a?.review?.status === 'running') reason = `${a.review.reviewer} is still reviewing`;
  else if (uncommitted) reason = `${uncommitted} uncommitted change${uncommitted > 1 ? 's' : ''} in the worktree`;
  else if (openIssues) reason = `${openIssues} review issue${openIssues > 1 ? 's' : ''} still open — send ${openIssues > 1 ? 'them' : 'it'} to the author or dismiss`;
  else if (conflicts.length) reason = `Would conflict with ${MAIN} in ${conflicts.slice(0, 3).join(', ')}${conflicts.length > 3 ? '…' : ''} — ask the agent to update from ${MAIN} first`;
  else if (!ahead) reason = 'No new commits to merge';
  return { isMain, ahead, behind, agent: a, dir, hasWt, uncommitted, working, conflicts, reason };
}

// The right-click menu: every action, whether it can run now, why not, and the exact command.
async function menuFor(branch) {
  const i = await branchInfo(branch);
  const hasOrigin = lines(await git(['remote'])).includes('origin');
  let upAhead = 0, upBehind = 0, upstream = false;
  if (hasOrigin) {
    try { [upBehind, upAhead] = (await git(['rev-list', '--left-right', '--count', `${branch}@{u}...${branch}`])).split(/\s+/).map(Number); upstream = true; } catch {}
  }
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const wt = `git -C "${i.dir}"`;
  const items = [];

  // Commit
  let reason = !i.hasWt ? 'No worktree for this branch' : i.working ? 'Agent is still writing' : !i.uncommitted ? 'No changes to commit' : '';
  items.push({ id: 'commit', label: 'Commit all changes', hint: i.uncommitted ? plural(i.uncommitted, 'file') : '', cmd: `${wt} add -A && ${wt} commit -m "<message>"`, enabled: !reason, reason });

  // Push (becomes Force push after a rebase made history diverge)
  const force = upstream && upBehind > 0 && upAhead > 0;
  reason = !hasOrigin ? 'No remote called "origin" yet' : (upstream && !upAhead && !upBehind) ? 'Already in sync with origin' : '';
  items.push({ id: 'push', label: force ? 'Force push' : 'Push', force, hint: force ? 'overwrites origin' : upstream ? `↑${upAhead}` : 'first push',
    cmd: force ? `git push --force-with-lease origin ${branch}` : `git push -u origin ${branch}`, enabled: !reason, reason });

  // Merge
  reason = i.isMain ? 'This is the main branch' : i.reason;
  items.push({ id: 'merge', label: `Merge into ${MAIN}`, hint: i.ahead ? plural(i.ahead, 'commit') : '', cmd: `git merge --no-ff ${branch}`, enabled: !reason, reason });

  // Rebase
  reason = i.isMain ? 'This is the main branch' : !i.hasWt ? 'No worktree for this branch' : i.working ? 'Agent is still working'
    : i.uncommitted ? 'Commit your changes first' : !i.behind ? `Already on latest ${MAIN}` : '';
  items.push({ id: 'rebase', label: `Rebase on ${MAIN}`, hint: i.behind ? `${i.behind} behind` : '', cmd: `${wt} rebase ${MAIN}`, enabled: !reason, reason });

  // Remove
  reason = i.isMain ? 'This is the main branch' : i.working ? 'Agent is still working — stop it first' : '';
  const loses = i.ahead > 0 || i.uncommitted > 0;
  items.push({ id: 'delete', label: 'Remove worktree + branch', danger: true, confirm: !reason && loses,
    hint: loses ? `drops ${i.ahead ? plural(i.ahead, 'commit') : plural(i.uncommitted, 'change')}` : 'fully merged',
    cmd: `git worktree remove --force "${i.dir}" && git branch -D ${branch}`, enabled: !reason, reason });
  return { branch, path: i.hasWt ? i.dir : '', items };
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
  const { ahead, behind, uncommitted, reason, conflicts } = await branchInfo(branch);
  return { branch, tip, ahead, behind, files, patch, truncated, commits, uncommitted, conflicts, gate: { ok: !reason, reason } };
}

// ---------- broadcast ----------
const wss = new WebSocketServer({ noServer: true });
let timer;
const broadcast = () => { clearTimeout(timer); timer = setTimeout(async () => {
  try { await tickPlans().catch(e => console.error('plans', e.message));
    const s = JSON.stringify({ type: 'state', state: await readState() });
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
    savePm(); saveAgents(); } catch (e) { console.error('state', e.message); }
}, 60); };
const notify = (msg, error = false) => { const s = JSON.stringify({ type: 'toast', msg, error });
  for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

// ---------- agents ----------
const toolLabel = (n, i) => ({
  Bash: `Run: ${i.command}`, Edit: `Edit ${i.file_path}`, Write: `Write ${i.file_path}`,
  Read: `Read ${i.file_path}`, MultiEdit: `Edit ${i.file_path}`,
  Glob: `Find ${i.pattern}`, Grep: `Search ${i.pattern}`,
  Agent: `Helper: ${i.description || ''}`, Task: `Helper: ${i.description || ''}`,
}[n] || n);

// Ask the user (via the graph) to allow/deny an action. Resolves true/false. `via` = the helper that asked, if any.
const askUser = (a, tool, text, via = '') => new Promise(resolve => {
  const id = Math.random().toString(36).slice(2);
  a.status = 'waiting'; a.task = text; a.req = { id, tool, text, via };
  const entry = addLog(a, text, 'ask'); if (via) entry.via = via;
  pending.set(id, ok => {
    pending.delete(id); a.req = null; a.status = 'running';
    a.task = ok ? 'Running approved action' : 'Action denied';
    entry.res = ok ? 'allowed' : 'denied';
    broadcast(); resolve(ok);
  });
  broadcast();
});

// DeepSeek runs through the Claude Code engine, pointed at DeepSeek's Anthropic-compatible API
// (https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code). Key comes from DEEPSEEK_API_KEY.
const DEEPSEEK_MODEL = /^[\w.\-\[\]]+$/.test(process.env.DEEPSEEK_MODEL || '') ? process.env.DEEPSEEK_MODEL : 'deepseek-flash[1m]';
function deepseekEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY; delete env.CLAUDE_CODE_OAUTH_TOKEN; // nothing else may win over the DeepSeek token
  // SECURITY: use an isolated, empty Claude config folder. Otherwise Claude Code sends the user's own
  // Claude sign-in token to DeepSeek instead of the DeepSeek key (verified against a local fake server).
  const cfg = path.join(process.env.AGENT_HUB_DATA || path.join(HERE, '.agent-hub'), 'deepseek-config'); fs.mkdirSync(cfg, { recursive: true });
  return Object.assign(env, {
    CLAUDE_CONFIG_DIR: cfg,
    ANTHROPIC_BASE_URL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic', // override only for local testing
    ANTHROPIC_AUTH_TOKEN: process.env.DEEPSEEK_API_KEY,
    ANTHROPIC_MODEL: DEEPSEEK_MODEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: DEEPSEEK_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: DEEPSEEK_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
    CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '786432',
  });
}

// Helpers (subagents): Claude Code reports them as task_* events. They are tracked on the parent agent.
function handleTaskEvent(a, m, calls) {
  a.subs ||= [];
  let s = a.subs.find(x => x.id === m.task_id);
  if (m.subtype === 'task_started') {
    if (s) return;
    const call = calls.get(m.tool_use_id) || {};
    s = { id: m.task_id, tuid: m.tool_use_id, name: m.subagent_type || call.type || 'helper', status: 'running', activity: 'Starting…', tools: 0, startedAt: Date.now(), summary: '',
      task: String(m.description || call.description || 'Helper task').slice(0, 120) };
    a.subs.push(s);
    a.log.push({ id: ++LOGSEQ, t: Date.now(), kind: 'sub', text: s.task, sub: s.id });
  } else if (!s) return;
  else if (m.subtype === 'task_progress') { s.activity = String(m.description || s.activity).slice(0, 120); s.tools = m.usage?.tool_uses ?? s.tools; }
  else if (m.subtype === 'task_updated') {
    const st = m.patch?.status; if (st) s.status = st === 'completed' ? 'done' : st === 'running' ? 'running' : 'failed';
    if (m.patch?.end_time) s.endedAt = m.patch.end_time;
  } else if (m.subtype === 'task_notification') {
    s.status = m.status === 'completed' ? 'done' : m.status ? 'failed' : s.status;
    s.summary = String(m.summary || '').slice(0, 800); s.endedAt ||= Date.now();
  }
  broadcast();
}

async function runClaude(a) {
  const calls = new Map(); // tool_use id of an Agent call -> {type, description}
  async function* inputs() {
    for (;;) { const t = await a.next(); if (t === null) return;
      yield { type: 'user', message: { role: 'user', content: t }, parent_tool_use_id: null }; }
  }
  const q = query({
    prompt: inputs(),
    options: {
      cwd: a.dir, permissionMode: a.pm ? 'default' : 'acceptEdits', abortController: a.ctl,
      ...(a.resumeId ? { resume: a.resumeId } : {}), // a resumed worker picks its earlier conversation back up
      ...(a.pm ? { additionalDirectories: [WT_ROOT] } : {}), // the PM can read every worker's worktree (read-only)
      ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}),
      ...(a.h === 'deepseek' ? { env: deepseekEnv() } : {}),
      // The PM can only read: only these built-in tools exist for it, and anything else is denied outright.
      ...(a.pm ? { tools: PM_TOOLS, systemPrompt: pmPrompt() } : {}),
      canUseTool: a.pm
        ? async (tool, input) => PM_TOOLS.includes(tool) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The PM is read-only.' }
        : async (tool, input, opts) => {
          // Starting a helper is harmless; whatever the helper then does still comes through here and asks you as usual.
          if (tool === 'Agent' || tool === 'Task') return { behavior: 'allow', updatedInput: input };
          if (tool === 'Bash' && isReadOnlyCommand(input?.command)) return { behavior: 'allow', updatedInput: input }; // harmless, don't interrupt
          const via = a.subs?.find(s => s.id === opts?.agentID)?.task || '';
          return (await askUser(a, tool, toolLabel(tool, input), via))
            ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this action.' };
        },
    },
  });
  for await (const m of q) {
    if (m.session_id && !a.pm) a.sessionId = m.session_id; // remembered so a stopped worker can be resumed
    if (m.type === 'system' && /^task_/.test(m.subtype || '')) { handleTaskEvent(a, m, calls); continue; }
    if (m.type === 'assistant' && m.parent_tool_use_id) { // a helper's own step: shown on the helper, not as the parent's
      const s = a.subs?.find(x => x.tuid === m.parent_tool_use_id);
      if (s) for (const c of m.message?.content || []) if (c.type === 'tool_use') s.activity = toolLabel(c.name, c.input || {}).slice(0, 120);
      broadcast(); continue;
    }
    if (m.type === 'assistant') {
      for (const c of m.message?.content || []) {
        if (c.type === 'tool_use' && (c.name === 'Agent' || c.name === 'Task')) {
          calls.set(c.id, { type: String(c.input?.subagent_type || 'helper'), description: String(c.input?.description || '').slice(0, 120) });
          a.task = toolLabel(c.name, c.input || {}); // the helper itself gets its own card in the chat
        }
        else if (c.type === 'tool_use') { a.task = toolLabel(c.name, c.input || {}); addLog(a, a.task, 'tool'); }
        else if (c.type === 'text' && c.text.trim()) {
          a.task = c.text.replace(/\s+/g, ' ').trim().slice(0, 60);
          if (a.pm) ingestPmText(a, c.text.trim()); else addLog(a, c.text.trim(), 'text');
        }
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
      const harmless = ['read', 'search'].includes(tc.kind) || (tc.kind === 'execute' && isReadOnlyCommand(tc.rawInput?.command || tc.title));
      const ok = harmless || await askUser(a, tc.kind || 'tool', tc.title || 'Gemini action');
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

async function startAgent(branch, prompt, harness = 'claude', from) {
  if (agents.has(branch)) throw new Error(`Agent already exists on ${branch}`);
  if (from && !/^[0-9a-f]{7,40}$/i.test(from)) throw new Error('Invalid starting commit');
  if (!['claude', 'gemini', 'deepseek'].includes(harness)) throw new Error('Unknown agent type');
  if (harness === 'deepseek' && !process.env.DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY is not set for the server');
  if (harness === 'gemini' && !process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set for the server');
  const dir = path.join(WT_ROOT, branch.replace(/[\\/]/g, '-'));
  fs.mkdirSync(WT_ROOT, { recursive: true });
  const exists = (await git(['branch', '--list', branch])).length > 0;
  await git(exists ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, from || MAIN]);
  const a = { name: `${branch}-agent`, status: 'running', task: 'Starting…', dir, branch, prompt, h: harness, log: [], ctl: new AbortController() };
  mkInbox(a); addLog(a, prompt, 'user'); a.inbox.push(prompt); a.since = Date.now();
  agents.set(branch, a); broadcast();
  launch(a);
}
function launch(a) {
  (async () => {
    try { await (a.h === 'gemini' ? runGemini(a) : runClaude(a)); } // claude + deepseek share the Claude engine
    catch (e) { a.status = 'idle'; a.error = a.ctl.signal.aborted ? 'Stopped' : e.message; a.task = a.error; a.req = null; addLog(a, a.error, 'note');
      if (a.error !== 'Stopped') pmEvent(a, 'stopped with an error', a.error.slice(0, 200)); }
    broadcast();
  })();
}

// Bring a stopped worker back on the same branch and worktree. Claude/DeepSeek reopen their earlier conversation;
// Gemini (or a worker that never got going) starts a fresh session and is told to check what is already done.
function resumeAgent(branch, raw) {
  const a = agents.get(branch);
  if (!a) throw new Error('No agent on this branch');
  if (a.status !== 'idle') throw new Error(`${a.name} is not stopped`);
  if (!fs.existsSync(a.dir)) throw new Error('Its worktree is gone — start a new agent on a new branch');
  const extra = (raw || '').trim();
  a.resumeId = a.h !== 'gemini' ? a.sessionId || '' : '';
  a.ctl = new AbortController(); a.error = null; a.req = null; a.since = Date.now();
  mkInbox(a);
  const msg = a.resumeId
    ? `You were stopped and are being resumed. Continue your task from where you left off.${extra ? '\n' + extra : ''}`
    : `Your earlier session was stopped. Your original task was:\n${a.prompt}\n\nYour worktree still has everything you did so far: run "git status" and "git diff" to see what is already done, then finish the task.${extra ? '\n' + extra : ''}`;
  addLog(a, extra ? `Resumed — ${extra}` : 'Resumed', 'note'); a.lastPrompt = msg;
  a.status = 'running'; a.task = 'Resuming…'; a.inbox.push(msg);
  broadcast(); launch(a);
}

// Send a follow-up message to a running or finished agent.
function sendToAgent(branch, raw) {
  const a = agents.get(branch), text = (raw || '').trim();
  if (!a) throw new Error('No agent on this branch');
  if (!text) return;
  if (a.status === 'idle') throw new Error(`${a.name} has stopped — resume it first`);
  if (a.req) pending.get(a.req.id)?.(false); // replying instead of approving = deny, then redirect
  a.lastPrompt = text; addLog(a, text, 'user');
  if (a.status !== 'running') a.since = Date.now();
  a.status = 'running'; a.task = 'Thinking…'; a.push(text);
}

// ---------- reviewer: a read-only second opinion on a finished branch ----------
// A different agent (ideally a different model) reads the diff and leaves comments. It can only read:
// Claude/DeepSeek get Read/Glob/Grep, Gemini runs in plan mode and every permission request is refused.
const defaultReviewer = author => { const w = WORKERS(); return w.find(k => k !== author) || w[0]; };

// Number the new-file lines ("L12: ...") so the reviewer can point at exact lines.
function annotatePatch(patch) {
  let n = 0, inHunk = false;
  return patch.split('\n').map(l => {
    if (l.startsWith('diff --git')) { inHunk = false; return l; }
    const h = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (h) { inHunk = true; n = +h[1]; return l; }
    if (!inHunk || l.startsWith('-') || l.startsWith('\\')) return l;
    return `L${n++}: ${l}`;
  }).join('\n');
}
function reviewPrompt(a, ch) {
  return `Review this change made by a coding agent in a git worktree (your current folder). The branch is "${a.branch}".

The task the agent was given:
"""
${(a.prompt || '').slice(0, 1500)}
"""
Changed files: ${ch.files.map(f => f.file).join(', ') || '(none)'}

The diff against ${MAIN}. In it, "L12:" means line 12 of the NEW version of that file; use those numbers:
${annotatePatch(ch.patch).slice(0, 120000)}

You may read other files in this folder for context. You cannot change anything. Judge: does it do what the task asked? Is it correct? Any bugs, unsafe or surprising behavior, missed edge cases, or unrelated or leftover changes? Be concrete and brief; skip style nitpicks unless they matter.

Reply with 2-3 plain sentences for a non-technical boss, then ONE fenced block with language "review":
\`\`\`review
{"verdict":"approve","summary":"one or two sentences","comments":[{"file":"path/in/diff","line":12,"severity":"issue","text":"what is wrong and what to do"}]}
\`\`\`
verdict is "approve" or "changes". severity is "issue" (must fix before merging; use sparingly), "suggestion", or "nit". "line" may be omitted for a general comment. If it is good, approve with few or no comments.`;
}
async function claudeReadOnly(dir, prompt, deepseek, ctl) {
  let text = '';
  const q = query({ prompt, options: {
    cwd: dir, tools: PM_TOOLS, abortController: ctl, permissionMode: 'default',
    systemPrompt: 'You are a careful, concise code reviewer. You can only read files; you cannot modify anything.',
    ...(CLAUDE_BIN ? { pathToClaudeCodeExecutable: CLAUDE_BIN } : {}), ...(deepseek ? { env: deepseekEnv() } : {}),
    canUseTool: async (tool, input) => PM_TOOLS.includes(tool) ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Reviewers are read-only.' },
  } });
  for await (const m of q) {
    if (m.type === 'assistant') { for (const c of m.message?.content || []) { if (c.type === 'text') text += c.text + '\n'; } }
    else if (m.type === 'result') { if (m.is_error) throw new Error(m.result || 'Reviewer error'); break; }
  }
  return text;
}
async function geminiReadOnly(dir, prompt, ctl) {
  const p = spawn(`gemini --acp --skip-trust -m ${GEMINI_MODEL}`, { cwd: dir, shell: true, env: process.env, windowsHide: true });
  const kill = () => { try { execFile('taskkill', ['/PID', String(p.pid), '/T', '/F'], () => {}); } catch {} p.kill(); };
  ctl.signal.addEventListener('abort', kill);
  let stderr = '', text = '', nextId = 0; const waiting = new Map();
  p.stderr.on('data', d => { stderr = (stderr + d).slice(-400); });
  const out = m => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const call = (method, params) => new Promise((resolve, reject) => { const id = ++nextId; waiting.set(id, { resolve, reject }); out({ id, method, params }); });
  const exited = new Promise((_, reject) => p.on('exit', code => {
    for (const w of waiting.values()) w.reject(new Error(ctl.signal.aborted ? 'Stopped' : `Gemini exited (${code}) ${stderr.trim().slice(-160)}`));
    reject(new Error('exited')); }));
  exited.catch(() => {});
  readline.createInterface({ input: p.stdout }).on('line', line => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined && m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); return m.error ? w.reject(new Error(m.error.message || 'Gemini error')) : w.resolve(m.result); }
    if (m.method === 'session/request_permission') { // reviewers are read-only: always refuse
      const rej = (m.params.options || []).find(o => o.kind === 'reject_once');
      return out({ id: m.id, result: { outcome: rej ? { outcome: 'selected', optionId: rej.optionId } : { outcome: 'cancelled' } } });
    }
    if (m.method === 'session/update') { const u = m.params.update || {}; if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text; }
    else if (m.id !== undefined && m.method) out({ id: m.id, error: { code: -32601, message: 'Not supported' } });
  });
  try {
    await Promise.race([call('initialize', { protocolVersion: 1, clientCapabilities: {} }), exited]);
    await Promise.race([call('authenticate', { methodId: 'gemini-api-key' }), exited]);
    const ns = await Promise.race([call('session/new', { cwd: dir, mcpServers: [] }), exited]);
    await call('session/set_mode', { sessionId: ns.sessionId, modeId: 'plan' }).catch(() => {}); // plan = read-only
    text = '';
    await Promise.race([call('session/prompt', { sessionId: ns.sessionId, prompt: [{ type: 'text', text: prompt }] }), exited]);
  } finally { ctl.signal.removeEventListener('abort', kill); kill(); }
  return text;
}
function parseReview(text, files) {
  const m = text.match(/```review[ \t]*\r?\n([\s\S]*?)```/);
  if (!m) return null;
  let d; try { d = JSON.parse(m[1]); } catch { return null; }
  const known = new Set(files);
  const comments = (Array.isArray(d.comments) ? d.comments : []).slice(0, 20).map((c, i) => {
    const text = String(c?.text || '').trim().slice(0, 600); if (!text) return null;
    const file = known.has(String(c.file || '')) ? String(c.file) : '';
    return { id: i + 1, file, line: file && Number.isInteger(c.line) && c.line > 0 ? c.line : null,
      sev: ['issue', 'suggestion', 'nit'].includes(c.severity) ? c.severity : 'suggestion', text, status: 'open' };
  }).filter(Boolean);
  const intro = text.slice(0, m.index).replace(/\s+/g, ' ').trim();
  return { verdict: d.verdict === 'approve' ? 'approve' : 'changes', summary: String(d.summary || intro).slice(0, 600), comments };
}
async function startReview(branch, reviewer) {
  const a = agents.get(branch);
  if (!a) throw new Error('No agent on that branch');
  if (a.status === 'running' || a.status === 'waiting') throw new Error(`${a.name} is still working — ask for a review after it finishes`);
  if (a.review?.status === 'running') throw new Error('A review is already running for this branch');
  const kind = WORKERS().includes(reviewer) ? reviewer : defaultReviewer(a.h);
  const ch = await changesFor(branch);
  if (!ch.ahead) throw new Error('Nothing to review yet — this branch has no commits');
  const rv = a.review = { status: 'running', reviewer: kind, startedAt: Date.now(), tip: ch.tip, verdict: '', summary: '', comments: [], error: '' };
  const ctl = a.reviewCtl = new AbortController(), timeout = setTimeout(() => ctl.abort(), 4 * 60 * 1000);
  broadcast();
  (async () => {
    try {
      const prompt = reviewPrompt(a, ch);
      const text = kind === 'gemini' ? await geminiReadOnly(a.dir, prompt, ctl) : await claudeReadOnly(a.dir, prompt, kind === 'deepseek', ctl);
      const parsed = parseReview(text, ch.files.map(f => f.file));
      if (parsed) Object.assign(rv, parsed, { status: 'done' });
      else { rv.status = 'error'; rv.error = "The reviewer didn't return a readable review."; rv.summary = text.replace(/\s+/g, ' ').trim().slice(0, 300); }
    } catch (e) { rv.status = 'error'; rv.error = ctl.signal.aborted ? 'The review took too long and was stopped.' : String(e.message).slice(0, 200); }
    finally {
      clearTimeout(timeout); broadcast();
      if (rv.status === 'done') pmEvent(a, `was reviewed by ${rv.reviewer}`, `${rv.verdict === 'approve' ? 'approved' : 'changes suggested'}; ${rv.comments.filter(c => c.sev === 'issue').length} issue(s) of ${rv.comments.length} comment(s). ${rv.summary.slice(0, 160)}`);
      else pmEvent(a, `review by ${rv.reviewer} failed`, rv.error);
    }
  })();
}
// Send open comments to the author agent (as its next instruction) or dismiss them.
function reviewComments(branch, op, ids) {
  const a = agents.get(branch), rv = a?.review;
  if (!rv || rv.status !== 'done') throw new Error('There is no finished review for this branch');
  const sel = rv.comments.filter(c => c.status === 'open' && (ids === 'all' || [].concat(ids).includes(c.id)));
  if (!sel.length) throw new Error(`No open comments to ${op}`);
  if (op === 'send') {
    sendToAgent(branch, `A reviewer (${rv.reviewer}) checked your work and left comments. Please address each one that makes sense, then reply with a short summary of what you changed or why you didn't:\n` +
      sel.map(c => `- [${c.sev}] ${c.file ? c.file + (c.line ? ':' + c.line : '') + ' — ' : ''}${c.text}`).join('\n'));
    sel.forEach(c => { c.status = 'sent'; });
  } else sel.forEach(c => { c.status = op === 'fixed' ? 'fixed' : 'dismissed'; });
}

// ---------- PM (project manager) ----------
// The boss talks only to the PM. The PM is read-only: it plans and *proposes*; nothing it proposes runs
// until the boss approves it in the UI (plans start worker agents, actions merge/tell/stop).
const PM_TOOLS = ['Read', 'Glob', 'Grep'];
const WORKERS = () => ['claude', ...(process.env.GEMINI_API_KEY ? ['gemini'] : []), ...(process.env.DEEPSEEK_API_KEY ? ['deepseek'] : [])];
const pmPrompt = () => `You are the Project Manager (PM) of the git repository in your current directory. You work for "the boss" (the user), who is not necessarily technical. The boss talks ONLY to you. You cannot edit files or run commands — worker agents (${WORKERS().join(', ')}) do the coding, each in its own git worktree on its own branch. The main branch is "${MAIN}".

How you work:
1. When the boss gives a goal, look at the repo briefly (Read/Glob/Grep, only what you need). Ask at most one or two short questions, but DO ask before planning when the result depends on facts only the boss has: who the audience is (for a deck, pitch or document: the funder, customer or reader) and the real numbers or names to use. Never plan around [TBC] placeholders when a question would fix it. Otherwise propose a plan. For visual work (a deck, a page, a design), plan a one-task prototype first (for example a single slide or screen) so the boss can approve the look before the rest is built.
2. Prefer FEWER, BIGGER tasks: use one worker for simple work, and split only when parts are truly independent (at most 6 tasks). Tasks must touch DIFFERENT files so parallel workers never conflict. If tasks share code (for example helper functions or a theme), do not make the others wait for one worker: write the shared interface (names, signatures, colours, file paths) into EVERY task's prompt so all of them can start at once. Use "after" only for real dependencies. Any worker can do any task; spread work sensibly and prefer claude for tricky or architectural work. Write each task's "prompt" as complete, self-contained instructions for the worker: what to build, which files it may create or modify, and that it must not touch any other file. Claude and DeepSeek workers can also use their own helper agents (subagents) for exploring the code or running checks inside a task; mention that in the prompt only when the task is big enough to benefit.
3. Emit the plan as ONE fenced block with language "plan", preceded by 2-3 plain sentences for the boss:
\`\`\`plan
{"summary":"...","output":"what the finished result is and where the boss will find it, e.g. slides/deck.pptx in the main folder after the merge","tasks":[{"id":"t1","branch":"feat/short-name","agent":"claude","title":"...","prompt":"...","files":["a.js"],"after":[]}]}
\`\`\`
The boss approves it in the UI. Never say work has started until the status shows it.
4. Every boss message and system event comes with an auto-generated <status> block listing the worker agents. Use only it for progress; never invent status. Report plainly: who is working, who needs the boss, who finished and which files changed. A branch counts as merged only if it appears under "Already merged" in the status; never assume a merge happened because a branch left the list. For working agents the status shows how long they have been working, when they last did something and which files they have edited so far; use that to say whether one looks stuck. Only propose merge for branches whose status says "merge: allowed".
5. To propose actions, emit ONE fenced block with language "actions":
\`\`\`actions
{"actions":[{"do":"merge","branch":"feat/x","why":"..."},{"do":"review","branch":"feat/x","agent":"gemini","why":"..."},{"do":"tell","branch":"feat/y","text":"...","why":"..."},{"do":"stop","branch":"feat/z","why":"..."},{"do":"resume","branch":"feat/z","text":"optional extra instruction","why":"..."},{"do":"resolve","branch":"feat/x","why":"..."}]}
\`\`\`
"resume" brings a stopped worker back on the same branch with its earlier work and conversation (status says "stopped ... can be resumed"); to message a stopped worker, propose "resume" with the message in "text". "resolve" marks a branch's open review comments as fixed, use it only after the author has really addressed them (check the diff); when a branch changed a lot since its review, propose a fresh "review" instead. You can also Read files inside a worker's worktree (the folder ${WT_ROOT}, one subfolder per branch with "/" replaced by "-") and in the main folder: use this to check a finished result yourself, and to confirm a merge by reading the file in the main folder.
Only propose merging a branch whose status is finished. The boss approves in the UI. Merge dependencies first.
A "review" action asks a different worker (pick a different one than the author, in "agent") to read a finished branch and leave comments; the status block shows each branch's review ("review: none / running / approved / N issue(s) open"). For anything non-trivial, propose a review before proposing the merge, and do not propose merging a branch that has open review issues until they are sent back to the author or dismissed.
When the status shows "WOULD CONFLICT" or "File overlaps", warn the boss in plain words before any merge: say which branches and files, recommend a merge order (merge the cleaner one first), and propose a "tell" action asking the other agent to update from ${MAIN}: it should run "git merge ${MAIN}" in its worktree, resolve the conflicts keeping both sides' intent, commit, and report. Never propose merging a branch that would conflict.
6. Keep replies short and plain, no jargon. You are the boss's only point of contact: summarise, recommend, and ask for decisions.`;

let pm = null;
const starting = new Set();

// ---- PM memory: the conversation and plans are saved per project and restored after a restart ----
const PM_FILE = path.join(process.env.AGENT_HUB_DATA || path.join(HERE, '.agent-hub'), `pm-${crypto.createHash('sha1').update(REPO.toLowerCase()).digest('hex').slice(0, 8)}.json`);
let pmSavedJson = '';
function savePm() {
  if (!pm?.log.length) return;
  try {
    const json = JSON.stringify({ v: 1, savedAt: Date.now(), seq: LOGSEQ, log: pm.log.slice(-400) });
    if (json === pmSavedJson) return; // unchanged since the last save
    fs.mkdirSync(path.dirname(PM_FILE), { recursive: true }); fs.writeFileSync(PM_FILE, json); pmSavedJson = json;
  } catch {}
}
function loadPm() {
  try {
    const d = JSON.parse(fs.readFileSync(PM_FILE, 'utf8'));
    if (!Array.isArray(d.log) || !d.log.length) return;
    LOGSEQ = Math.max(LOGSEQ, d.seq || 0, ...d.log.map(e => e.id || 0));
    // An approval doesn't survive a restart: tasks that hadn't started must be approved again.
    // A task that was waiting on others keeps its approval: it still only starts once what it waits for is merged.
    // Tasks that were ready to start must be approved again.
    for (const e of d.log) for (const b of e.blocks || []) if (b.type === 'plan') for (const t of b.tasks) if (!t.started && !t.after?.length) t.approved = false;
    pm = { name: 'PM', h: 'pm', pm: true, status: 'done', task: 'Ready', dir: REPO, branch: '@pm', prompt: '', log: d.log, ctl: new AbortController(), started: false };
    mkInbox(pm); addLog(pm, 'Restored your earlier conversation. Agents that were running before the restart have stopped.', 'note');
  } catch {}
}
// ---- Agent memory: workers are saved per project so that after a restart they come back as stopped workers
// (their branch and worktree are still there), ready to be reviewed, merged, resumed or removed ----
const AG_FILE = PM_FILE.replace(/pm-([0-9a-f]+)\.json$/, 'agents-$1.json');
let agSavedJson = '', agentsRestored = false;
function saveAgents() {
  if (!agentsRestored) return;
  try {
    const list = [...agents.values()].filter(a => !a.pm).map(a => ({ branch: a.branch, dir: a.dir, h: a.h, prompt: a.prompt, sessionId: a.sessionId || '', review: a.review || null, log: a.log.slice(-300) }));
    const json = JSON.stringify({ v: 1, list });
    if (json === agSavedJson) return;
    fs.mkdirSync(path.dirname(AG_FILE), { recursive: true }); fs.writeFileSync(AG_FILE, json); agSavedJson = json;
  } catch {}
}
async function restoreAgents() {
  try {
    let saved = [];
    try { saved = JSON.parse(fs.readFileSync(AG_FILE, 'utf8')).list || []; } catch {}
    const wtRaw = await git(['worktree', 'list', '--porcelain']).catch(() => '');
    const wts = wtRaw.split('\n\n').map(b => { const o = {}; b.split('\n').forEach(l => { const [k, ...v] = l.split(' '); o[k] = v.join(' '); });
      return { dir: o.worktree, br: (o.branch || '').replace('refs/heads/', '') }; }).filter(w => w.br && w.br !== MAIN);
    for (const w of wts) {
      if (!path.resolve(w.dir).toLowerCase().startsWith(path.resolve(WT_ROOT).toLowerCase())) continue; // only worktrees this tool made
      if (agents.has(w.br)) continue;
      const s = saved.find(x => x.branch === w.br);
      const a = { name: `${w.br}-agent`, status: 'idle', task: 'Stopped', error: 'Stopped', dir: w.dir, branch: w.br, h: s?.h || 'claude',
        prompt: s?.prompt || 'Work restored after a restart (the original task was not saved)',
        sessionId: s?.sessionId || '', review: s?.review || null, log: Array.isArray(s?.log) ? s.log : [], ctl: new AbortController() };
      if (a.review?.status === 'running') { a.review.status = 'error'; a.review.error = 'The app was restarted during this review. Ask again.'; }
      LOGSEQ = Math.max(LOGSEQ, ...a.log.map(e => e.id || 0));
      addLog(a, 'The app was restarted, so this worker stopped. Its branch and files are kept: review, merge or resume it.', 'note');
      agents.set(w.br, a);
    }
  } catch (e) { console.error('restore agents', e.message); }
  agentsRestored = true; broadcast();
}
// A short summary of the earlier conversation, given to a fresh PM engine with the boss's next message.
function buildBriefing(log) {
  const part = [];
  for (const e of log.slice(-30)) {
    if (e.kind === 'user') part.push(`Boss: ${e.text.slice(0, 400)}`);
    else if (e.kind === 'text') {
      if (e.text) part.push(`You (PM): ${e.text.slice(0, 400)}`);
      for (const b of e.blocks || []) {
        if (b.type === 'plan') part.push(`(You proposed a plan: ${b.summary || ''} Tasks: ${b.tasks.map(t => `${t.branch} [${t.agent}] ${t.title}`).join('; ')}${b.dismissed ? ' — dismissed' : ''})`);
        else if (b.type === 'actions') part.push(`(You proposed: ${b.items.map(i => `${i.do} ${i.branch} → ${i.status}`).join('; ')})`);
      }
    }
  }
  const text = part.join('\n').slice(-4000);
  return text ? `[Memory — you are resuming after a restart. Worker agents from before are no longer running, though their branches may still exist. Recent conversation:\n${text}\n— end of memory —]` : '';
}

function ensurePm() {
  if (pm && pm.started && pm.status !== 'idle') return pm;
  const old = pm;
  pm = { name: 'PM', h: 'pm', pm: true, status: 'done', task: 'Ready', dir: REPO, branch: '@pm', prompt: '', log: old?.log || [], ctl: new AbortController(), started: true,
    briefing: old?.log?.length ? buildBriefing(old.log) : '' };
  mkInbox(pm);
  if (old?.started) addLog(pm, 'PM restarted — it has a summary of the earlier conversation.', 'note');
  const me = pm;
  (async () => {
    try { await runClaude(me); }
    catch (e) { me.status = 'idle'; me.error = me.ctl.signal.aborted ? 'Stopped' : e.message; me.task = me.error; addLog(me, me.error, 'note'); }
    broadcast();
  })();
  return pm;
}

async function statusText() {
  const out = [], fileSets = new Map();
  for (const [b, a] of agents) {
    let ahead = 0, files = [], conflicts = [];
    try {
      const info = await branchInfo(b); ahead = info.ahead; conflicts = info.conflicts || [];
      const all = lines(await git(['diff', '--name-only', await git(['merge-base', MAIN, b]), b]));
      fileSets.set(b, new Set(all)); files = all.slice(0, 8);
    } catch {}
    const st = { running: 'working', waiting: `waiting for the boss to approve: ${a.req?.text || ''}`, done: 'finished', idle: `stopped${a.error ? ' (' + a.error + ')' : ''} — can be resumed` }[a.status];
    const rv = a.review, issues = rv?.status === 'done' ? rv.comments.filter(c => c.status === 'open' && c.sev === 'issue').length : 0;
    const review = !rv ? 'none' : rv.status === 'running' ? `running (${rv.reviewer})` : rv.status === 'error' ? 'failed' : rv.verdict === 'approve' && !issues ? `approved by ${rv.reviewer}` : `${issues} issue(s) open, reviewed by ${rv.reviewer}`;
    let live = '';
    if (a.status === 'running') {
      const t = touchedFiles(a), last = [...a.log].reverse().find(l => l.kind === 'tool' || l.kind === 'text');
      live = `working for ${fmtAge(Date.now() - (a.since || Date.now()))}, last activity ${last ? fmtAge(Date.now() - last.t) + ' ago' : 'none yet'}; edited so far (uncommitted): ${t.slice(0, 8).join(', ') || 'nothing yet'}; `;
    }
    let merge = '';
    if (a.status === 'done') { try { const g = (await changesFor(b)).gate; merge = g.ok ? 'merge: allowed; ' : `merge: BLOCKED (${g.reason}); `; } catch {} }
    out.push(`- ${b} [${a.h}] ${st}; ${live}${ahead} commit(s); files: ${files.join(', ') || 'none yet'}; review: ${review}; ${merge}${a.subs?.length ? `helpers: ${a.subs.filter(s => s.status === 'running').length} working, ${a.subs.filter(s => s.status === 'done').length} done; ` : ''}${conflicts.length ? `WOULD CONFLICT with ${MAIN} in ${conflicts.join(', ')}; ` : ''}doing: ${(a.task || '').slice(0, 100)}`);
  }
  const names = [...fileSets.keys()], overlaps = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const shared = [...fileSets.get(names[i])].filter(f => fileSets.get(names[j]).has(f));
    if (shared.length) overlaps.push(`- ${names[i]} and ${names[j]} both change ${shared.join(', ')} (once one is merged, the other will conflict)`);
  }
  const merged = await mergedList();
  const mergedTxt = merged.length ? `\nAlready merged into ${MAIN} (confirmed from git, newest first):\n` + merged.map(m => `- ${m.branch} (${m.hash}, ${m.at.slice(0, 16).replace('T', ' ')})`).join('\n') : '';
  return (out.length ? out.join('\n') + (overlaps.length ? '\nFile overlaps between branches:\n' + overlaps.join('\n') : '') : '(no worker agents yet)') + mergedTxt;
}

async function sendToPm(raw) {
  const text = (raw || '').trim(); if (!text) return;
  const p = ensurePm();
  addLog(p, text, 'user'); p.status = 'running'; p.task = 'Thinking…';
  const pre = p.briefing ? p.briefing + '\n\n' : ''; p.briefing = '';
  p.push(`${pre}${text}\n\n<status>\n${await statusText()}\n</status>`); broadcast();
}

// Worker events are batched and handed to the PM so it can brief the boss.
let evBuf = [], evTimer = null;
function pmEvent(a, what, extra = '') {
  if (!pm || !pm.started || pm.status === 'idle' || a.pm) return;
  evBuf.push(`- ${a.branch} [${a.h}] ${what}${extra ? ': ' + extra : ''}`);
  clearTimeout(evTimer); evTimer = setTimeout(flushEvents, 3000);
}
async function flushEvents() {
  const evs = evBuf.splice(0); if (!evs.length || !pm || !pm.started || pm.status === 'idle') return;
  addLog(pm, evs.map(e => e.slice(2)).join('\n'), 'note');
  pm.status = 'running'; pm.task = 'Thinking…';
  const pre = pm.briefing ? pm.briefing + '\n\n' : ''; pm.briefing = '';
  pm.push(`${pre}[system events — not from the boss]\n${evs.join('\n')}\n\nBriefly tell the boss what happened and what you recommend next.\n\n<status>\n${await statusText()}\n</status>`);
  broadcast();
}

const BRANCH_RE = /^[A-Za-z0-9._/-]{1,60}$/;
function normalizePlan(d) {
  if (!d || !Array.isArray(d.tasks)) return null;
  const tasks = [], seen = new Set(), ids = new Set();
  for (const t of d.tasks.slice(0, 8)) {
    const id = String(t.id || `t${tasks.length + 1}`).slice(0, 20), branch = String(t.branch || '').trim();
    const prompt = String(t.prompt || '').trim().slice(0, 6000);
    if (!BRANCH_RE.test(branch) || branch === MAIN || branch.startsWith('-') || branch.includes('..') || !prompt || seen.has(branch) || ids.has(id)) continue;
    seen.add(branch); ids.add(id);
    tasks.push({ id, branch, agent: WORKERS().includes(t.agent) ? t.agent : 'claude', title: String(t.title || branch).slice(0, 100), prompt,
      files: (Array.isArray(t.files) ? t.files : []).map(String).slice(0, 12), after: (Array.isArray(t.after) ? t.after : []).map(String).slice(0, 6), approved: false, error: '' });
  }
  for (const t of tasks) t.after = t.after.filter(x => ids.has(x) && x !== t.id);
  // Heads-up for the boss: parallel tasks that list the same file will conflict at merge time.
  const warnings = [];
  const reach = (t, seen = new Set()) => { for (const id of t.after) if (!seen.has(id)) { seen.add(id); reach(tasks.find(x => x.id === id) || { after: [] }, seen); } return seen; };
  for (let i = 0; i < tasks.length; i++) for (let j = i + 1; j < tasks.length; j++) {
    const shared = tasks[i].files.filter(f => tasks[j].files.includes(f));
    if (shared.length && !reach(tasks[i]).has(tasks[j].id) && !reach(tasks[j]).has(tasks[i].id))
      warnings.push(`"${tasks[i].title}" and "${tasks[j].title}" both change ${shared.join(', ')} and run in parallel — expect a merge conflict.`);
  }
  if (tasks.length >= 4 && tasks.every(t => t.prompt.length < 220)) warnings.push('Many very small tasks — one bigger task may be faster and avoid coordination overhead.');
  return tasks.length ? { type: 'plan', summary: String(d.summary || '').slice(0, 300), output: String(d.output || '').slice(0, 300), warnings, tasks, dismissed: false } : null;
}
function normalizeActions(d) {
  const items = [];
  for (const x of (Array.isArray(d?.actions) ? d.actions : []).slice(0, 10)) {
    const act = ['merge', 'tell', 'stop', 'review', 'resume', 'resolve'].includes(x.do) ? x.do : null, branch = String(x.branch || '');
    if (!act || !BRANCH_RE.test(branch) || (act === 'tell' && !String(x.text || '').trim())) continue;
    const item = { do: act, branch, agent: WORKERS().includes(x.agent) ? x.agent : '', text: String(x.text || '').slice(0, 2000), why: String(x.why || '').slice(0, 200), status: 'proposed', note: '' };
    // Reject what cannot work right now, up front, so the boss never approves something that is certain to fail.
    const target = agents.get(branch);
    if ((act === 'tell' || act === 'stop' || act === 'resume' || act === 'resolve') && !target) { item.status = 'error'; item.note = 'No agent is on that branch.'; }
    else if (act === 'tell' && target.status === 'idle') { item.status = 'error'; item.note = `${target.name} has stopped — propose "resume" first, then "tell".`; }
    else if (act === 'resume' && target.status !== 'idle') { item.status = 'error'; item.note = `${target.name} is not stopped.`; }
    else if (act === 'resolve' && !(target.review?.status === 'done' && target.review.comments.some(c => c.status === 'open'))) { item.status = 'error'; item.note = 'There are no open review comments on that branch.'; }
    else if (act === 'stop' && target.status === 'idle') { item.status = 'error'; item.note = `${target.name} is already stopped.`; }
    items.push(item);
  }
  return items.length ? { type: 'actions', items } : null;
}
function ingestPmText(a, text) {
  const blocks = [];
  const clean = text.replace(/```(plan|actions)[ \t]*\r?\n([\s\S]*?)```/g, (m, kind, body) => {
    try { const b = (kind === 'plan' ? normalizePlan : normalizeActions)(JSON.parse(body)); if (b) { blocks.push(b); return ''; } } catch {}
    return `(the PM sent a malformed ${kind} — ask it to resend)`;
  }).trim();
  a.log.push({ id: ++LOGSEQ, t: Date.now(), kind: 'text', text: clean, ...(blocks.length ? { blocks } : {}) });
}

// Where is each planned task right now?
async function planTaskState(t, branches) {
  const a = agents.get(t.branch);
  if (a) return { done: 'done', idle: 'stopped', waiting: 'waiting', running: 'running' }[a.status];
  if (branches.has(t.branch)) { try { await git(['merge-base', '--is-ancestor', t.branch, MAIN]); return 'merged'; } catch { return 'stopped'; } }
  return t.started ? 'removed' : 'todo'; // a task that already ran and was deleted must never be restarted automatically
}
const planBlocks = () => (pm?.log || []).flatMap(e => (e.blocks || []).filter(b => b.type === 'plan' && !b.dismissed));
async function branchSet() { return new Set(lines(await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']))); }

// Start approved tasks whose dependencies are merged. Called on every state refresh.
async function tickPlans() {
  const blocks = planBlocks(); if (!blocks.length) return;
  const branches = await branchSet();
  for (const b of blocks) {
    const state = {}; for (const t of b.tasks) state[t.id] = await planTaskState(t, branches);
    for (const t of b.tasks) {
      // Tell the PM (once) when a task that was waiting on others can now be started.
      if (!t.approved && !t.unblocked && t.after.length && state[t.id] === 'todo' && t.after.every(id => state[id] === 'merged')) {
        t.unblocked = true; pmEvent({ branch: t.branch, h: t.agent }, 'is unblocked', 'everything it waited for is merged; it is ready for the boss to start');
      }
      if (!t.approved || t.error || state[t.id] !== 'todo' || starting.has(t.branch)) continue;
      if (!t.after.every(id => state[id] === 'merged')) continue;
      starting.add(t.branch); t.started = true;
      startAgent(t.branch, t.prompt, t.agent).catch(e => { t.error = e.message; t.approved = false; t.started = false; notify(`Couldn't start ${t.branch}: ${e.message}`, true); })
        .finally(() => { starting.delete(t.branch); broadcast(); });
    }
  }
}

// What the UI shows: the PM's conversation with live task states filled into every plan.
async function pmView() {
  if (!pm) return null;
  const branches = await branchSet(), v = publicAgent(pm);
  v.log = await Promise.all(v.log.map(async e => {
    if (!e.blocks) return e;
    const blocks = await Promise.all(e.blocks.map(async b => {
      if (b.type !== 'plan') return b;
      const state = {}; for (const t of b.tasks) state[t.id] = await planTaskState(t, branches);
      return { ...b, tasks: b.tasks.map(t => ({ ...t, state: state[t.id], blocked: t.after.some(id => state[id] !== 'merged') })) };
    }));
    return { ...e, blocks };
  }));
  return v;
}

// ---------- actions ----------
async function action(msg) {
  const { type, branch } = msg;
  switch (type) {
    case 'start': return startAgent(msg.branch.trim(), msg.prompt.trim(), msg.harness || 'claude', msg.from);
    case 'resolve': { const f = pending.get(msg.id); if (f) f(!!msg.allow); return; }
    case 'send': return branch === '@pm' ? sendToPm(msg.text) : sendToAgent(branch, msg.text);
    case 'stop': (branch === '@pm' ? pm : agents.get(branch))?.ctl.abort(); return;
    case 'resume': return resumeAgent(branch, msg.text);
    case 'review_fixed': return reviewComments(branch, 'fixed', msg.ids ?? 'all');
    case 'review': return startReview(branch, msg.reviewer);
    case 'review_send': return reviewComments(branch, 'send', msg.ids ?? 'all');
    case 'review_dismiss': return reviewComments(branch, 'dismiss', msg.ids ?? 'all');
    // The boss approves what the PM proposed. Nothing the PM writes runs without one of these.
    case 'pm_plan': {
      const b = pm?.log.find(e => e.id === msg.entry)?.blocks?.[msg.block];
      if (!b || b.type !== 'plan') throw new Error('That plan is no longer available');
      if (msg.dismiss) { b.dismissed = true; return; }
      for (const t of b.tasks) if (msg.task === 'all' || t.id === msg.task) { t.approved = true; t.error = ''; }
      return tickPlans();
    }
    case 'pm_act': {
      const b = pm?.log.find(e => e.id === msg.entry)?.blocks?.[msg.block];
      if (!b || b.type !== 'actions') throw new Error('Those actions are no longer available');
      const todo = b.items.filter((it, i) => it.status === 'proposed' && (msg.idx === 'all' || msg.idx === i));
      for (const it of todo) {
        if (msg.skip) { it.status = 'skipped'; continue; }
        try {
          if (it.do === 'merge') await action({ type: 'merge', branch: it.branch });
          else if (it.do === 'tell') sendToAgent(it.branch, it.text);
          else if (it.do === 'review') await startReview(it.branch, it.agent);
          else if (it.do === 'resume') resumeAgent(it.branch, it.text);
          else if (it.do === 'resolve') reviewComments(it.branch, 'fixed', 'all');
          else if (it.do === 'stop') { if (!agents.has(it.branch)) throw new Error('No agent on that branch'); agents.get(it.branch).ctl.abort(); }
          it.status = 'done';
        } catch (e) { it.status = 'error'; it.note = e.message; }
      }
      return;
    }
    // Every git action re-checks its conditions here (the menu may be stale) and reports the command it ran.
    case 'commit': {
      const i = await branchInfo(branch);
      if (!i.hasWt) throw new Error('No worktree for this branch');
      if (i.working) throw new Error(`Can't commit: ${i.agent.name} is still writing`);
      if (!i.uncommitted) throw new Error('No changes to commit');
      const m = (msg.message || '').trim() || 'manual commit';
      await git(['add', '-A'], i.dir);
      await git(['-c', 'user.name=You', '-c', 'user.email=you@local', 'commit', '-m', m], i.dir);
      return notify(`✓ git commit -m "${m}"`);
    }
    case 'merge': {
      const gate = (await changesFor(branch)).gate;
      if (!gate.ok) throw new Error(`Can't merge: ${gate.reason}`);
      try { await git(['merge', '--no-ff', '-m', `merge: ${branch} into ${MAIN}`, branch]); }
      catch (e) { await git(['merge', '--abort']).catch(() => {}); throw new Error('Merge conflict — merge aborted, main is unchanged'); }
      cleanup(branch, false); return notify(`✓ git merge --no-ff ${branch}`);
    }
    case 'rebase': {
      const i = await branchInfo(branch);
      if (i.isMain) throw new Error('This is the main branch');
      if (!i.hasWt) throw new Error('No worktree for this branch');
      if (i.working) throw new Error(`Can't rebase: ${i.agent.name} is still working`);
      if (i.uncommitted) throw new Error("Can't rebase: commit your changes first");
      if (!i.behind) throw new Error(`Already on latest ${MAIN}`);
      try { await git(['rebase', MAIN], i.dir); } catch { await git(['rebase', '--abort'], i.dir).catch(() => {}); throw new Error('Rebase conflict — aborted, branch is unchanged'); }
      return notify(`✓ git rebase ${MAIN}`);
    }
    case 'push': {
      if (!lines(await git(['remote'])).includes('origin')) throw new Error('No remote called "origin" yet — add one with: git remote add origin <url>');
      const args = msg.force ? ['push', '--force-with-lease', 'origin', branch] : ['push', '-u', 'origin', branch];
      await git(args); return notify(`✓ git ${args.join(' ')}`);
    }
    case 'delete': {
      if (branch === MAIN) throw new Error('This is the main branch');
      const a = agents.get(branch);
      if (a && (a.status === 'running' || a.status === 'waiting')) throw new Error(`${a.name} is still working — stop it first`);
      await cleanup(branch, true); return notify(`✓ git worktree remove + git branch -D ${branch}`);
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
  } else if (req.url === '/vendor/three.min.js') { // 3D library, served from this install (works offline)
    try { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'public, max-age=86400' }); res.end(fs.readFileSync(path.join(HERE, 'node_modules', 'three', 'build', 'three.min.js'))); }
    catch { res.writeHead(404); res.end(); }
  } else { res.writeHead(404); res.end(); }
});
server.on('upgrade', (req, sock, head) => wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req)));
wss.on('connection', async ws => {
  ws.send(JSON.stringify({ type: 'state', state: await readState() }));
  ws.on('message', async raw => {
    try {
      const m = JSON.parse(raw);
      if (m.type === 'menu') ws.send(JSON.stringify({ type: 'menu', rid: m.rid, data: await menuFor(m.branch) }));
      else if (m.type === 'changes') ws.send(JSON.stringify({ type: 'changes', branch: m.branch, data: await changesFor(m.branch).catch(e => ({ branch: m.branch, error: e.message })) }));
      else await action(m);
    } catch (e) { notify(e.message, true); }
    broadcast();
  });
});

if (!fs.existsSync(REPO)) { console.error(`Folder not found: ${REPO}\nUsage: node server.mjs <path-to-git-repo> [port]`); process.exit(1); }
try { MAIN = await git(['symbolic-ref', '--short', 'HEAD']); }
catch { console.error(`Not a git repo with at least one commit: ${REPO}\nRun: git init -b main && git add -A && git commit -m init`); process.exit(1); }
loadPm();
await restoreAgents();
process.on('exit', () => { savePm(); saveAgents(); });
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Hub → http://localhost:${PORT}  (repo: ${REPO}, main: ${MAIN})`));

// When started by the hub, exit if the hub goes away (so no orphan server keeps a port or agents alive).
if (process.env.AGENT_HUB_PARENT) {
  const parent = Number(process.env.AGENT_HUB_PARENT);
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 3000);
}
