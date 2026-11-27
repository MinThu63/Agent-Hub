// Remote control from your phone, over Tailscale only. Off unless you turn it on.
//  - It listens ONLY on this computer's Tailscale address (100.x.y.z), so only your own Tailscale devices can reach it;
//    Tailscale encrypts the connection end to end (WireGuard). Nothing listens on your home or office network.
//  - Every request needs the pairing token from the link you opened once on your phone (only its hash is stored).
//    Wrong tokens are rate-limited and the address is locked out after repeated failures.
//  - Host and Origin headers must match the address itself (no DNS rebinding, no other website can call it).
//  - Only a few actions exist: talk to a PM, approve plans and proposed actions, answer agents' requests, message,
//    stop everything. That works on every project, sensitive ones too (the boss asked for it); settings never.
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { branchProblem } from './plan.mjs';

const run = promisify(execFile);
export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const sameHash = (a, b) => { try { return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); } catch { return false; } };

// This computer's Tailscale IPv4 address, or '' when Tailscale isn't running and signed in.
export async function tailscaleIp() {
  try { const ip = (await run('tailscale', ['ip', '-4'], { timeout: 8000, windowsHide: true })).stdout.trim().split(/\s+/)[0]; return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(ip) ? ip : ''; }
  catch { return ''; }
}

// What the phone may do. Returns the message to send to a project ({ project, ...msg }) or throws.
export function remoteAction(body, project) {
  const t = body?.type;
  if (t === 'stop_all') return { type: 'hub_stop_all', by: 'remote' };
  if (!project) throw new Error('Unknown project');
  if (t === 'stop') return { type: 'stop', branch: String(body.branch || ''), by: 'remote' };
  // Every project, sensitive ones included, can be worked on from the phone (the boss's choice). A sensitive project
  // keeps its other protections: sandbox, every command asks, nothing merges or pushes by itself.
  // Working with one agent: a message, resume, a review, or merging its branch (the merge gate still decides).
  const br = String(body.branch || '');
  if (['agent_send', 'resume', 'review', 'merge'].includes(t) && branchProblem(br, '')) throw new Error('Unknown branch');
  if (t === 'agent_send') { const text = String(body.text || '').trim().slice(0, 4000); if (!text) throw new Error('Empty message'); return { type: 'send', branch: br, text: `[from the boss's phone] ${text}`, by: 'remote' }; }
  if (t === 'resume') return { type: 'resume', branch: br, text: String(body.text || '').slice(0, 2000), by: 'remote' };
  if (t === 'review') return { type: 'review', branch: br, by: 'remote' };
  if (t === 'merge') return { type: 'merge', branch: br, by: 'remote' };
  if (t === 'pm') { const text = String(body.text || '').trim().slice(0, 4000); if (!text) throw new Error('Empty message'); return { type: 'send', branch: '@pm', text: `[from the boss's phone] ${text}`, by: 'remote' }; }
  if (t === 'resolve') return { type: 'resolve', id: String(body.id || ''), allow: body.allow === true, via: 'remote' };
  // The PM's proposals: approve or dismiss a plan (all tasks or one), approve or skip proposed actions (all or one).
  // Merges still go through the merge gate in code, exactly as from the desktop.
  const num = v => Number.isInteger(v) && v >= 0 && v < 1e9 ? v : null;
  if (t === 'plan') {
    const entry = num(body.entry), block = num(body.block); if (entry === null || block === null) throw new Error('Bad plan');
    if (body.dismiss === true) return { type: 'pm_plan', entry, block, dismiss: true, by: 'remote' };
    const task = body.task === 'all' ? 'all' : String(body.task || '').slice(0, 20); if (!task) throw new Error('Bad task');
    return { type: 'pm_plan', entry, block, task, by: 'remote' };
  }
  if (t === 'actions') {
    const entry = num(body.entry), block = num(body.block); if (entry === null || block === null) throw new Error('Bad actions');
    const idx = body.idx === 'all' ? 'all' : num(body.idx); if (idx === null) throw new Error('Bad action');
    return { type: 'pm_act', entry, block, idx, skip: body.skip === true, by: 'remote' };
  }
  throw new Error('That action is not available remotely');
}

// opts: { ip, port, tokenHash, getState() -> object, act(projectId, msg), log(entry), page (html string), csp }
export function startRemote(opts) {
  const fails = new Map(); // remote ip -> { n, until }
  const host = `${opts.ip}:${opts.port}`, origin = `http://${host}`;
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(obj)); };
  const srv = http.createServer(async (req, res) => {
    const who = req.socket.remoteAddress || '?';
    try {
      if (req.headers.host !== host) return json(res, 421, { error: 'Wrong host' });                 // DNS rebinding
      if (req.headers.origin && req.headers.origin !== origin) return json(res, 403, { error: 'Wrong origin' }); // other websites
      const url = new URL(req.url, origin);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': opts.csp, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
        return res.end(opts.page);
      }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
      const f = fails.get(who);
      if (f && f.until > Date.now()) return json(res, 429, { error: 'Too many wrong attempts. Try again later.' });
      const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!tok || !sameHash(hashToken(tok), opts.tokenHash)) {
        const n = (f?.n || 0) + 1; fails.set(who, { n, until: n >= 5 ? Date.now() + 10 * 60 * 1000 : 0 });
        opts.log?.({ kind: 'remote_denied', from: who, path: url.pathname });
        return json(res, 401, { error: 'Not paired. Open the pairing link from Agent Hub on this device.' });
      }
      fails.delete(who);
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, opts.getState());
      // One project's conversation with its PM (the boss's messages, the PM's replies, notes, plans and actions as cards).
      if (req.method === 'GET' && url.pathname === '/api/chat') {
        const chat = opts.getChat?.(url.searchParams.get('project') || '');
        return chat ? json(res, 200, chat) : json(res, 404, { error: 'Unknown project' });
      }
      // One agent: its conversation (instructions, replies, actions it took, approvals), status and merge readiness.
      if (req.method === 'GET' && url.pathname === '/api/agent') {
        const ag = opts.getAgent?.(url.searchParams.get('project') || '', url.searchParams.get('branch') || '');
        return ag ? json(res, 200, ag) : json(res, 404, { error: 'Unknown agent' });
      }
      if (req.method === 'POST' && url.pathname === '/api/act') {
        let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) return json(res, 413, { error: 'Too large' }); }
        let body; try { body = JSON.parse(raw); } catch { return json(res, 400, { error: 'Bad request' }); }
        const state = opts.getState(), project = state.projects.find(p => p.id === body.project);
        let msg; try { msg = remoteAction(body, project); } catch (e) { opts.log?.({ kind: 'remote_refused', from: who, project: project?.name || '', action: String(body.type || '').slice(0, 40), why: e.message.slice(0, 120) }); return json(res, 403, { error: e.message }); }
        opts.log?.({ kind: 'remote_action', from: who, project: project?.name || '', action: body.type, branch: body.branch || '' });
        opts.act(project?.id, msg);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'Not found' });
    } catch (e) { return json(res, 500, { error: 'Error' }); }
  });
  srv.headersTimeout = 10000; srv.requestTimeout = 15000;
  return new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(opts.port, opts.ip, () => resolve(srv)); });
}
