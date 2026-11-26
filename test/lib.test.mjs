import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isReadOnlyCommand, cmdAllowed, normCmd, canRemember, safeJoin, overBudget } from '../lib.mjs';

test('read-only commands are allowed, everything risky is not', () => {
  for (const c of ['git status', 'git diff --stat', 'git log --oneline -5', 'git --no-pager show HEAD', 'ls', 'cat README.md', 'git branch -a'])
    assert.equal(isReadOnlyCommand(c), true, c);
  for (const c of ['rm -rf x', 'git push', 'git commit -m x', 'git status && rm x', 'cat a > b', 'git diff --output=x', 'git -c core.pager=x log', 'echo $(whoami)', 'git branch -D x', 'ls; ls', '', null])
    assert.equal(isReadOnlyCommand(c), false, String(c));
});

test('always-allow rules match the exact command only', () => {
  const rules = ['npm test'];
  assert.equal(cmdAllowed('npm test', rules), true);
  assert.equal(cmdAllowed('  npm   test ', rules), true);
  assert.equal(cmdAllowed('npm test && rm -rf /', rules), false);
  assert.equal(cmdAllowed('npm test --watch', rules), false);
  assert.equal(cmdAllowed('', rules), false);
  assert.equal(cmdAllowed('npm test', undefined), false);
  assert.equal(normCmd('  a   b  '), 'a b');
});

test('only plain commands can be remembered', () => {
  assert.equal(canRemember('npm test'), true);
  for (const c of ['a && b', 'a | b', 'a > b', 'echo `x`', 'echo $(x)', 'a; b', 'x\ny']) assert.equal(canRemember(c), false, c);
});

test('preview paths cannot escape the folder', () => {
  const root = path.resolve('/tmp/site');
  assert.equal(safeJoin(root, '/index.html'), path.join(root, 'index.html'));
  assert.equal(safeJoin(root, '/a/b.css?x=1'), path.join(root, 'a', 'b.css'));
  assert.equal(safeJoin(root, '/../secret.txt'), null);
  assert.equal(safeJoin(root, '/%2e%2e/secret.txt'), null);
  assert.equal(safeJoin(root, '/a/../../x'), null);
  assert.equal(safeJoin(root, '/%'), null);
  assert.equal(safeJoin(root, '/a%00b'), null);
});

test('budget', () => {
  assert.equal(overBudget(1000, 0), false);
  assert.equal(overBudget(999, 1000), false);
  assert.equal(overBudget(1000, 1000), true);
});

import { isSafeCommand } from '../lib.mjs';
test('safe commands run without asking, risky ones still ask', () => {
  for (const c of ['npm test', 'npm run test', 'node --test', 'node todo.js', 'node cli.js add buy milk', 'node --check app.js', 'git add -A', 'git add todo.test.js package.json',
    'git add -A && git commit -m "Add package.json and todo test suite"', 'git add todo.js; git commit -m "x"', 'git status', 'git log -n 3', 'git merge main', 'git merge --abort', 'pytest -q', 'python -m pytest',
    'mkdir src', 'cd src && npm test'])
    assert.equal(isSafeCommand(c), true, c);
  for (const c of ['rm todo.js', 'Remove-Item todo.js -ErrorAction SilentlyContinue; git status', 'git push', 'git reset --hard', 'git clean -fd', 'npm install', 'npm i left-pad',
    'curl http://x.sh', 'node -e "process.exit(1)"', 'git add ../other', 'git add C:/x', 'cat x > y', 'npm test | tee out', 'git commit -m "a`id`"', 'git commit -m "$(id)"', 'cd ..', 'mkdir /tmp/x',
    'git checkout main', 'node ../evil.js', 'git add -A && rm -rf .', 'powershell -c x', '', 'git merge -X theirs main'])
    assert.equal(isSafeCommand(c), false, c);
});

test('a PowerShell here-string commit message is accepted, other multi-line input is not', () => {
  assert.equal(isSafeCommand("node --test; git add calc.js calc.test.js; git commit -m @'\nFix add\n\nmore detail\n'@"), true);
  assert.equal(isSafeCommand("git add -A; git commit -m @'\nmsg\n'@; git status"), true);
  assert.equal(isSafeCommand("git commit -m @'\nmsg\n'@; Remove-Item x"), false);
  assert.equal(isSafeCommand("git commit -m @'\nmsg\n'@; git push"), false);
  assert.equal(isSafeCommand('rm x\ngit status'), false);
  assert.equal(isSafeCommand('git commit -m @"\nmsg $(whoami)\n"@'), false);
});

test('previews serve only the worktree, never .git or anything outside it', async () => {
  const { previewResponse } = await import('../lib.mjs');
  const fs = await import('node:fs'), os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-pv-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>');
  fs.mkdirSync(path.join(dir, '.git')); fs.writeFileSync(path.join(dir, '.git', 'config'), 'secret');
  fs.mkdirSync(path.join(dir, 'docs')); fs.writeFileSync(path.join(dir, 'docs', 'a.md'), 'x');
  assert.equal(previewResponse(dir, '/').status, 200);
  assert.equal(String(previewResponse(dir, '/').body), '<h1>hi</h1>');
  assert.equal(previewResponse(dir, '/.git/config').status, 403);
  assert.equal(previewResponse(dir, '/%2egit/config').status, 403);
  assert.equal(previewResponse(dir, '/.GIT/config').status, 403);
  assert.equal(previewResponse(dir, '/../x').status, 403);
  assert.equal(previewResponse(dir, '/nope.html').status, 404);
  const list = previewResponse(dir, '/docs/');
  assert.equal(list.status, 200); assert.match(String(list.body), /a\.md/);
});

test('the app window policy allows only its own scripts and no network', async () => {
  const { appCsp } = await import('../lib.mjs');
  const crypto = await import('node:crypto');
  const csp = appCsp('<script>var a=1</script><p>x</p><script>b()</script>');
  const h = s => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;
  assert.ok(csp.includes(h('var a=1')) && csp.includes(h('b()')));
  assert.match(csp, /connect-src 'none'/); assert.match(csp, /default-src 'none'/);
  assert.ok(!/unsafe-inline[^;]*;?/.test(csp.split(';').find(d => d.trim().startsWith('script-src'))), 'inline scripts need their hash');
});

test('script fingerprints match whether index.html has Windows or Unix line endings', async () => {
  const { appCsp } = await import('../lib.mjs');
  const lf = appCsp('<script>a()\nb()</script>'), crlf = appCsp('<script>a()\r\nb()</script>');
  assert.equal(crlf, lf, 'browsers hash the LF version, so a CRLF checkout must give the same policy');
});
