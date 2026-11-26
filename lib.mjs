// Pure helpers shared by the server and the tests (no side effects on import).
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

// Read-only shell commands that never need approval. Strict on purpose: one simple command, no shell
// operators, no redirects, no substitution, and no git flags that can write files or run programs.
const READONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'cat-file', 'ls-tree', 'merge-base', 'name-rev']);
const READONLY_PLAIN = new Set(['ls', 'dir', 'pwd', 'whoami', 'cat', 'head', 'tail', 'wc']);
export function isReadOnlyCommand(cmd) {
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

// Commands an agent may run in its own worktree without asking: reading, saving its work with git, and running
// the project's own tests. Anything that deletes, installs, reaches outside the folder, uses the network or
// chains with pipes/redirects is NOT here, so it still asks the boss.
const QUOTED_COMMIT = /^git commit (?:-q )?-a?m (?:"[^"`$\\%!]{1,300}"|'[^'`$\\%!]{1,300}')$/;
const SAFE_ARG = /^[\w.\/\\@:^~=,+-]+$/;
const escapes = x => x.includes('..') || /^([\\/~]|[A-Za-z]:)/.test(x) || x.includes('~');
function isSafeSegment(seg) {
  seg = seg.trim();
  if (QUOTED_COMMIT.test(seg)) return true;
  if (isReadOnlyCommand(seg)) return true;
  if (/[|<>`$(){}\n\r*?!%"']/.test(seg) || seg.length > 300) return false;
  const [bin, ...args] = seg.split(/\s+/);
  if (args.some(x => !SAFE_ARG.test(x) || escapes(x))) return false;
  const a0 = args[0];
  switch (bin.toLowerCase()) {
    case 'git': {
      if (a0 === 'add') return args.slice(1).every(x => /^(-A|-u|--all|--|\.)$/.test(x) || !x.startsWith('-'));
      if (a0 === 'merge') return args.length === 2 && (args[1] === '--abort' || (/^[\w./-]+$/.test(args[1]) && !args[1].startsWith('-')));
      return false;
    }
    case 'npm': return (args.length === 1 && (a0 === 'test' || a0 === 't')) || (args.length === 2 && a0 === 'run' && /^(test|lint|build|check|typecheck)$/.test(args[1]));
    case 'node': return (a0 === '--test' && args.slice(1).every(x => !x.startsWith('-'))) || (a0 === '--check' && args.length === 2) || (/\.(c|m)?js$/.test(a0 || '') && !a0.startsWith('-') && args.slice(1).every(x => !x.startsWith('-') || /^--?[\w-]+$/.test(x)));
    case 'pytest': return args.every(x => !x.startsWith('-') || /^-[qvx]+$/.test(x));
    case 'python': case 'python3': case 'py': return a0 === '-m' && args[1] === 'pytest';
    case 'cd': case 'mkdir': return args.length >= 1 && args.every(x => !x.startsWith('-') || x === '-p');
    case 'get-content': case 'get-childitem': case 'select-string': case 'test-path': case 'get-location': return true;
    default: return false;
  }
}
// A PowerShell single-quoted here-string (@' ... '@) never expands anything, so a commit message written that way is inert.
const HERE_COMMIT = /git commit ((?:-q )?-a?m) @'\r?\n([\s\S]{1,800}?)\r?\n'@/g;
const inertHere = body => !/\r?\n'@/.test(body);
export function isSafeCommand(cmd) {
  if (typeof cmd === 'string') cmd = cmd.replace(HERE_COMMIT, (m, flags, body) => inertHere(body) ? `git commit ${flags} "message"` : m);
  if (typeof cmd !== 'string' || cmd.length > 600 || /[\n\r|<>`]/.test(cmd)) return false;
  const quoted = QUOTED_COMMIT.test(cmd.trim()); // a single commit with a message
  const segs = quoted ? [cmd] : cmd.split(/\s*(?:&&|;)\s*/).filter(s => s.trim());
  if (!segs.length) return false;
  if (!quoted && segs.some(s => s.includes('&'))) return false;
  // a commit message may itself sit inside a chain: git add -A && git commit -m "x"
  return segs.every(isSafeSegment);
}

// "Always allow" rules are exact command lines the boss approved before (whitespace-normalised).
export const normCmd = c => String(c || '').trim().replace(/\s+/g, ' ');
export const cmdAllowed = (cmd, rules) => !!cmd && Array.isArray(rules) && rules.includes(normCmd(cmd));
// A command is only worth remembering as a rule if it is one plain command: no chaining, redirects or substitution.
export const canRemember = cmd => typeof cmd === 'string' && cmd.length <= 200 && !/[;&|<>`$()\n\r]/.test(cmd);

// Resolve a URL path inside a folder, refusing anything that escapes it.
export function safeJoin(root, urlPath) {
  let p; try { p = decodeURIComponent(String(urlPath).split('?')[0].split('#')[0]); } catch { return null; }
  if (p.includes('\0')) return null;
  const full = path.resolve(root, '.' + (p.startsWith('/') ? p : '/' + p));
  const rel = path.relative(root, full);
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : full;
}

export const MIME = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };

// What a branch preview shows for one request: a file from the worktree, an index.html, or a folder listing.
// Never anything outside the folder and never the .git folder. Returns { status, type, body }.
const escHtml = x => String(x).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function previewResponse(dir, urlPath, title = 'Preview') {
  const no = (status, text) => ({ status, type: 'text/plain; charset=utf-8', body: text });
  const decoded = safeDecode(String(urlPath).split('?')[0]);
  // No Windows alternate names: "::$DATA" streams, 8.3 short names (GIT~1) or anything with a colon or tilde-digit.
  if (decoded == null || /:|~\d/.test(decoded) || /(^|[\\/])\.git([\\/]|$)/i.test(decoded)) return no(403, 'Not allowed');
  const f0 = safeJoin(dir, urlPath);
  if (!f0) return no(403, 'Not allowed');
  try {
    // The real location on disk (follows junctions, symlinks and short names) must still be inside the folder, and
    // never inside a .git folder.
    let root; try { root = fs.realpathSync.native(dir); } catch { return no(404, 'Not found'); }
    let real; try { real = fs.realpathSync.native(f0); } catch { return no(404, 'Not found'); }
    const rel = path.relative(root, real);
    if (rel.startsWith('..') || path.isAbsolute(rel) || /(^|[\\/])\.git([\\/]|$)/i.test(rel)) return no(403, 'Not allowed');
    let f = real;
    if (fs.statSync(f).isDirectory()) {
      const idx = path.join(f, 'index.html');
      if (!fs.existsSync(idx)) { // not a web page: list the folder instead of a blank error
        const rel = path.relative(root, f).split(path.sep).filter(Boolean).join('/');
        const items = fs.readdirSync(f, { withFileTypes: true }).filter(e => e.name.toLowerCase() !== '.git')
          .sort((x, y) => y.isDirectory() - x.isDirectory() || x.name.localeCompare(y.name))
          .map(e => `<li><a href="/${escHtml(rel ? rel + '/' : '')}${encodeURIComponent(e.name)}${e.isDirectory() ? '/' : ''}">${escHtml(e.name)}${e.isDirectory() ? '/' : ''}</a></li>`).join('');
        return { status: 200, type: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><title>${escHtml(title)}</title><style>body{font:15px system-ui;background:#111;color:#ddd;margin:32px}a{color:#8ab4ff}li{margin:4px 0}</style><h2>${escHtml(title)}</h2><p>This branch has no index.html, so it isn't a web page. Here are its files:</p><ul>${items}</ul>` };
      }
      f = idx;
    }
    return { status: 200, type: MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', body: fs.readFileSync(f) };
  } catch { return no(404, 'Not found'); }
}
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return null; } };

// Content Security Policy for the app window: only the app's own files, inline scripts only when their exact
// hash matches (so injected script can't run), no network at all. Styles stay inline (the UI builds them).
// Browsers turn Windows line endings (CRLF) into LF before checking a script's hash, and git may check index.html
// out with CRLF on Windows, so the hash is taken over the LF version.
export function appCsp(html) {
  const hashes = [...String(html).matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64')}'`);
  return ["default-src 'none'", `script-src 'self' ${hashes.join(' ')}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    "font-src 'self' data:", "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "worker-src 'none'"].join('; ');
}

// Did the token budget run out? budget 0 = no limit.
export const overBudget = (used, budget) => budget > 0 && used >= budget;
