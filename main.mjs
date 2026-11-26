// Electron wrapper: starts the hub with system Node, shows it in a window.
import { app, BrowserWindow, shell } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
app.setName('Agent Hub');
app.setPath('userData', path.join(app.getPath('appData'), 'Agent Hub'));
let hub = null, win = null;

const freePort = () => new Promise(res => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
const waitFor = async (port, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise(r => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
    if (ok) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
};

function userEnv(k) { // read user-level env var (Windows) if this process lacks it
  if (process.env[k] || process.platform !== 'win32') return process.env[k];
  try { return execFileSync('powershell', ['-NoProfile', '-Command', `[Environment]::GetEnvironmentVariable('${k}','User')`], { encoding: 'utf8' }).trim() || undefined; } catch { return undefined; }
}

async function start() {
  const port = await freePort();
  const env = { ...process.env };
  if (app.isPackaged) env.AGENT_HUB_DATA = path.join(app.getPath('userData'), 'agent-hub');
  for (const k of ['GEMINI_API_KEY', 'DEEPSEEK_API_KEY']) { const v = userEnv(k); if (v) env[k] = v; }
  if (!env.CLAUDE_BIN) {
    try { env.CLAUDE_BIN = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); } catch {}
  }
  hub = spawn('node', ['hub.mjs', String(port)], { cwd: HERE, env, windowsHide: true, stdio: 'ignore', shell: process.platform === 'win32' });
  hub.stdout?.removeAllListeners?.();
  hub.on('exit', () => { hub = null; if (win) app.quit(); });
  if (!(await waitFor(port))) { console.error('Hub did not start. Is Node installed and on PATH?'); app.quit(); return; }
  win = new BrowserWindow({ width: 1400, height: 900, title: 'Agent Hub', icon: path.join(HERE, 'build', 'icon.png'), autoHideMenuBar: true });
  win.loadURL(`http://127.0.0.1:${port}`);
  win.webContents.setWindowOpenHandler(({ url }) => {
    // A branch preview (a local page this app serves) opens in its own app window; everything else opens in the normal browser.
    try { const u = new URL(url); if (u.hostname === '127.0.0.1' && u.port !== String(port)) return { action: 'allow', overrideBrowserWindowOptions: { width: 1100, height: 780, title: 'Preview', autoHideMenuBar: true, icon: path.join(HERE, 'build', 'icon.png') } }; } catch {}
    shell.openExternal(url); return { action: 'deny' };
  });
  win.on('closed', () => { win = null; });
}

function stop() {
  if (!hub) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(hub.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } else hub.kill();
  hub = null;
}

app.whenReady().then(start);
app.on('window-all-closed', () => app.quit());
app.on('before-quit', stop);
