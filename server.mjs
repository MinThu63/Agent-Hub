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
import { exec as execCb } from 'node:child_process';
import { isReadOnlyCommand, isSafeCommand, cmdAllowed, normCmd, canRemember, safeJoin, MIME, overBudget } from './lib.mjs';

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
const testRes = new Map(); // branch -> { status: running|pass|fail, out, tip, at, code } result of the project's test command
const previews = new Map(); // branch -> { server, port } static preview of a worktree

// ---------- project settings, usage, errors ----------
const SET_FILE = () => PM_FILE.replace(/pm-([0-9a-f]+)\.json$/, 'settings-$1.json');
const settings = { autoResume: true, autoMerge: false, autoFix: true, autopilot: true, testCmd: '', budget: 0, allow: [] };
function loadSettings() { try { const d = JSON.parse(fs.readFileSync(SET_FILE(), 'utf8')); settings.autoResume = d.autoResume !== false; settings.autoMerge = !!d.autoMerge; settings.autoFix = d.autoFix !== false; settings.autopilot = d.autopilot !== false;
  settings.testCmd = typeof d.testCmd === 'string' ? d.testCmd.slice(0, 300) : ''; settings.budget = Math.max(0, Number(d.budget) || 0); settings.allow = Array.isArray(d.allow) ? d.allow.filter(x => typeof x === 'string').slice(0, 100) : []; if (Array.isArray(d.tokHist)) tokHist = d.tokHist.filter(x => x && x.t && x.v >= 0); } catch {} }
function saveSettings() { try { fs.mkdirSync(path.dirname(SET_FILE()), { recursive: true }); fs.writeFileSync(SET_FILE(), JSON.stringify({ ...settings, tokHist: tokHist.slice(-300) })); } catch {} }
let tokHist = []; // [{t, v}] total tokens after each finished turn, for the Usage chart
function tokByHarness() { const o = { claude: 0, deepseek: 0, gemini: 0 }; for (const a of [...agents.values(), ...(pm ? [pm] : [])]) o[harnessOf(a)] = (o[harnessOf(a)] || 0) + tokOf(a); for (const [h, g] of Object.entries(gone)) o[h] = (o[h] || 0) + g.tok; return o; }
function noteTok() { const o = tokByHarness(), v = o.claude + o.deepseek + o.gemini, last = tokHist[tokHist.length - 1]; if (last && last.v === v) return; tokHist.push({ t: Date.now(), v, ...o }); if (tokHist.length > 400) tokHist.splice(0, 100); saveSettings(); }
let gone = {}; // usage of workers already removed, per harness, so cleaning up doesn't shrink the totals
const harnessOf = a => (a.pm || a.h === 'pm') ? 'claude' : a.h; // the PM runs on the Claude engine
function addGone(a) { const g = gone[harnessOf(a)] ||= { tok: 0, busy: 0, turns: 0, calls: 0, agents: 0 }; g.tok += tokOf(a); g.busy += a.busy || 0; g.turns += a.turns || 0; g.calls += a.calls || 0; g.agents++; }
const goneTokens = () => Object.values(gone).reduce((n, g) => n + g.tok, 0);
const tokOf = a => (a.tok?.i || 0) + (a.tok?.o || 0);
const totalTokens = () => [...agents.values()].reduce((n, a) => n + tokOf(a), 0) + tokOf(pm || {}) + goneTokens();
// Sort an error message into a kind, so the UI can say what happened and whether a retry makes sense.
function classifyError(msg) {
  const t = String(msg || '');
  if (/rate.?limit|429|overloaded|529|too many requests|quota/i.test(t)) return 'rate';
  if (/401|unauthori[sz]ed|invalid api key|authentication|not logged in|\/login/i.test(t)) return 'auth';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|fetch failed|50[0234]\b/i.test(t)) return 'network';
  return 'other';
}
// Branches already merged through this app that still have a branch or worktree lying around.
async function staleBranches(merged, branches) {
  const out = [];
  for (const m of merged) {
    if (m.branch === MAIN || !branches.includes(m.branch) || out.includes(m.branch)) continue;
    const a = agents.get(m.branch);
    if (a && (a.status === 'running' || a.status === 'waiting')) continue;
    try { await git(['merge-base', '--is-ancestor', m.branch, MAIN]); out.push(m.branch); } catch {}
  }
  return out;
}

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
    const ahead = b === MAIN ? 0 : Number(await git(['rev-list', '--count', `${MAIN}..${b}`]).catch(() => '0')) || 0;
    worktrees.push({ br: b, path: wt?.path, dirty, ahead, agent: a ? publicAgent(a) : null });
  }
  // PM proposals about a branch that is gone or already merged can no longer be acted on: close them so they don't keep asking for approval
  const liveBr = new Set(worktrees.map(w => w.br));
  for (const e of pm?.log || []) for (const b of e.blocks || []) if (b.type === 'actions') for (const it of b.items)
    if (it.status === 'proposed' && it.branch && !liveBr.has(it.branch)) { it.status = 'skipped'; it.note = 'That branch is already merged or removed.'; }
  const mAll = await mergedList(60), stale = await staleBranches(mAll, branches);
  for (const w of worktrees) w.merged = stale.includes(w.br);
  const use = a => ({ name: a.pm ? 'PM' : a.branch, h: a.h, tok: tokOf(a), cached: a.tok?.c || 0, turns: a.turns || 0, busy: a.busy || 0, calls: a.calls || 0, status: a.status, since: (a.status === 'running' || a.status === 'waiting') ? a.since || 0 : 0 });
  const usage = { total: totalTokens(), hist: tokHist.slice(-200), gone, items: [...[...agents.values()].filter(a => !a.pm).map(use), ...(pm ? [use(pm)] : [])] };
  return { repo: path.basename(REPO), main: MAIN, lanes: order, commits, worktrees, pm: await pmView(), workers: WORKERS(), merged: mAll.slice(0, 15), stale, usage, settings };
}
const publicAgent = a => ({ name: a.name, h: a.h, status: a.status, task: a.task, req: a.req || null, error: a.error || null,
  prompt: a.prompt, log: a.log.slice(-300), review: a.review || null, subs: (a.subs || []).slice(-12),
  since: a.since || 0, touched: touchedFiles(a).length, errKind: a.errKind || '', retryAt: a.retryAt || 0, queued: mergeQueue.get(a.branch)?.note || '' });
// Files an agent has written or edited this session, taken from its activity log (shows progress before anything is committed).
const touchedFiles = a => [...new Set(a.log.filter(l => l.kind === 'tool' && /^(Edit|Write) /.test(l.text)).map(l => l.text.replace(/^(Edit|Write) /, '')))];
const fmtAge = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`; };

// (isReadOnlyCommand lives in lib.mjs so it can be tested.)
// Commands the boss chose to "always allow" in this project (exact command lines).
const allowed = cmd => cmdAllowed(cmd, settings.allow);
// kinds: user | text | tool | ask | note
let LOGSEQ = 0;
const addLog = (a, text, kind = 'note') => {
  const last = a.log[a.log.length - 1];
  if (kind !== 'user' && kind !== 'ask' && last?.text === text && last.kind === kind) return last;
  if (kind === 'tool') a.calls = (a.calls || 0) + 1;
  const e = { id: ++LOGSEQ, t: Date.now(), kind, text: String(text).slice(0, 4000) }; a.log.push(e); return e;
};
// Inbox lets a running agent receive follow-up messages from the user.
const mkInbox = a => {
  a.inbox = []; a.wake = null; a.closed = false;
  a.next = () => new Promise(res => { if (a.inbox.length) return res(a.inbox.shift()); if (a.closed) return res(null); a.wake = res; });
  a.push = t => { if (a.wake) { const w = a.wake; a.wake = null; w(t); } else a.inbox.push(t); };
  a.close = () => { a.closed = true; if (a.wake) { const w = a.wake; a.wake = null; w(null); } };
};
// Add the time since this agent began its current turn to its total working time.
function addBusy(a) { if (a.since) { a.busy = (a.busy || 0) + Math.max(0, Date.now() - a.since); a.since = 0; } }
async function finishTurn(a) {
  // SAFETY: the PM works in the main folder and is read-only — it must never auto-commit anything.
  if (a.pm) { a.turns = (a.turns || 0) + 1; addBusy(a); if (a.inbox.length) a.since = Date.now(); a.status = a.inbox.length ? 'running' : 'done'; a.task = a.inbox.length ? 'Thinking…' : 'Ready'; broadcast(); return; }
  for (const s of a.subs || []) if (s.status === 'running') { s.status = 'done'; s.endedAt ||= Date.now(); } // helpers can't outlive the turn
  try { // commit leftover work so it shows on the graph
    if ((await git(['status', '--porcelain'], a.dir)).length) {
      await git(['add', '-A'], a.dir);
      const who = { gemini: 'Gemini', deepseek: 'DeepSeek' }[a.h] || 'Claude';
      await git(['-c', `user.name=${who} Agent`, '-c', 'user.email=agent@local', 'commit', '-m', `agent: ${(a.lastPrompt || a.prompt).slice(0, 60)}`], a.dir);
    }
  } catch (e) { addLog(a, 'Auto-commit failed: ' + e.message, 'note'); }
  a.turns = (a.turns || 0) + 1; addBusy(a);
  a.retries = 0; a.status = a.inbox.length ? 'running' : 'done'; a.task = a.inbox.length ? 'Thinking…' : 'Finished'; if (a.inbox.length) a.since = Date.now(); broadcast();
  if (settings.autoFix && settings.testCmd && a.status === 'done' && testRes.get(a.branch)?.status === 'fail') setTimeout(() => runTests(a.branch).catch(() => {}), 800); // re-check a fix
  const lastText = [...a.log].reverse().find(l => l.kind === 'text')?.text || '';
  let empty = false; try { empty = !Number(await git(['rev-list', '--count', `${MAIN}..${a.branch}`])) && !(await git(['status', '--porcelain'], a.dir)).length; } catch {}
  if (settings.autopilot && !empty && !a.pm) queueMerge(a.branch, 'finished — checking before merging');
  pmEvent(a, empty ? 'finished but made NO changes (no commits, nothing to merge)' : 'finished its work', lastText.replace(/\s+/g, ' ').slice(0, 220));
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
  // Test gate: when the project has a test command, the current tip of the branch must have passed it.
  let tests = null, testReason = '';
  if (settings.testCmd && !isMain && ahead) {
    const tip = await git(['rev-parse', branch]).catch(() => '');
    const t = testRes.get(branch), mainSha = await git(['rev-parse', MAIN]).catch(() => '');
    tests = t && t.tip === tip && t.main === mainSha ? t : null; // a result only counts for this exact branch + main combination
    testReason = !tests ? `Run the tests first (${settings.testCmd})` : tests.status === 'running' ? 'Tests are still running' : tests.status === 'fail' ? 'Tests failed — see the Changes tab, then ask the agent to fix it' : '';
  }
  if (working) reason = `${a.name} is still working`;
  else if (a?.review?.status === 'running') reason = `${a.review.reviewer} is still reviewing`;
  else if (uncommitted) reason = `${uncommitted} uncommitted change${uncommitted > 1 ? 's' : ''} in the worktree`;
  else if (openIssues) reason = `${openIssues} review issue${openIssues > 1 ? 's' : ''} still open — send ${openIssues > 1 ? 'them' : 'it'} to the author or dismiss`;
  else if (testReason) reason = testReason;
  else if (conflicts.length) reason = `Would conflict with ${MAIN} in ${conflicts.slice(0, 3).join(', ')}${conflicts.length > 3 ? '…' : ''} — ask the agent to update from ${MAIN} first`;
  else if (!ahead) reason = (await mergedList(60)).some(m => m.branch === branch) ? `Already merged into ${MAIN} — nothing left to merge. Remove the leftover branch.` : 'This branch has no commits of its own, so there is nothing to merge. The agent finished without saving any changes — open its chat and ask it to do the work, or remove it.';
  return { isMain, ahead, behind, agent: a, dir, hasWt, uncommitted, working, conflicts, reason, tests };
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

  // Preview / open
  reason = !i.hasWt ? 'No worktree for this branch' : '';
  items.push({ id: 'preview', label: 'Preview in browser', hint: 'serves the files locally', cmd: `serve "${i.dir}" on 127.0.0.1`, enabled: !reason, reason });
  items.push({ id: 'open_folder', label: 'Open folder', cmd: `explorer "${i.dir}"`, enabled: !reason, reason });
  items.push({ id: 'open_editor', label: 'Open in VS Code', cmd: `code "${i.dir}"`, enabled: !reason, reason });
  if (!i.isMain && settings.testCmd) {
    reason = !i.hasWt ? 'No worktree for this branch' : i.working ? 'Agent is still working' : i.uncommitted ? 'Commit the changes first' : '';
    items.push({ id: 'run_tests', label: 'Run tests', hint: settings.testCmd, cmd: `${wt} → ${settings.testCmd}`, enabled: !reason, reason });
  }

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
  const { ahead, behind, uncommitted, reason, conflicts, tests } = await branchInfo(branch);
  return { branch, tip, ahead, behind, files, patch, truncated, commits, uncommitted, conflicts, gate: { ok: !reason, reason },
    testCmd: settings.testCmd, tests: tests ? { status: tests.status, out: tests.out, at: tests.at, code: tests.code, withMain: tests.withMain } : null, preview: previews.has(branch) };
}

// ---------- broadcast ----------
const wss = new WebSocketServer({ noServer: true });
let timer;
const broadcast = () => { clearTimeout(timer); timer = setTimeout(async () => {
  try { tickBudget(); tickMergeQueue().catch(e => console.error('queue', e.message)); await tickPlans().catch(e => console.error('plans', e.message)); tickAutoMerge().catch(e => console.error('automerge', e.message));
    const s = JSON.stringify({ type: 'state', state: await readState() });
    for (const c of wss.clients) if (c.readyState === 1) c.send(s);
    savePm(); saveAgents(); } catch (e) { console.error('state', e.message); }
}, 60); };
const notify = (msg, error = false) => { const s = JSON.stringify({ type: 'toast', msg, error });
  for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

// ---------- agents ----------
const toolLabel = (n, i) => ({
  Bash: `Run: ${i.command}`, PowerShell: `Run: ${i.command}`, Edit: `Edit ${i.file_path}`, Write: `Write ${i.file_path}`,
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
          if ((tool === 'Bash' || tool === 'PowerShell') && (isSafeCommand(input?.command) || allowed(input?.command))) return { behavior: 'allow', updatedInput: input }; // harmless, don't interrupt
          const via = a.subs?.find(s => s.id === opts?.agentID)?.task || '';
          return (await askUser(a, tool, toolLabel(tool, input), via))
            ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user denied this action.' };
        },
    },
  });
  for await (const m of q) {
    if (m.session_id && !a.pm) a.sessionId = m.session_id; // remembered so a stopped worker can be resumed
    if (m.type === 'assistant' && m.message?.usage && m.message.id) { // tokens this agent (and its helpers) used; a message may repeat, so the latest figure per message wins
      const u = m.message.usage, now = { i: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0), o: u.output_tokens || 0, c: u.cache_read_input_tokens || 0 };
      a.msgUse ||= new Map(); a.tok ||= { i: 0, o: 0, c: 0 };
      const was = a.msgUse.get(m.message.id) || { i: 0, o: 0, c: 0 }; a.msgUse.set(m.message.id, now);
      a.tok.i += now.i - was.i; a.tok.o += now.o - was.o; a.tok.c += now.c - was.c;
    }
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
      noteTok();
      if (m.is_error && classifyError(m.result) !== 'other' && !a.pm) throw new Error(String(m.result || 'agent error').slice(0, 300)); // handled (and retried) by launch()
      if (m.is_error) addLog(a, 'Error: ' + (m.result || 'agent error'), 'note');
      a.retries = 0;
      await finishTurn(a);
    }
  }
}

// Gemini CLI driven over ACP (Agent Client Protocol): JSON-RPC lines on stdio.
const GEMINI_MODEL = /^[\w.-]+$/.test(process.env.GEMINI_MODEL || '') ? process.env.GEMINI_MODEL : 'gemini-3.1-flash-lite';
// Gemini may report token usage with the answer to a prompt (field names vary by version); count it when present.
function geminiTokens(a, res) {
  const u = res?.usage || res?._meta?.usage || res?._meta?.quota?.token_count || res?._meta?.quota || null; if (!u || typeof u !== 'object') return;
  const n = (...k) => k.map(x => Number(u[x])).find(x => x > 0) || 0;
  const i = n('inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'input_token_count', 'promptTokenCount'), o = n('outputTokens', 'output_tokens', 'candidatesTokens', 'completion_tokens', 'output_token_count', 'candidatesTokenCount');
  if (!i && !o) return; a.tok ||= { i: 0, o: 0, c: 0 }; a.tok.i += i; a.tok.o += o; noteTok();
}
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
      const harmless = ['read', 'search'].includes(tc.kind) || (tc.kind === 'execute' && (isSafeCommand(tc.rawInput?.command || tc.title) || allowed(tc.rawInput?.command)));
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
      const res = await Promise.race([call('session/prompt', { sessionId: ns.sessionId, prompt: [{ type: 'text', text: t }] }), exited]);
      geminiTokens(a, res);
      if (text.trim()) addLog(a, text.trim(), 'text');
      await finishTurn(a);
    }
  } finally { a.ctl.signal.removeEventListener('abort', kill); kill(); }
}

async function startAgent(branch, prompt, harness = 'claude', from) {
  if (agents.has(branch)) throw new Error(`Agent already exists on ${branch}`);
  checkBudget();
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
    catch (e) {
      const stopped = a.ctl.signal.aborted; addBusy(a);
      a.status = 'idle'; a.error = stopped ? 'Stopped' : e.message; a.task = a.error; a.req = null;
      a.errKind = stopped ? '' : classifyError(e.message);
      addLog(a, a.error, 'note');
      if (!stopped && ['rate', 'network'].includes(a.errKind) && (a.retries || 0) < 3 && !a.pm) { // temporary trouble: try again on its own
        const n = a.retries = (a.retries || 0) + 1, wait = 20000 * 2 ** (n - 1);
        a.retryAt = Date.now() + wait; addLog(a, `Temporary problem (${a.errKind === 'rate' ? 'rate limit' : 'network'}). Retrying automatically in ${Math.round(wait / 1000)}s (attempt ${n} of 3).`, 'note');
        clearTimeout(a.retryTimer);
        a.retryTimer = setTimeout(() => { if (agents.get(a.branch) === a && a.status === 'idle') try { resumeAgent(a.branch, 'Retrying after a temporary error.'); } catch (x) { addLog(a, x.message, 'note'); broadcast(); } }, wait);
      } else if (a.error !== 'Stopped') pmEvent(a, 'stopped with an error', a.error.slice(0, 200) + (a.errKind === 'auth' ? ' (sign-in problem)' : ''));
    }
    broadcast();
  })();
}

// Bring a stopped worker back on the same branch and worktree. Claude/DeepSeek reopen their earlier conversation;
// Gemini (or a worker that never got going) starts a fresh session and is told to check what is already done.
function resumeAgent(branch, raw) {
  const a = agents.get(branch);
  if (!a) throw new Error('No agent on this branch');
  if (a.status !== 'idle') throw new Error(`${a.name} is not stopped`);
  checkBudget();
  if (!fs.existsSync(a.dir)) throw new Error('Its worktree is gone — start a new agent on a new branch');
  clearTimeout(a.retryTimer); a.retryAt = 0; a.errKind = '';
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
  checkBudget();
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
      if (rv.status === 'done' && settings.autoFix && a.status === 'done' && (a.autoFixes || 0) < 2) {
        const open = rv.comments.filter(c => c.status === 'open' && c.sev === 'issue');
        if (open.length) { try { a.autoFixes = (a.autoFixes || 0) + 1; reviewComments(a.branch, 'send', open.map(c => c.id)); addLog(a, `The review found ${open.length} issue(s) — sent to the agent automatically.`, 'note'); notify(`🔧 ${a.branch}: sent ${open.length} review issue(s) to the agent to fix`); } catch {} }
      }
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
2. Prefer FEWER, BIGGER tasks: use one worker for simple work, and split only when parts are truly independent (at most 6 tasks). Tasks must touch DIFFERENT files so parallel workers never conflict. If tasks share code (for example helper functions or a theme), do not make the others wait for one worker: write the shared interface (names, signatures, colours, file paths) into EVERY task's prompt so all of them can start at once. Use "after" only for real dependencies. Any worker can do any task; spread work sensibly. Think about cost: give simple, well-defined work (a stylesheet, a README, boilerplate, a small isolated file) to the cheaper workers (gemini or deepseek, when available) and keep claude for tricky, architectural or cross-file work. Write each task's "prompt" as complete, self-contained instructions for the worker: what to build, which files it may create or modify, and that it must not touch any other file. Claude and DeepSeek workers can also use their own helper agents (subagents) for exploring the code or running checks inside a task; mention that in the prompt only when the task is big enough to benefit.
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
When something goes wrong (a worker stopped with an error, a review found issues, a branch would conflict, or a merge is blocked because the tests failed), do not just report it: say in one sentence what you recommend and put the fix in the same message as an "actions" block, usually "resume" or "tell" with exact instructions for the right worker, or a small new plan for a fix task if a fresh branch is cleaner. Failing tests and review issues are sent back to the author automatically (up to two tries), so do not ask the boss to do that; step in only when the status shows the problem is still there, and then recommend the next step (often merging a dependency first, or a "tell" with exact instructions). Merge already runs the tests first when they have not been run, so a branch that is otherwise ready is fine to propose.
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
    const list = [...agents.values()].filter(a => !a.pm).map(a => ({ branch: a.branch, dir: a.dir, h: a.h, prompt: a.prompt, sessionId: a.sessionId || '', review: a.review || null, tok: a.tok || null, turns: a.turns || 0, busy: a.busy || 0, calls: a.calls || 0, was: a.status, log: a.log.slice(-300) }));
    const json = JSON.stringify({ v: 1, gone, list });
    if (json === agSavedJson) return;
    fs.mkdirSync(path.dirname(AG_FILE), { recursive: true }); fs.writeFileSync(AG_FILE, json); agSavedJson = json;
  } catch {}
}
async function restoreAgents() {
  const interrupted = [];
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
        sessionId: s?.sessionId || '', tok: s?.tok || null, turns: s?.turns || 0, busy: s?.busy || 0, calls: s?.calls || 0, review: s?.review || null, log: Array.isArray(s?.log) ? s.log : [], ctl: new AbortController() };
      if (a.review?.status === 'running') { a.review.status = 'error'; a.review.error = 'The app was restarted during this review. Ask again.'; }
      LOGSEQ = Math.max(LOGSEQ, ...a.log.map(e => e.id || 0));
      addLog(a, 'The app was restarted, so this worker stopped. Its branch and files are kept: review, merge or resume it.', 'note');
      agents.set(w.br, a);
      if (settings.autoResume && s && ['running', 'waiting'].includes(s.was)) interrupted.push(a);
    }
    try { gone = JSON.parse(fs.readFileSync(AG_FILE, 'utf8')).gone || {}; } catch {}
  } catch (e) { console.error('restore agents', e.message); }
  agentsRestored = true; broadcast();
  // Workers that were in the middle of something when the app closed pick up again (staggered, so they don't all start at once).
  interrupted.forEach((a, i) => setTimeout(() => { try { if (a.status === 'idle') { addLog(a, 'Interrupted by a restart — resuming automatically.', 'note'); resumeAgent(a.branch, 'The app was restarted while you were working. Continue where you left off.'); } } catch (e) { addLog(a, e.message, 'note'); broadcast(); } }, 2500 + i * 4000));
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
  pm = { name: 'PM', h: 'pm', pm: true, status: 'done', task: 'Ready', dir: REPO, branch: '@pm', prompt: '', log: old?.log || [], tok: old?.tok, ctl: new AbortController(), started: true,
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
  const ap = settings.autopilot ? `AUTOPILOT IS ON: finished branches are checked for open review issues, tested together with ${MAIN}, fixed by their authors when something fails, and merged automatically (dependencies first). So do NOT propose merge actions and do not ask the boss to merge. Keep the boss informed in one or two plain sentences, and step in only when the status says autopilot stopped on a branch.\n` : '';
  const queued = [...mergeQueue].map(([b, q]) => `- ${b}: ${q.note}`);
  return ap + (queued.length ? `Waiting to be merged by autopilot:\n${queued.join('\n')}\n` : '') + (out.length ? out.join('\n') + (overlaps.length ? '\nFile overlaps between branches:\n' + overlaps.join('\n') : '') : '(no worker agents yet)') + mergedTxt;
}

async function sendToPm(raw) {
  const text = (raw || '').trim(); if (!text) return;
  checkBudget();
  const p = ensurePm();
  addLog(p, text, 'user'); p.status = 'running'; p.task = 'Thinking…'; p.since ||= Date.now();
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
  pm.status = 'running'; pm.task = 'Thinking…'; pm.since ||= Date.now();
  const pre = pm.briefing ? pm.briefing + '\n\n' : ''; pm.briefing = '';
  pm.push(`${pre}[system events — not from the boss]\n${evs.join('\n')}\n\nBriefly tell the boss what happened and what you recommend next.${evs.some(e => /error|issue|failed|conflict|blocked/i.test(e)) ? ' Something went wrong or is blocked: if the plan needs to change, propose a revised ```plan (new branch names for new work; never reuse a branch that already exists) or recovery ```actions, and say why.' : ''}\n\n<status>\n${await statusText()}\n</status>`);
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

// Auto-merge (opt-in): a finished branch that a reviewer approved, with no open issues, no conflicts and a small change, merges by itself.
const AUTO_MAX_FILES = 6, AUTO_MAX_LINES = 250;
let autoMerging = false;
async function tickAutoMerge() {
  if (!settings.autoMerge || autoMerging) return;
  autoMerging = true;
  try {
    for (const [b, a] of [...agents]) {
      const rv = a.review;
      if (a.pm || a.status !== 'done' || a.autoTried || rv?.status !== 'done' || rv.verdict !== 'approve') continue;
      const ch = await changesFor(b).catch(() => null);
      if (!ch || !ch.gate.ok) continue;
      const size = ch.files.reduce((n, f) => n + f.add + f.del, 0);
      if (ch.files.length > AUTO_MAX_FILES || size > AUTO_MAX_LINES) continue; // too big to skip a human look
      a.autoTried = true;
      try { await action({ type: 'merge', branch: b }); pmEvent(a, 'was merged automatically', `approved by ${rv.reviewer}, ${ch.files.length} file(s), ${size} changed lines`); }
      catch (e) { addLog(a, 'Auto-merge failed: ' + e.message, 'note'); }
    }
  } finally { autoMerging = false; }
}

// ---------- autopilot: "Merge" is an intent. The app clears every blocker itself and merges when the branch is ready ----------
// It never needs the boss for the routine steps: finishing work, saving it, sending review issues back to the author,
// running the tests (together with main), asking the author to fix failures or conflicts, and merging dependencies first.
// It stops and reports (to the boss and the PM) only when it is stuck: out of fix attempts, or no progress for too long.
const mergeQueue = new Map(); // branch -> { since, note, did: Set }
let queueTicking = false;
function queueMerge(branch, note = 'checking…') {
  if (mergeQueue.has(branch)) return false;
  mergeQueue.set(branch, { since: Date.now(), note, did: new Set(), conflictTries: 0 }); return true;
}
function giveUp(b, a, why, reason = '') {
  mergeQueue.delete(b);
  notify(`✋ ${b} needs you: ${why}${reason ? ' — ' + reason : ''}`, true);
  if (a) { addLog(a, `Autopilot stopped: ${why}${reason ? ' (' + reason + ')' : ''}`, 'note'); pmEvent(a, 'autopilot stopped and needs the boss', `${why}${reason ? '. ' + reason : ''}`); }
}
async function tickMergeQueue() {
  if (queueTicking || !mergeQueue.size) return; queueTicking = true;
  try {
    for (const [b, q] of [...mergeQueue]) {
      const a = agents.get(b);
      let i; try { i = await branchInfo(b); } catch { mergeQueue.delete(b); continue; }
      if (!a || i.isMain || !i.ahead) { mergeQueue.delete(b); continue; }
      if (Date.now() - q.since > 45 * 60 * 1000) { giveUp(b, a, 'it has been stuck for 45 minutes', i.reason); continue; }
      if (!i.reason) { // all clear: merge it
        mergeQueue.delete(b);
        try { await action({ type: 'merge', branch: b }); pmEvent(a, 'was merged automatically by autopilot', ''); }
        catch (e) { notify(`✗ ${b}: ${e.message}`, true); }
        continue;
      }
      const tip = await git(['rev-parse', b]).catch(() => ''), mainSha = await git(['rev-parse', MAIN]).catch(() => '');
      const once = k => { if (q.did.has(k)) return false; q.did.add(k); return true; };
      const busy = a.status === 'running' || a.status === 'waiting' || a.review?.status === 'running';
      if (busy) { q.note = a.status === 'waiting' ? 'waiting for an approval' : 'waiting for the agent to finish'; continue; }
      if (i.uncommitted) { if (once('commit' + tip)) { try { await action({ type: 'commit', branch: b, message: 'save work before merging' }); } catch {} } q.note = 'saving the agent\'s work'; continue; }
      const open = a.review?.status === 'done' ? a.review.comments.filter(c => c.status === 'open' && c.sev === 'issue') : [];
      if (open.length) {
        if ((a.autoFixes || 0) >= 2) { giveUp(b, a, 'review issues are still open after 2 fix attempts'); continue; }
        if (a.status === 'done' && once('issues' + tip)) { try { a.autoFixes = (a.autoFixes || 0) + 1; reviewComments(b, 'send', open.map(c => c.id)); addLog(a, `Autopilot sent ${open.length} review issue(s) to the agent to fix.`, 'note'); } catch (e) { giveUp(b, a, e.message); continue; } }
        q.note = 'agent is fixing the review issues'; continue;
      }
      if (i.conflicts?.length) {
        if (q.conflictTries >= 2) { giveUp(b, a, `still conflicts with ${MAIN} in ${i.conflicts.slice(0, 3).join(', ')}`); continue; }
        if (a.status === 'done' && once('conf' + tip + mainSha)) {
          q.conflictTries++;
          try { sendToAgent(b, `Branch ${MAIN} now has changes that conflict with yours in: ${i.conflicts.join(', ')}. Please run "git merge ${MAIN}" in your worktree, resolve the conflicts keeping the intent of both sides, commit, and reply with a short summary.`); addLog(a, 'Autopilot asked the agent to resolve a merge conflict.', 'note'); } catch (e) { giveUp(b, a, e.message); continue; }
        }
        q.note = 'agent is resolving a conflict'; continue;
      }
      if (settings.testCmd) {
        const t = i.tests;
        if (!t) { if (once('run' + tip + mainSha)) runTests(b).catch(e => { if (!/already running/.test(e.message)) addLog(a, 'Tests could not start: ' + e.message, 'note'); }); q.note = 'running the tests'; continue; }
        if (t.status === 'running') { q.note = 'running the tests'; continue; }
        if (t.status === 'fail') {
          const dep = await findDependency(b, t.out).catch(() => null);
          if (dep) {
            if (agents.get(dep.branch) && !mergeQueue.has(dep.branch)) queueMerge(dep.branch, `needed by ${b}`);
            q.note = `waiting for ${dep.branch} to be merged first`;
            if (!agents.get(dep.branch)) giveUp(b, a, `its tests need ${dep.file} from ${dep.branch}, which has no active agent`);
            continue;
          }
          if ((a.autoFixes || 0) >= 2) { giveUp(b, a, 'the tests still fail after 2 fix attempts'); continue; }
          if (a.status === 'done' && once('fix' + tip)) autoFixTests(b, t);
          q.note = 'agent is fixing the failing tests'; continue;
        }
      }
      q.note = i.reason;
    }
  } finally { queueTicking = false; }
}
setInterval(() => { if (mergeQueue.size) tickMergeQueue().catch(e => console.error('queue', e.message)); }, 3000);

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
// ---------- test gate, preview, open folder, undo merge, budget ----------
const sendAll = obj => { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };
const tailText = s => { s = String(s || '').replace(/\x1b\[[0-9;]*m/g, '').trim(); return s.length > 6000 ? '…' + s.slice(-6000) : s; };

// Run the project's test command on what would exist AFTER the merge: this branch combined with the latest main.
// (Branches are built in parallel, so a branch that needs a file from another branch passes once that one is merged.)
async function runTests(branch, wait = false) {
  if (!settings.testCmd) throw new Error('No test command is set — add one in Settings');
  const i = await branchInfo(branch);
  if (i.isMain) throw new Error('Pick an agent branch to test');
  if (!i.hasWt) throw new Error('No worktree for this branch');
  if (i.working) throw new Error(`${i.agent.name} is still working`);
  if (i.uncommitted) throw new Error('Commit the changes first, so the tests run on exactly what would be merged');
  if (testRes.get(branch)?.status === 'running') throw new Error('The tests are already running');
  const rec = { status: 'running', out: '', tip: await git(['rev-parse', branch]), main: await git(['rev-parse', MAIN]), withMain: false, at: Date.now(), code: null };
  testRes.set(branch, rec); broadcast();
  let done; const finished = new Promise(r => { done = r; });
  let cwd = i.dir, tmp = null;
  const dropTmp = async () => { if (tmp) { await git(['worktree', 'remove', '--force', tmp]).catch(() => {}); tmp = null; } };
  const finish = async (err, so, se, killed) => {
    await dropTmp();
    rec.out = tailText((so || '') + (se ? '\n' + se : '')) + (killed ? '\n[stopped: took longer than 3 minutes]' : '');
    rec.code = err ? (typeof err.code === 'number' ? err.code : 1) : 0; rec.status = err ? 'fail' : 'pass'; rec.at = Date.now();
    notify(err ? `✗ Tests failed on ${branch}` : `✓ Tests passed on ${branch}${rec.withMain ? ` (together with latest ${MAIN})` : ''}`, !!err);
    if (!err) { const ag = agents.get(branch); if (ag) ag.autoFixes = 0; } else await autoFixTests(branch, rec);
    broadcast(); done();
  };
  if (i.behind > 0) { // main has moved on: test the combination, in a throwaway checkout
    tmp = path.join(WT_ROOT, '.test-' + branch.replace(/[\\/]/g, '-'));
    try {
      await git(['worktree', 'remove', '--force', tmp]).catch(() => {});
      await git(['worktree', 'add', '--detach', tmp, branch]);
      await git(['-c', 'user.name=Agent Hub', '-c', 'user.email=agent@local', 'merge', '--no-edit', MAIN], tmp);
      cwd = tmp; rec.withMain = true;
    } catch (e) { await finish(Object.assign(new Error('merge'), { code: 1 }), `Could not combine this branch with the latest ${MAIN} to test it: ${String(e.message).split('\n')[0]}`, '', false); if (wait) await finished; return; }
  }
  execCb(settings.testCmd, { cwd, timeout: 180000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, so, se) => { finish(err, so, se, !!err?.killed); });
  if (wait) await finished;
}

// If the failure is only a missing file that another unmerged branch provides, say so. Retrying the agent cannot help.
async function findDependency(branch, out) {
  const m = /Cannot find module '\.{1,2}\/([\w./-]+)'|No module named '?([\w.]+)'?|cannot find package '([\w./-]+)'|Could not resolve '\.{1,2}\/([\w./-]+)'/i.exec(out || '');
  const name = m && (m[1] || m[2] || m[3] || m[4]); if (!name) return null;
  const base = name.split('/').pop().replace(/\.(c|m)?(j|t)sx?$|\.py$/i, '');
  for (const b of lines(await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).catch(() => ''))) {
    if (b === MAIN || b === branch) continue;
    const files = lines(await git(['ls-tree', '-r', '--name-only', b]).catch(() => ''));
    const eb = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), re = new RegExp(`(^|/)${eb}\\.(c|m)?(j|t)sx?$|(^|/)${eb}\\.py$`, 'i');
    if (files.some(f => re.test(f))) return { file: name, branch: b };
  }
  return null;
}

// A failing test is the agent's job first: send it the output and let it investigate and fix (twice at most), then tell the PM.
async function autoFixTests(branch, rec) {
  const a = agents.get(branch); if (!a) return;
  const dep = await findDependency(branch, rec.out).catch(() => null);
  if (dep) { // not the agent's bug: the code it needs is on another branch that is not merged yet
    addLog(a, `The tests need "${dep.file}", which lives on ${dep.branch} and is not merged into ${MAIN} yet. Merge ${dep.branch} first, then run the tests again.`, 'note');
    notify(`ℹ ${branch} needs ${dep.branch} merged first (it provides ${dep.file})`);
    pmEvent(a, 'tests wait for another branch', `The tests need "${dep.file}", which only exists on ${dep.branch}. Merge ${dep.branch} into ${MAIN} first; the tests then run together with it.`);
    return;
  }
  if (!settings.autoFix || a.status !== 'done') return;
  if ((a.autoFixes || 0) >= 2) { pmEvent(a, 'tests still fail after 2 automatic fix attempts', rec.out.replace(/\s+/g, ' ').slice(-200)); return; }
  a.autoFixes = (a.autoFixes || 0) + 1;
  addLog(a, `The tests failed — asking the agent to investigate and fix it (attempt ${a.autoFixes} of 2).`, 'note');
  try {
    sendToAgent(branch, `The project's tests failed on your branch${rec.withMain ? ` (tested together with the latest ${MAIN})` : ''}.\nCommand: ${settings.testCmd}\nOutput:\n${rec.out.slice(-2500)}\n\nInvestigate the cause and fix it (fix the code, unless the test itself is wrong). If it fails only because it needs code that is not part of your task, do NOT invent or copy that code: reply saying exactly what is missing, and stop. Commit your fix and reply with a short summary.`);
    notify(`🔧 ${branch}: asked the agent to fix the failing tests (attempt ${a.autoFixes} of 2)`);
  } catch (e) { addLog(a, e.message, 'note'); }
}

// Serve a worktree's files on a private local port so the boss can open the result in a browser.
async function startPreview(branch) {
  const i = await branchInfo(branch);
  if (!i.hasWt) throw new Error('No worktree for this branch');
  let p = previews.get(branch);
  if (!p) {
    const dir = i.dir;
    const srv = http.createServer((req, res) => {
      const f0 = /(^|\/)\.git(\/|$)/.test(req.url.split('?')[0]) ? null : safeJoin(dir, req.url);
      if (!f0) { res.writeHead(403); return res.end('Not allowed'); }
      try {
        let f = f0;
        if (fs.statSync(f).isDirectory()) {
          const idx = path.join(f, 'index.html');
          if (!fs.existsSync(idx)) { // not a web page: show what is in the folder instead of a blank error
            const rel = path.relative(dir, f).split(path.sep).filter(Boolean).join('/');
            const esc = x => x.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            const items = fs.readdirSync(f, { withFileTypes: true }).filter(e => e.name !== '.git').sort((x, y) => y.isDirectory() - x.isDirectory() || x.name.localeCompare(y.name))
              .map(e => `<li><a href="/${esc(rel ? rel + '/' : '')}${encodeURIComponent(e.name)}${e.isDirectory() ? '/' : ''}">${esc(e.name)}${e.isDirectory() ? '/' : ''}</a></li>`).join('');
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(`<!doctype html><meta charset="utf-8"><title>${esc(branch)}</title><style>body{font:15px system-ui;background:#111;color:#ddd;margin:32px}a{color:#8ab4ff}li{margin:4px 0}</style><h2>${esc(branch)}</h2><p>This branch has no index.html, so it isn't a web page. Here are its files:</p><ul>${items}</ul>`);
          }
          f = idx;
        }
        res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(fs.readFileSync(f));
      } catch { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); }
    });
    await new Promise((ok, no) => { srv.once('error', no); srv.listen(0, '127.0.0.1', ok); });
    p = { server: srv, port: srv.address().port }; previews.set(branch, p);
  }
  return `http://127.0.0.1:${p.port}/`;
}
function stopPreview(branch) { const p = previews.get(branch); if (p) { try { p.server.close(); p.server.closeAllConnections?.(); } catch {} previews.delete(branch); } }

function openOnDesktop(target, editor = false) {
  const q = `"${String(target).replace(/"/g, '')}"`;
  const cmd = editor ? `code ${q}` : process.platform === 'win32' ? `explorer.exe ${q}` : process.platform === 'darwin' ? `open ${q}` : `xdg-open ${q}`;
  const c = spawn(cmd, { shell: true, detached: true, stdio: 'ignore', windowsHide: true });
  c.on('error', e => notify(`Couldn't open it: ${e.message}`, true)); c.unref();
  if (editor) c.on('exit', code => { if (code) notify('Couldn\'t start VS Code — is the "code" command installed?', true); });
}

// Undo a merge the safe way: a new commit that reverses it. History is never rewritten.
async function undoMerge(branch) {
  const m = (await mergedList(60)).find(x => x.branch === branch);
  if (!m) throw new Error('No recent merge of that branch was found');
  if (lines(await git(['status', '--porcelain'])).length) throw new Error('Your main folder has uncommitted changes — commit or stash them first');
  const done = await git(['log', MAIN, '-n', '100', '--format=%s']);
  if (done.includes(`Revert "merge: ${branch} into ${MAIN}"`)) throw new Error('That merge was already undone');
  try { await git(['-c', 'user.name=You', '-c', 'user.email=you@local', 'revert', '-m', '1', '--no-edit', await git(['rev-parse', m.hash])]); }
  catch { await git(['revert', '--abort']).catch(() => {}); throw new Error('Could not undo it cleanly because later changes overlap. Nothing was changed.'); }
  notify(`✓ Undid the merge of ${branch} (a new commit reverses it; nothing was deleted)`);
}

// Token budget: when the project's total reaches the cap, stop every agent once and refuse new work until it is raised.
let budgetStopped = false;
const budgetHit = () => overBudget(totalTokens(), settings.budget);
const fmtTok = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
function tickBudget() {
  if (!budgetHit()) { budgetStopped = false; return; }
  if (budgetStopped) return; budgetStopped = true;
  for (const a of [...agents.values(), ...(pm ? [pm] : [])]) if (a.status === 'running' || a.status === 'waiting') a.ctl.abort();
  notify(`Token budget reached (${fmtTok(settings.budget)}). All agents were paused. Raise the budget in Settings to continue.`, true);
}
const checkBudget = () => { if (budgetHit()) throw new Error(`Token budget reached (${fmtTok(settings.budget)} used). Raise it in Settings to continue.`); };

async function action(msg) {
  const { type, branch } = msg;
  switch (type) {
    case 'run_tests': return runTests(branch);
    case 'preview': { const url = await startPreview(branch); return sendAll({ type: 'open', url }); }
    case 'preview_stop': return stopPreview(branch);
    case 'open_folder': { const i = await branchInfo(branch); if (!i.hasWt) throw new Error('No worktree for this branch'); return openOnDesktop(i.dir); }
    case 'open_editor': { const i = await branchInfo(branch); if (!i.hasWt) throw new Error('No worktree for this branch'); return openOnDesktop(i.dir, true); }
    case 'undo_merge': return undoMerge(branch);
    case 'allow_cmd': {
      const a = agents.get(branch), r = a?.req;
      if (!r || r.id !== msg.id) throw new Error('That request is no longer waiting');
      const cmd = (r.tool === 'Bash' || r.tool === 'PowerShell') ? normCmd(r.text.replace(/^Run: /, '')) : '';
      if (!cmd || !canRemember(cmd)) throw new Error('Only a single plain command can be remembered (no chaining or redirects). Allow it once instead.');
      if (!settings.allow.includes(cmd)) settings.allow.push(cmd);
      saveSettings(); pending.get(r.id)?.(true); return notify(`✓ "${cmd}" is now always allowed in this project (undo in Settings)`);
    }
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
      // With a test gate, Merge runs the tests first if nobody has yet, then merges only if they pass.
      if (settings.testCmd) {
        const i = await branchInfo(branch);
        if (!i.isMain && i.ahead && i.hasWt && !i.working && !i.uncommitted && !i.tests) { notify(`Running the tests on ${branch} before merging…`); await runTests(branch, true); }
      }
      const gate = (await changesFor(branch)).gate;
      if (!gate.ok) {
        const i2 = await branchInfo(branch);
        if (settings.autoFix && agents.has(branch) && !i2.isMain && i2.ahead) { queueMerge(branch, gate.reason); return notify(`⏳ ${branch}: working through “${gate.reason}” — it will merge by itself when it is ready`); }
        throw new Error(`Can't merge: ${gate.reason}`);
      }
      try { await git(['merge', '--no-ff', '-m', `merge: ${branch} into ${MAIN}`, branch]); }
      catch (e) { await git(['merge', '--abort']).catch(() => {}); throw new Error('Merge conflict — merge aborted, main is unchanged'); }
      mergeQueue.delete(branch); cleanup(branch, false); return notify(`✓ git merge --no-ff ${branch}`);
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
    case 'set_setting': {
      if (msg.key === 'autoResume' || msg.key === 'autoMerge' || msg.key === 'autoFix' || msg.key === 'autopilot') { settings[msg.key] = !!msg.value; if (msg.key === 'autopilot' && settings.autopilot) for (const [b, ag] of agents) if (!ag.pm && ag.status === 'done') queueMerge(b, 'checking…'); }
      else if (msg.key === 'testCmd') { settings.testCmd = String(msg.value || '').trim().slice(0, 300); testRes.clear(); }
      else if (msg.key === 'budget') { settings.budget = Math.max(0, Math.round(Number(msg.value) || 0)); budgetStopped = false; }
      else if (msg.key === 'allowDel') settings.allow = settings.allow.filter(x => x !== msg.value);
      else throw new Error('Unknown setting');
      saveSettings(); return;
    }
    case 'cleanup_merged': {
      const list = await staleBranches(await mergedList(60), lines(await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])));
      for (const b of list) await cleanup(b, true);
      await git(['worktree', 'prune']).catch(() => {});
      return notify(list.length ? `✓ Cleaned up ${list.length} merged branch${list.length > 1 ? 'es' : ''}: ${list.join(', ')}` : 'Nothing to clean up');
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
  if (live) addGone(live);
  live?.close?.(); // ends the agent's session (its process exits)
  agents.delete(branch); stopPreview(branch); testRes.delete(branch);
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
loadSettings();
loadPm();
await restoreAgents();
process.on('exit', () => { savePm(); saveAgents(); });
server.listen(PORT, '127.0.0.1', () => console.log(`Agent Hub → http://localhost:${PORT}  (repo: ${REPO}, main: ${MAIN})`));

// When started by the hub, exit if the hub goes away (so no orphan server keeps a port or agents alive).
if (process.env.AGENT_HUB_PARENT) {
  const parent = Number(process.env.AGENT_HUB_PARENT);
  setInterval(() => { try { process.kill(parent, 0); } catch { process.exit(0); } }, 3000);
}
