// What the merge gate looks for in a branch's diff, beyond tests and reviews:
//  - secrets that would be committed into the project (always blocks until the boss confirms it is not a secret);
//  - risky kinds of change an injected instruction would want: new dependencies or install scripts, new network
//    calls, CI changes, changes to the tests or the test command. In a sensitive project the boss must confirm
//    each flagged change before merging; in a normal project they are shown and handed to the reviewer.
// Pure functions over a unified diff (no side effects), unit tested.

const SECRET_RULES = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe secret key', /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['Google OAuth token', /\bya29\.[0-9A-Za-z_-]{20,}/],
  ['bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/],
  ['AWS secret key', /aws_?secret_?access_?key["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{30,}/i],
  // a name that says "secret" (also inside longer names like DB_PASSWORD, client_secret, $env:API_TOKEN), then a value:
  // quoted, or unquoted as in .env / YAML files. Values that are clearly code, types or placeholders are skipped below.
  ['password in code', /(?:^|[^A-Za-z0-9])[A-Za-z0-9_]*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|api[_-]?token|client[_-]?secret|token)["']?\s*[:=]\s*(?:["']([^"'\s]{6,})["']|([^\s"'#,;(){}<>]{6,})(?![(\w]))/i],
  ['connection string with password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{6,}@[^\s/]+/i],
];
const SECRET_FILES = /(^|\/)(\.env(\.[\w-]+)?|id_(rsa|dsa|ecdsa|ed25519)|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.kdbx|credentials(\.json)?|secrets?\.(json|ya?ml|toml|ini)|service[-_]?account.*\.json|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.git-credentials)$/i;
// Values that are code, types or placeholders, not secrets: `token = getToken()`, `password: string`, `${VAR}`, …
const NOT_A_VALUE = /^(string|number|boolean|null|undefined|none|true|false|required|optional|any|str|int|bool|object|secret|password|token|[A-Za-z_]+\.[A-Za-z_.]+|process\.env.*|os\.environ.*|env\(.*|getenv.*)$/i;
const SAFE_ENV = /\.env\.(example|sample|template)$/i;

const DEP_FILES = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|Gemfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|composer\.(json|lock)|build\.gradle(\.kts)?|pom\.xml)$/i;
const CI_FILES = /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile|\.circleci\/|\.husky\/|\.git\/hooks)/i;
// Files that make tools run code or fetch things: editor tasks run when the folder opens, git attributes and submodules
// change what git does, dev containers and build files run on build.
const TOOL_FILES = /(^|\/)(\.vscode\/(tasks|launch|settings)\.json|\.devcontainer\/|\.gitattributes|\.gitmodules|\.gitconfig|Makefile|\.envrc|\.npmrc|\.yarnrc(\.yml)?|\.pre-commit-config\.yaml|lefthook\.yml)$/i;
const TEST_FILES = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z0-9]+$|(^|\/)(jest|vitest|karma|mocha|playwright|cypress)\.config\.|(^|\/)(pytest\.ini|tox\.ini|conftest\.py)$/i;
const NET_CALL = /\b(fetch\s*\(|axios\b|got\s*\(|undici|XMLHttpRequest|new\s+WebSocket\s*\(|new\s+EventSource\s*\(|https?\.(request|get)\s*\(|net\.(connect|createConnection)\s*\(|tls\.connect|dgram\.|requests\.(get|post|put|patch|delete|request|Session)\s*\(|httpx\.|aiohttp|urllib3?|urlopen|http\.client|socket\.(socket|create_connection)\s*\(|curl\s|wget\s|Invoke-WebRequest|Invoke-RestMethod|iwr\s|Net\.WebClient|navigator\.sendBeacon|new\s+Image\s*\(\s*\)|\.src\s*=\s*["'`]https?:)|(?:require|import)\s*\(\s*["'](?:node:)?(?:https?|net|tls|dgram|http2)["']\s*\)|from\s+["'](?:node:)?(?:https?|net|tls|dgram|http2)["']/;
const INSTALL_SCRIPT = /"(pre|post)?install"\s*:|"prepare"\s*:/;

// Split a unified diff into files with their added lines (and new-file line numbers) and removed lines.
export function parseDiff(patch) {
  const files = []; let f = null, n = 0;
  for (const l of String(patch || '').split('\n')) {
    if (l.startsWith('diff --git ')) { const m = / b\/(.+)$/.exec(l); f = { file: m ? m[1] : '?', added: [], removed: [], deleted: false, created: false }; files.push(f); continue; }
    if (!f) continue;
    if (l.startsWith('deleted file mode')) { f.deleted = true; continue; }
    if (l.startsWith('new file mode')) { f.created = true; continue; }
    if (l.startsWith('+++') || l.startsWith('---') || l.startsWith('index ')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l); if (h) { n = +h[1]; continue; }
    if (l.startsWith('+')) f.added.push({ line: n++, text: l.slice(1) });
    else if (l.startsWith('-')) f.removed.push(l.slice(1));
    else if (l.startsWith(' ')) n++;
  }
  return files;
}

export function scanSecrets(patch) {
  const out = [];
  for (const f of parseDiff(patch)) {
    if (f.deleted) continue;
    if (SECRET_FILES.test(f.file) && !SAFE_ENV.test(f.file)) out.push({ file: f.file, line: null, kind: 'secret file', text: 'a file that usually holds secrets' });
    for (const a of f.added) for (const [kind, re] of SECRET_RULES) {
      const m = re.exec(a.text); if (!m) continue;
      // Skip only values that are clearly not real: judged on the matched value itself, never on the rest of the line
      // (a real key next to "example.com" is still a real key).
      const value = m[1] || m[2] || m[0];
      if (/example|placeholder|your[_-]?[\w-]*(key|token|password|secret)|_here\b|changeme|dummy|x{4,}|<[^>]+>|\$\{|^\$/i.test(value) || NOT_A_VALUE.test(value)) continue;
      out.push({ file: f.file, line: a.line, kind, text: m[0].trim().replace(/(.{8}).{6,}(.{4})/, '$1…$2').slice(0, 80) }); break;
    }
  }
  return out.slice(0, 30);
}

// testCmdChanged: the project's test command differs from what it was (checked by the caller).
export function riskyChanges(patch) {
  const flags = [], add = (kind, file, detail) => { if (!flags.some(x => x.kind === kind && x.file === file)) flags.push({ kind, file, detail }); };
  for (const f of parseDiff(patch)) {
    if (DEP_FILES.test(f.file)) add('dependencies', f.file, 'adds or changes dependencies (new code from the internet runs on install)');
    if (f.added.some(a => INSTALL_SCRIPT.test(a.text))) add('install script', f.file, 'adds a script that runs automatically on install');
    if (CI_FILES.test(f.file)) add('ci', f.file, 'changes CI or git hooks (code that runs elsewhere)');
    if (TEST_FILES.test(f.file) && (f.deleted || f.removed.length > f.added.length)) add('tests weakened', f.file, f.deleted ? 'deletes a test file' : 'removes more test code than it adds');
    if (/(^|\/)package\.json$/.test(f.file) && f.added.some(a => /"test"\s*:/.test(a.text))) add('test command', f.file, 'changes the test command');
    if (TOOL_FILES.test(f.file)) add('tool config', f.file, 'changes a file that makes editors, git or build tools run commands');
    // Tests run on this computer in a normal project, so a network call in a test file counts too.
    const net = f.added.find(a => NET_CALL.test(a.text) && !/^\s*(\/\/|#|\*)/.test(a.text));
    if (net) add('network', f.file, `new network call${TEST_FILES.test(f.file) ? ' in a test' : ''} at line ${net.line}: ${net.text.trim().slice(0, 80)}`);
  }
  return flags.slice(0, 30);
}

// A stable id for a set of findings on a given commit, so the boss's confirmation is tied to exactly what they saw.
export const findingsKey = (tip, items) => tip + ':' + items.map(x => `${x.kind}|${x.file}|${x.line ?? ''}`).sort().join(',');
