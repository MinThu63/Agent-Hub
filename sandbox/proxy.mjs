// The sandbox's only way out: an HTTPS proxy that lets through connections to an allow-list of hosts
// (by default only Claude's API) and refuses everything else. Every refusal is logged (docker logs agenthub-proxy).
import http from 'node:http';
import net from 'node:net';

const ALLOW = (process.env.ALLOW || 'api.anthropic.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const allowed = host => ALLOW.some(a => host === a || (a.startsWith('.') && host.endsWith(a)));
const log = (ok, what) => console.log(JSON.stringify({ t: new Date().toISOString(), ok, what }));

const srv = http.createServer((req, res) => { // plain http is never allowed
  log(false, `${req.method} ${req.url}`);
  res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Blocked by the Agent Hub sandbox: only Claude can be reached from here.\n');
});
srv.on('connect', (req, sock, head) => {
  const [host, port = '443'] = String(req.url || '').toLowerCase().split(':');
  if (!allowed(host) || port !== '443') { log(false, req.url); sock.end('HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nBlocked by the Agent Hub sandbox.\n'); return; }
  const up = net.connect(443, host, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) up.write(head); up.pipe(sock); sock.pipe(up); });
  up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
  up.setTimeout(10 * 60 * 1000, () => { up.destroy(); sock.destroy(); });
});
srv.listen(3128, '0.0.0.0', () => console.log(JSON.stringify({ t: new Date().toISOString(), started: true, allow: ALLOW })));
