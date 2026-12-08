// Remote control from your phone, over Tailscale only. Off unless you turn it on.
//  - It listens ONLY on this computer's Tailscale address (100.x.y.z), so only your own Tailscale devices can reach it;
//    Tailscale encrypts the connection end to end (WireGuard). Nothing listens on your home or office network.
//  - Every request needs the pairing token from the link you opened once on your phone (only its hash is stored).
//    Wrong tokens are rate-limited and the address is locked out after repeated failures.
//  - Host and Origin headers must match the address itself (no DNS rebinding, no other website can call it).
//  - Only a few actions exist: talk to a PM, approve plans and proposed actions, answer agents' requests, message,
//    stop everything. That works on every project, sensitive ones too (the boss asked for it); settings never.
import http from 'node:http';
import https from 'node:https';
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
  // photos from the phone ride along (the project server checks their type and size)
  const images = Array.isArray(body.images) ? body.images.slice(0, 4).map(i => ({ mime: String(i?.mime || ''), data: String(i?.data || ''), thumb: String(i?.thumb || '') })) : [];
  if (t === 'agent_send') { const text = String(body.text || '').trim().slice(0, 4000); if (!text && !images.length) throw new Error('Empty message'); return { type: 'send', branch: br, text: `[from the boss's phone] ${text || 'Please look at the attached image(s).'}`, images, by: 'remote' }; }
  if (t === 'resume') return { type: 'resume', branch: br, text: String(body.text || '').slice(0, 2000), by: 'remote' };
  if (t === 'review') return { type: 'review', branch: br, by: 'remote' };
  if (t === 'merge') return { type: 'merge', branch: br, by: 'remote' };
  if (t === 'pm') { const text = String(body.text || '').trim().slice(0, 4000); if (!text && !images.length) throw new Error('Empty message'); return { type: 'send', branch: '@pm', text: `[from the boss's phone] ${text || 'Please look at the attached image(s).'}`, images, by: 'remote' }; }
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

// opts: { ip, port, tokenHash, getState(), getChat(), getAgent(), act(projectId, msg), log(entry), page, csp,
//         tls: { key, cert } | null, dnsName: 'mypc.tailnet-name.ts.net' | '',
//         files: { '/sw.js': {type, body}, '/manifest.webmanifest': {…}, '/icon.png': {…} },
//         push: { publicKey, subscribe(sub, who), unsubscribe(endpoint), test(endpoint) } }
// With tls (a Tailscale HTTPS certificate) the page is served over https on the machine's Tailscale name: phones then
// allow notifications, the microphone and Home Screen apps. Without it, plain http on the Tailscale address (still
// encrypted by Tailscale itself).
export function startRemote(opts) {
  const fails = new Map(); // remote ip -> { n, until }
  const secure = !!opts.tls, scheme = secure ? 'https' : 'http';
  // The names this server answers to: its Tailscale address, and (with https) its Tailscale name.
  const hosts = new Set([`${opts.ip}:${opts.port}`, ...(opts.dnsName ? [`${opts.dnsName}:${opts.port}`] : [])].map(h => h.toLowerCase()));
  const origins = new Set([...hosts].map(h => `${scheme}://${h}`));
  const COOKIE = 'ah_pair';
  // After a successful sign-in with the pairing key, the phone also gets a long-lasting cookie that scripts can't read
  // and that is only sent to this address (HttpOnly, SameSite=Strict). The page keeps working even if the phone's
  // browser forgets the key it stored.
  const pairCookie = tok => `${COOKIE}=${tok}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  const cookieToken = req => { const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{20,100})`).exec(String(req.headers.cookie || '')); return m ? m[1] : ''; };
  const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...(secure ? { 'strict-transport-security': 'max-age=31536000' } : {}) };
  const json = (res, code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...sec, ...extra }); res.end(JSON.stringify(obj)); };
  const readBody = async (req, max = 20000) => { let raw = ''; for await (const c of req) { raw += c; if (raw.length > max) throw Object.assign(new Error('Too large'), { code: 413 }); } try { return JSON.parse(raw); } catch { throw Object.assign(new Error('Bad request'), { code: 400 }); } };
  const handler = async (req, res) => {
    const who = req.socket.remoteAddress || '?';
    try {
      if (!hosts.has(String(req.headers.host || '').toLowerCase())) return json(res, 421, { error: 'Wrong host' });          // DNS rebinding
      if (req.headers.origin && !origins.has(String(req.headers.origin).toLowerCase())) return json(res, 403, { error: 'Wrong origin' }); // other websites
      const url = new URL(req.url, `${scheme}://${req.headers.host}`);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': opts.csp, 'x-frame-options': 'DENY', ...sec });
        return res.end(opts.page);
      }
      const file = req.method === 'GET' && opts.files?.[url.pathname];
      if (file) { res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-cache', ...(url.pathname === '/sw.js' ? { 'service-worker-allowed': '/' } : {}), ...sec }); return res.end(file.body); }
      if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
      const f = fails.get(who);
      if (f && f.until > Date.now()) return json(res, 429, { error: 'Too many wrong attempts. Try again later.' });
      const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const tok = bearer || cookieToken(req);
      if (!tok || !sameHash(hashToken(tok), opts.tokenHash)) {
        const n = (f?.n || 0) + 1; fails.set(who, { n, until: n >= 5 ? Date.now() + 10 * 60 * 1000 : 0 });
        opts.log?.({ kind: 'remote_denied', from: who, path: url.pathname });
        return json(res, 401, { error: 'Not paired. Open the pairing link from Agent Hub on this device.' }, cookieToken(req) ? { 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0` } : {});
      }
      fails.delete(who);
      const keep = bearer && cookieToken(req) !== bearer ? { 'set-cookie': pairCookie(bearer) } : {}; // remember this phone
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, { ...opts.getState(), secure, pushKey: opts.push?.publicKey || '' }, keep);
      // One project's conversation with its PM (the boss's messages, the PM's replies, notes, plans and actions as cards).
      if (req.method === 'GET' && url.pathname === '/api/chat') {
        const chat = opts.getChat?.(url.searchParams.get('project') || '');
        return chat ? json(res, 200, chat, keep) : json(res, 404, { error: 'Unknown project' });
      }
      // One agent: its conversation (instructions, replies, actions it took, approvals), status and merge readiness.
      if (req.method === 'GET' && url.pathname === '/api/agent') {
        const ag = opts.getAgent?.(url.searchParams.get('project') || '', url.searchParams.get('branch') || '');
        return ag ? json(res, 200, ag, keep) : json(res, 404, { error: 'Unknown agent' });
      }
      // Notifications: the phone registers (or removes) its push subscription; "test" sends one right away.
      if (req.method === 'POST' && url.pathname.startsWith('/api/push/') && opts.push) {
        const body = await readBody(req);
        if (url.pathname === '/api/push/subscribe') { const r = opts.push.subscribe(body, who); return r.ok ? json(res, 200, { ok: true }, keep) : json(res, 400, { error: r.error }); }
        if (url.pathname === '/api/push/unsubscribe') { opts.push.unsubscribe(String(body.endpoint || '')); return json(res, 200, { ok: true }); }
        if (url.pathname === '/api/push/test') { const r = await opts.push.test(String(body.endpoint || '')); return json(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: r.error || 'The push service refused it' }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/act') {
        const body = await readBody(req, 16_000_000); // messages may carry up to 4 photos (the phone shrinks them first)
        const state = opts.getState(), project = state.projects.find(p => p.id === body.project);
        let msg; try { msg = remoteAction(body, project); } catch (e) { opts.log?.({ kind: 'remote_refused', from: who, project: project?.name || '', action: String(body.type || '').slice(0, 40), why: e.message.slice(0, 120) }); return json(res, 403, { error: e.message }); }
        opts.log?.({ kind: 'remote_action', from: who, project: project?.name || '', action: body.type, branch: body.branch || '' });
        opts.act(project?.id, msg);
        return json(res, 200, { ok: true }, keep);
      }
      return json(res, 404, { error: 'Not found' });
    } catch (e) { return json(res, e.code === 413 || e.code === 400 ? e.code : 500, { error: e.code ? e.message : 'Error' }); }
  };
  const srv = secure ? https.createServer({ key: opts.tls.key, cert: opts.tls.cert, minVersion: 'TLSv1.2' }, handler) : http.createServer(handler);
  srv.headersTimeout = 10000; srv.requestTimeout = 15000;
  return new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(opts.port, opts.ip, () => resolve(srv)); });
}
