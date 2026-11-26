// The Docker sandbox, on real Docker (skipped when Docker or the sandbox image isn't available).
// None of these use any Claude allowance: the Claude engine is started without a sign-in and must fail to log in.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sandboxStatus, runInSandbox, sandboxSpawner, IMAGE, NET } from '../core/sandbox.mjs';
import { tmp } from './helpers.mjs';

const st = await sandboxStatus().catch(() => ({}));
const skip = !(st.running && st.image && st.network && st.proxy) && 'Docker sandbox not prepared (start Docker Desktop and press "Prepare sandbox")';
const dockerRun = (args, input) => { try { return { code: 0, out: execFileSync('docker', args, { encoding: 'utf8', input, timeout: 120000, windowsHide: true }) }; } catch (e) { return { code: e.status ?? 1, out: String(e.stdout || '') + String(e.stderr || '') }; } };

// Inside the agents' network: try a direct connection, and a CONNECT through the proxy, to a host.
const PROBE = `
const net = require('net'), host = process.argv[2];
const direct = () => new Promise(r => { const s = net.connect(443, host); s.setTimeout(4000); s.on('connect', () => { s.destroy(); r('open'); }); s.on('error', e => r('error:' + e.code)); s.on('timeout', () => { s.destroy(); r('timeout'); }); });
const viaProxy = () => new Promise(r => { const s = net.connect(3128, 'proxy', () => s.write('CONNECT ' + host + ':443 HTTP/1.1\\r\\nHost: ' + host + ':443\\r\\n\\r\\n')); s.setTimeout(8000); s.once('data', d => { r(String(d).split('\\r\\n')[0]); s.destroy(); }); s.on('error', e => r('error:' + e.code)); s.on('timeout', () => { s.destroy(); r('timeout'); }); });
(async () => console.log(JSON.stringify({ direct: await direct(), proxy: await viaProxy() })))();`;
const probe = host => JSON.parse(dockerRun(['run', '--rm', '-i', '--network', NET, IMAGE, 'node', '-', host], PROBE).out.trim().split('\n').pop());

test('agents cannot reach the internet, except Claude through the proxy', { skip, timeout: 120000 }, () => {
  const other = probe('example.com');
  assert.notEqual(other.direct, 'open', 'no direct connection out of the sandbox');
  assert.match(other.proxy, /403/, 'the proxy refuses other sites');
  const claude = probe('api.anthropic.com');
  assert.notEqual(claude.direct, 'open', 'even Claude only through the proxy');
  assert.match(claude.proxy, /200 Connection Established/, 'Claude\'s API is reachable through the proxy');
});

test('an agent sees only its own folder, and can write only there', { skip, timeout: 120000 }, () => {
  const dir = tmp('sbx'); fs.writeFileSync(path.join(dir, 'mine.txt'), 'hello');
  const r = dockerRun(['run', '--rm', '-v', `${dir}:/work`, '-w', '/work', IMAGE, 'bash', '-lc', 'ls /work; ls /mnt 2>/dev/null | wc -l; echo made > new.txt; touch /etc/x 2>&1 || echo no-etc; id -u']);
  assert.match(r.out, /mine\.txt/);
  assert.match(r.out, /no-etc/, 'the system folders are not writable');
  assert.equal(r.out.trim().split(/\r?\n/).pop(), '1000', 'it runs as an ordinary user, not root');
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8').trim(), 'made');
  const ro = dockerRun(['run', '--rm', '-v', `${dir}:/work:ro`, '-w', '/work', IMAGE, 'bash', '-lc', 'echo x > y.txt']);
  assert.notEqual(ro.code, 0, 'a reviewer\'s mount is read-only');
});

test('tests run in the sandbox with no network at all', { skip, timeout: 120000 }, async () => {
  const dir = tmp('sbt'); fs.writeFileSync(path.join(dir, 't.js'), "require('net').connect(443,'1.1.1.1').on('error',e=>{console.log('net:',e.code);process.exit(3)}).on('connect',()=>{console.log('net: open');process.exit(0)})");
  const r = await runInSandbox(dir, 'node t.js', 60000);
  assert.equal(r.code, 3, r.out); assert.match(r.out, /net: (ENETUNREACH|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH)/);
  const ok = await runInSandbox(dir, 'echo passing && exit 0', 60000);
  assert.equal(ok.code, 0); assert.match(ok.out, /passing/);
});

test('the Claude engine starts inside the sandbox (and, without a sign-in, cannot log in)', { skip, timeout: 180000 }, async () => {
  assert.match(dockerRun(['run', '--rm', IMAGE, 'claude', '--version']).out, /Claude Code/);
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const dir = tmp('sbq');
  const q = query({ prompt: 'Say hi.', options: { cwd: dir, model: 'haiku', canUseTool: async () => ({ behavior: 'deny', message: 'no' }), spawnClaudeCodeProcess: sandboxSpawner({ dir, token: '', label: 'test' }) } });
  let text = '';
  try { for await (const m of q) { if (m.type === 'result') text += String(m.result || ''); if (m.type === 'assistant') text += (m.message?.content || []).map(c => c.text || '').join(' '); } }
  catch (e) { text += e.message; }
  assert.match(text, /log ?in|auth|api key|credential|401|token/i, 'it reached Claude and was refused only because it has no sign-in: ' + text.slice(0, 300));
});
