// Agent Hub desktop app. Starts the hub (with the system's Node) as a child process and talks to it over a
// private IPC channel. Nothing listens on a network port: the window loads the UI from the app's own
// app:// address, and branch previews are served from preview:// addresses by this process.
import { app, BrowserWindow, ipcMain, protocol, safeStorage, session, shell } from 'electron';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { previewResponse, appCsp } from './lib.mjs';
import { bootDecision, listReleases, isSelfRepo } from './core/release.mjs';
import { pickEngine, engineVersion, storedEngine, restoreEngine, redirectedBy } from './core/engine-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICON = path.join(HERE, 'build', 'icon.png');
const APP_URL = 'app://hub/index.html';
app.setName('Agent Hub');
app.setPath('userData', process.env.AGENT_HUB_SMOKE_USERDATA || path.join(app.getPath('appData'), 'Agent Hub'));

// Both schemes behave like normal secure origins (so localStorage, fetch of own files etc. work) but are private to this app.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'preview', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

let hub = null, win = null, quitting = false, hubRestarts = 0;
const toWindow = m => { if (win && !win.isDestroyed()) win.webContents.send('hub:msg', m); };

// ---------- the hub process ----------
function findNode() { // the agents' tools need a real Node, not Electron's
  try { return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); } catch { return 'node'; }
}
function hubEnv() {
  const env = { ...process.env };
  if (app.isPackaged) env.AGENT_HUB_DATA = path.join(app.getPath('userData'), 'agent-hub');
  delete env.ELECTRON_RUN_AS_NODE;
  // The engine: the copy kept in the data folder for this SDK version (installers don't carry it), else a `claude` on
  // PATH, else the one inside the app. If an installed app finds none, the agents say so clearly.
  if (!env.CLAUDE_BIN) env.CLAUDE_BIN = pickEngine(app.getAppPath(), ENGINE_STORE());
  const bundled = path.join(app.getAppPath(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64', 'claude.exe');
  // Self-repair: the stored engine is gone (deleted, or never really written), so copy it back from Agent Hub's own
  // dev copy when that has the same engine version.
  if (!env.CLAUDE_BIN && app.isPackaged && !fs.existsSync(bundled)) {
    let dirs = []; try { dirs = JSON.parse(fs.readFileSync(path.join(env.AGENT_HUB_DATA, 'projects.json'), 'utf8')).map(p => p.path); } catch {}
    const got = restoreEngine(app.getAppPath(), ENGINE_STORE(), dirs, isSelfRepo);
    if (got) { env.CLAUDE_BIN = got; appendCrashLog({ kind: 'engine_restored', to: got }); }
  }
  if (!env.CLAUDE_BIN && app.isPackaged && !fs.existsSync(bundled)) env.CLAUDE_BIN = storedEngine(ENGINE_STORE(), engineVersion(app.getAppPath()) || 'unknown');
  if (!env.CLAUDE_BIN) {
    try { env.CLAUDE_BIN = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); } catch {}
  }
  env.AGENT_HUB_RELEASES = RELEASES(); env.AGENT_HUB_VERSION = app.getVersion();
  return env;
}
const NODE = findNode();
function startHub() {
  hub = spawn(NODE, [path.join(HERE, 'hub.mjs')], { cwd: HERE, env: hubEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const me = hub;
  me.stdout.on('data', d => process.stdout.write(d)); me.stderr.on('data', d => process.stderr.write(d));
  me.on('message', onHubMessage);
  me.on('error', e => console.error('hub:', e.message));
  me.on('exit', code => {
    if (hub !== me) return;
    hub = null;
    if (quitting) return;
    toWindow({ type: 'hub_down' }); reportCrash('hub', `The hub process stopped (exit code ${code}).`);
    if (hubRestarts++ < 5) setTimeout(() => { if (!quitting) { startHub(); toWindow({ type: 'hub_restarted' }); } }, 1500);
    else console.error(`The hub stopped (code ${code}) and could not be restarted.`);
  });
}
function onHubMessage(m) {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'projects') { hubRestarts = 0; sendSecretsToHub(); healthy('hub'); }
  if (m.type === 'preview') return openPreview(m.project, m.branch, m.dir, !!m.offline);
  if (m.type === 'preview_stop') return closePreview(m.project, m.branch);
  toWindow(m);
}

// ---------- secrets: the sandbox's Claude sign-in, encrypted by Windows (DPAPI) for this user ----------
// The window can set or clear it and learn whether one is set, never read it back. Only the hub (and from there the
// project servers, in memory) receive it, to hand to agent containers.
const SECRET_FILE = () => path.join(app.getPath('userData'), 'sandbox-token.bin');
function readSecret() { try { return safeStorage.decryptString(fs.readFileSync(SECRET_FILE())); } catch { return ''; } }
function sendSecretsToHub() { try { hub?.connected && hub.send({ type: 'hub_secret', sandboxToken: readSecret() }); } catch {} toWindow({ type: 'secret_status', sandbox: !!readSecret() }); }
const fromMainWindow = e => !!win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
ipcMain.handle('secret:set', (e, name, value) => {
  if (!fromMainWindow(e) || name !== 'sandbox') return false;
  const v = String(value || '').trim();
  if (!v) { try { fs.unlinkSync(SECRET_FILE()); } catch {} }
  else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available, so the token cannot be stored safely.');
    if (!/^[\w.-]{20,400}$/.test(v)) throw new Error('That does not look like a Claude token (run: claude setup-token).');
    fs.mkdirSync(path.dirname(SECRET_FILE()), { recursive: true }); fs.writeFileSync(SECRET_FILE(), safeStorage.encryptString(v));
  }
  sendSecretsToHub(); return true;
});
ipcMain.handle('secret:status', e => fromMainWindow(e) ? { sandbox: !!readSecret() } : null);

// Only the app's own window may talk to the hub.
ipcMain.on('hub:send', (e, msg) => {
  if (!win || e.sender !== win.webContents || !e.senderFrame || e.senderFrame !== win.webContents.mainFrame) return;
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  if (msg.type === 'hub_secret') return; // secrets reach the hub only from this process (see sendSecretsToHub)
  if (msg.type === 'app_install') return installRelease(msg.version, msg.why === 'rollback' ? 'rollback' : 'install');
  try { hub?.connected && hub.send(msg); } catch {}
});

// ---------- app:// — the UI itself (index.html and the 3D library), nothing else ----------
const APP_FILES = {
  '/index.html': { file: path.join(HERE, 'index.html'), type: 'text/html; charset=utf-8' },
  '/ui/studio.js': { file: path.join(HERE, 'ui', 'studio.js'), type: 'text/javascript; charset=utf-8' },
  '/vendor/three.min.js': { file: path.join(HERE, 'node_modules', 'three', 'build', 'three.min.js'), type: 'text/javascript; charset=utf-8' },
};
function serveApp(req) {
  const u = new URL(req.url), f = u.host === 'hub' && APP_FILES[u.pathname];
  if (!f) return new Response('Not found', { status: 404 });
  try {
    const body = fs.readFileSync(f.file);
    const headers = { 'content-type': f.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (u.pathname === '/index.html') headers['content-security-policy'] = appCsp(body.toString('utf8'));
    return new Response(body, { headers });
  } catch { return new Response('Not found', { status: 404 }); }
}

// ---------- preview:// — one private address per open preview, serving only that worktree's files ----------
const previews = new Map(); // token -> { project, branch, dir, win }
function openPreview(project, branch, dir, offline = false) {
  for (const [t, p] of previews) if (p.project === project && p.branch === branch && p.win && !p.win.isDestroyed()) { p.win.focus(); return; }
  if (!dir || !fs.existsSync(dir)) return toWindow({ type: 'toast', project, msg: 'That worktree is gone.', error: true });
  const token = crypto.randomBytes(12).toString('hex');
  const pw = new BrowserWindow({ width: 1100, height: 780, title: `Preview: ${branch}`, icon: ICON, autoHideMenuBar: true,
    webPreferences: { partition: offline ? 'preview-offline' : 'preview', sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
  previews.set(token, { project, branch, dir, win: pw });
  lockNavigation(pw, url => url.startsWith(`preview://${token}/`), !offline); // an offline preview can't send anything out, not even by opening the browser
  pw.on('closed', () => previews.delete(token));
  pw.loadURL(`preview://${token}/`);
  toWindow({ type: 'toast', project, msg: `Opened the preview of ${branch}` });
}
function closePreview(project, branch) {
  for (const [t, p] of previews) if (p.project === project && p.branch === branch) { previews.delete(t); if (p.win && !p.win.isDestroyed()) p.win.close(); }
}
function servePreview(req) {
  const u = new URL(req.url), p = previews.get(u.host);
  if (!p) return new Response('This preview is closed.', { status: 404 });
  const r = previewResponse(p.dir, u.pathname, p.branch);
  return new Response(r.body, { status: r.status, headers: { 'content-type': r.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

// ---------- window hardening ----------
// A window may only show its own pages. Links to the web open in the normal browser; nothing opens inside the app.
function lockNavigation(w, allowed, external = true) { // external=false: links to the web are blocked, never opened
  w.webContents.on('will-navigate', (e, url) => { if (!allowed(url)) { e.preventDefault(); if (external) openExternal(url); } });
  w.webContents.on('will-redirect', (e, url) => { if (!allowed(url)) e.preventDefault(); });
  w.webContents.setWindowOpenHandler(({ url }) => { if (external) openExternal(url); return { action: 'deny' }; });
  w.webContents.on('will-attach-webview', e => e.preventDefault());
}
const openExternal = url => { try { if (/^https?:$/.test(new URL(url).protocol)) shell.openExternal(url); } catch {} };

function hardenSessions() {
  // The app window may show desktop notifications and nothing else (no camera, mic, location, …). Previews get nothing.
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(['notifications', 'clipboard-sanitized-write'].includes(perm) && wc === win?.webContents));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ['notifications', 'clipboard-sanitized-write'].includes(perm) && !!win && wc === win.webContents);
  for (const part of ['preview', 'preview-offline']) {
    const pv = session.fromPartition(part);
    pv.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    pv.setPermissionCheckHandler(() => false);
    pv.protocol.handle('preview', servePreview);
  }
  // Previews of sensitive or sandboxed projects get no network: the page can't send anything anywhere.
  session.fromPartition('preview-offline').webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(preview|devtools|data|blob):/.test(d.url) }));
  protocol.handle('app', serveApp);
  // The app window never talks to the network.
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(app|devtools|chrome-extension):/.test(d.url) && !d.url.startsWith('data:') && !d.url.startsWith('blob:') }));
}

// ---------- stable copy: health-checked starts, approved installs, automatic rollback ----------
// The installed app is the stable copy. Each start of a version is recorded; it counts as healthy once the hub
// reported its projects and the window loaded without crashing. A version that fails that 3 times in a row is
// replaced by the newest release that was healthy before (its installer is kept in the releases folder).
const RELEASES = () => process.env.AGENT_HUB_RELEASES || path.join(app.getPath('userData'), 'releases');
const ENGINE_STORE = () => path.join(path.dirname(RELEASES()), 'engine');
const BOOT_FILE = () => path.join(app.getPath('userData'), 'boot.json');
let bootRec = null; const health = { hub: false, window: false };
function readBoot() { try { return JSON.parse(fs.readFileSync(BOOT_FILE(), 'utf8')); } catch { return null; } }
function writeBoot(b) { try { fs.mkdirSync(path.dirname(BOOT_FILE()), { recursive: true }); fs.writeFileSync(BOOT_FILE(), JSON.stringify(b)); } catch {} }
function healthy(part) {
  health[part] = true;
  if (!health.hub || !health.window || !bootRec || bootRec.ok) return;
  setTimeout(() => { // still running fine 15 seconds later: this version is good
    if (!win || quitting) return;
    bootRec.ok = true; writeBoot(bootRec);
    try { const d = path.join(RELEASES(), app.getVersion()); if (fs.existsSync(d)) fs.writeFileSync(path.join(d, 'good'), String(Date.now())); } catch {}
  }, 15000);
}
// Returns true when the app is being replaced by an older good version (the caller then stops starting).
function checkBoot() {
  // Only the installed app counts starts (a dev copy run from the repo must never install anything), and health checks of new builds don't count.
  if (process.env.AGENT_HUB_SMOKE || !app.isPackaged) return false;
  const d = bootDecision(readBoot(), app.getVersion(), listReleases(RELEASES()));
  bootRec = d.boot; writeBoot(bootRec);
  if (d.action !== 'rollback') return false;
  console.error(`Version ${app.getVersion()} failed to start properly ${d.boot.attempts - 1} times: rolling back to ${d.to.version}.`);
  try { const bad = path.join(RELEASES(), app.getVersion()); if (fs.existsSync(bad)) fs.writeFileSync(path.join(bad, 'bad'), String(Date.now())); } catch {} // never chosen again
  appendCrashLog({ kind: 'rollback', from: app.getVersion(), to: d.to.version, reason: 'failed to start ' + (d.boot.attempts - 1) + ' times' });
  runInstaller(d.to.installer); return true;
}
let installing = null;
function runInstaller(file, tries = 0) {
  // Silent install, then the installer starts the app again. The current app quits so its files can be replaced —
  // but only once the installer really started. Windows often refuses to run a freshly built installer for a few
  // minutes while its antivirus checks it (EPERM): keep trying every 10 s instead of failing.
  if (tries === 0) { if (installing) return; installing = file; }
  let p = null;
  try { p = spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }); p.on('error', () => {}); } catch { p = null; }
  if (p?.pid) { p.unref(); quitting = true; stopHub(); app.exit(0); return; }
  if (tries === 0) toWindow({ type: 'toast', msg: 'Windows is still checking the new installer (this can take a few minutes). Agent Hub installs it as soon as Windows allows; keep working meanwhile.' });
  if (tries < 60) { setTimeout(() => runInstaller(file, tries + 1), 10000); return; }
  installing = null;
  toWindow({ type: 'toast', error: true, msg: 'Windows did not let the installer run for 10 minutes. Try Install again later, or restart the computer first.' });
}
function installRelease(version, why) {
  const r = listReleases(RELEASES()).find(x => x.version === String(version));
  if (!r) return toWindow({ type: 'toast', msg: 'That release is no longer available.', error: true });
  if (!app.isPackaged) return toWindow({ type: 'toast', msg: `Version ${r.version} is built and kept (${r.installer}). Installing only works from the installed app — run that installer to update.` });
  appendCrashLog({ kind: why, from: app.getVersion(), to: r.version });
  runInstaller(r.installer);
}
// ---------- crash reports: kept on disk, and handed to the hub (which tells the PM of Agent Hub's own project) ----------
const CRASH_FILE = () => path.join(app.getPath('userData'), 'crashes.jsonl');
function appendCrashLog(e) { try { fs.appendFileSync(CRASH_FILE(), JSON.stringify({ t: Date.now(), version: app.getVersion(), ...e }) + '\n'); } catch {} }
function reportCrash(where, text) {
  appendCrashLog({ kind: 'crash', where, text: String(text).slice(0, 2000) });
  setTimeout(() => { try { hub?.connected && hub.send({ type: 'hub_crash', where, text: String(text).slice(0, 2000), version: app.getVersion() }); } catch {} }, 4000); // after a restarted hub is up
}

// Refuse to work at all if someone tries to add a window or webview that isn't ours.
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', e => e.preventDefault());
});

let REDIRECTED = '';
async function start() {
  if (checkBoot()) return;
  if (app.isPackaged) { REDIRECTED = redirectedBy(app.getPath('userData')); if (REDIRECTED) appendCrashLog({ kind: 'redirected', by: REDIRECTED }); }
  hardenSessions();
  startHub();
  win = new BrowserWindow({ width: 1400, height: 900, title: 'Agent Hub', icon: ICON, autoHideMenuBar: true,
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false } });
  lockNavigation(win, url => url === APP_URL || url.startsWith(APP_URL + '#'));
  win.on('closed', () => { win = null; });
  // Ctrl + / Ctrl - / Ctrl 0 zoom the whole window (the menu bar is hidden, so these are handled here). Remembered.
  const zoomKey = path.join(app.getPath('userData'), 'zoom.json');
  win.webContents.on('did-finish-load', () => { try { win.webContents.setZoomLevel(JSON.parse(fs.readFileSync(zoomKey, 'utf8')).level || 0); } catch {} });
  win.webContents.on('before-input-event', (e, inp) => {
    if (inp.type !== 'keyDown' || !(inp.control || inp.meta) || inp.alt) return;
    const k = inp.key, wc = win.webContents; let lvl = wc.getZoomLevel();
    if (k === '=' || k === '+') lvl = Math.min(4, lvl + 0.5); else if (k === '-' || k === '_') lvl = Math.max(-3, lvl - 0.5); else if (k === '0') lvl = 0; else return;
    e.preventDefault(); wc.setZoomLevel(lvl); try { fs.writeFileSync(zoomKey, JSON.stringify({ level: lvl })); } catch {}
  });
  win.webContents.on('did-finish-load', () => healthy('window'));
  // Started from inside a packaged app (e.g. from Claude's own shell)? Then Windows hides what this app writes under
  // AppData in that app's private copy: settings, chats and releases would vanish once started normally. Say so.
  if (app.isPackaged && REDIRECTED) win.webContents.once('did-finish-load', () => setTimeout(() => toWindow({ type: 'toast', error: true, msg: `Agent Hub was started from inside ${REDIRECTED}, so Windows keeps what it saves in ${REDIRECTED}'s private folder, hidden from Agent Hub later. Close Agent Hub and start it from the Start menu.` }), 3000));
  win.webContents.on('render-process-gone', (_e, d) => reportCrash('window', `The window crashed (${d.reason}, exit code ${d.exitCode}).`));
  win.webContents.on('console-message', (...a) => { const d = a[0]?.message !== undefined ? a[0] : { level: a[1], message: a[2], sourceId: a[4] }; if ((d.level === 'error' || d.level === 3) && /Uncaught|TypeError|ReferenceError|SyntaxError/.test(d.message)) reportCrash('window', `${d.message}${d.sourceId ? ' (' + String(d.sourceId).split('/').pop() + ')' : ''}`); });
  if (process.env.AGENT_HUB_SMOKE) smokeTest();
  win.loadURL(APP_URL);
}

// AGENT_HUB_SMOKE=1: start, check that the window got its projects over IPC, print the result and quit.
function smokeTest() {
  const end = (ok, info) => { console.log(`SMOKE ${ok ? 'PASS' : 'FAIL'} ${JSON.stringify(info)}`); quitting = true; app.exit(ok ? 0 : 1); };
  const timer = setTimeout(() => end(false, { reason: 'timeout' }), Number(process.env.AGENT_HUB_SMOKE_TIMEOUT) || 45000);
  win.webContents.on('console-message', (...a) => { const d = a[0]?.message !== undefined ? a[0] : { level: a[1], message: a[2] }; if (d.level === 'error' || d.level === 3) console.log('renderer error:', d.message); });
  win.webContents.on('did-finish-load', () => {
    const poll = setInterval(async () => {
      try {
        const r = await win.webContents.executeJavaScript(`({ conn: document.querySelector('#conn')?.textContent || '', projects: typeof PROJ === 'object' ? Object.values(PROJ).map(p => ({ name: p.name, status: p.status, hasState: !!p.state })) : null, hubBridge: typeof window.hub, ws: typeof WebSocket })`);
        if (r.projects && r.projects.length && r.projects.every(p => p.status !== 'starting') && r.projects.some(p => p.hasState)) {
          clearInterval(poll);
          if (process.env.AGENT_HUB_SMOKE !== 'deep') { clearTimeout(timer); return end(true, r); }
          // deep: also open a preview of main, let the 3D view load, and save a screenshot of each window
          win.webContents.executeJavaScript(`send({ type: 'preview', branch: S.main })`);
          await new Promise(res => setTimeout(res, 6000));
          r.three = await win.webContents.executeJavaScript(`typeof THREE === 'object' ? THREE.REVISION : 'not loaded'`);
          r.storage = await win.webContents.executeJavaScript(`(localStorage.setItem('smoke', '1'), localStorage.getItem('smoke'))`);
          const pv = [...previews.values()][0];
          r.preview = pv ? await pv.win.webContents.executeJavaScript('document.body.innerText.slice(0, 120)') : 'no preview window';
          const shots = process.env.AGENT_HUB_SMOKE_SHOTS;
          if (shots) { fs.writeFileSync(path.join(shots, 'main.png'), (await win.webContents.capturePage()).toPNG()); if (pv) fs.writeFileSync(path.join(shots, 'preview.png'), (await pv.win.webContents.capturePage()).toPNG()); }
          // optional scenario: a file of steps [{ js, wait, shot }] run in the window (used to check the Studio and other views)
          if (process.env.AGENT_HUB_SMOKE_STEPS) {
            r.steps = [];
            for (const s of JSON.parse(fs.readFileSync(process.env.AGENT_HUB_SMOKE_STEPS, 'utf8'))) {
              if (s.js) r.steps.push(await win.webContents.executeJavaScript(s.js).catch(e => 'error: ' + e.message));
              if (s.wait) await new Promise(res => setTimeout(res, s.wait));
              if (s.shot && shots) fs.writeFileSync(path.join(shots, s.shot), (await win.webContents.capturePage()).toPNG());
            }
          }
          clearTimeout(timer); end(true, r);
        }
      } catch (e) { clearInterval(poll); clearTimeout(timer); end(false, { error: e.message }); }
    }, 500);
  });
}

function stopHub() {
  quitting = true;
  if (!hub) return;
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/pid', String(hub.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} } else hub.kill();
  hub = null;
}

if (!app.requestSingleInstanceLock()) app.quit(); // one Agent Hub at a time: two would fight over the same worktrees
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(start);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', stopHub);
}
