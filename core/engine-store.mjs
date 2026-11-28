// The Claude engine binary (Claude Code's claude.exe, ~360 MB) is not put in every installer: the release build keeps one
// copy per SDK version in Agent Hub's data folder (…\Agent Hub\engine\<version>\claude.exe) and the installed app
// uses it from there. Installers stay small, and Windows only scans the engine again when its version changes.
import fs from 'node:fs';
import path from 'node:path';

const PKG = ['node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64'];
const KEEP = 3; // engine versions kept (older releases you might roll back to still find theirs)

export function engineVersion(appDir) {
  try { return JSON.parse(fs.readFileSync(path.join(appDir, ...PKG, 'package.json'), 'utf8')).version || ''; } catch { return ''; }
}
export const storedEngine = (store, version) => path.join(store, String(version), process.platform === 'win32' ? 'claude.exe' : 'claude');

// Copies the dev copy's engine into the store if that version isn't there yet. Returns the stored path.
export function stashEngine(repo, store) {
  const version = engineVersion(repo); if (!version) throw new Error('The Claude engine package is not installed in the dev copy (run npm install).');
  const dest = storedEngine(store, version);
  if (fs.existsSync(dest)) return dest;
  const src = path.join(repo, ...PKG, path.basename(dest));
  if (!fs.existsSync(src)) throw new Error(`The Claude engine file is missing from the dev copy (${src}). Run npm install.`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = dest + '.part'; fs.copyFileSync(src, part); fs.renameSync(part, dest); // never a half-copied engine
  pruneEngines(store, version);
  return dest;
}

function pruneEngines(store, current) {
  try {
    const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
    const vs = fs.readdirSync(store).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort(cmp).reverse();
    for (const v of vs.slice(KEEP)) if (v !== current) fs.rmSync(path.join(store, v), { recursive: true, force: true });
  } catch {}
}

// Which engine the app should use: an explicit CLAUDE_BIN, then the stored copy for this app's SDK version.
// Returns '' to let the SDK use the copy inside the app (dev copy, or an older installer that still has one).
export function pickEngine(appDir, store, env = process.env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const v = engineVersion(appDir), p = v && storedEngine(store, v);
  return p && fs.existsSync(p) ? p : '';
}
