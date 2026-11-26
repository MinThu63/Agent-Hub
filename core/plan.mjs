// Checking what the PM proposes. Every problem is reported back (not silently dropped), so the PM can fix it
// and propose again. These functions have no side effects and are unit tested.

export const BRANCH_RE = /^[A-Za-z0-9._/-]{1,60}$/;
const ROLES = ['builder', 'qa'];
const MODELS = ['', 'sonnet', 'opus', 'haiku'];
// Why a branch name can't be used ('' when it is fine). Stricter than git, so a bad name never reaches git as a raw error.
export function branchProblem(b, main = 'main') {
  b = String(b || '');
  if (!BRANCH_RE.test(b)) return 'Branch names may only use letters, digits, ".", "_", "-" and "/" (at most 60).';
  if (b === main || b.toUpperCase() === 'HEAD') return `"${b}" is reserved.`;
  if (b.includes('..') || b.includes('//') || b.endsWith('/') || b.endsWith('.')) return `"${b}" is not a valid branch name (no "..", "//", or a trailing "/" or ".").`;
  if (b.split('/').some(c => !c || c.startsWith('.') || c.startsWith('-') || c.endsWith('.lock'))) return `"${b}" is not a valid branch name (no part may start with "." or "-" or end with ".lock").`;
  return '';
}
const validBranch = (b, main) => !branchProblem(b, main);

// d: { summary, output, tasks: [{ id, branch, title, prompt, files, after, role, model }] }
// existing: branches that already exist (new work must use new branch names).
export function validatePlan(d, { main = 'main', existing = new Set() } = {}) {
  const errors = [], tasks = [], seen = new Set(), ids = new Set();
  if (!d || !Array.isArray(d.tasks) || !d.tasks.length) return { block: null, errors: ['A plan needs at least one task.'] };
  if (d.tasks.length > 8) errors.push(`At most 8 tasks; ${d.tasks.length - 8} were left out.`);
  for (const [n, t] of d.tasks.slice(0, 8).entries()) {
    const id = String(t?.id || `t${n + 1}`).slice(0, 20), branch = String(t?.branch || '').trim(), prompt = String(t?.prompt || '').trim();
    const where = `Task ${n + 1} (${branch || 'no branch'})`;
    if (!validBranch(branch, main)) { errors.push(`${where}: "${branch}" is not a usable branch name (letters, digits, . _ / -; not "${main}").`); continue; }
    if (seen.has(branch)) { errors.push(`${where}: the branch is used by two tasks.`); continue; }
    if (existing.has(branch)) { errors.push(`${where}: branch "${branch}" already exists; use a new name for new work.`); continue; }
    if (ids.has(id)) { errors.push(`${where}: the id "${id}" is used twice.`); continue; }
    if (prompt.length < 20) { errors.push(`${where}: the prompt is missing or too short to be self-contained.`); continue; }
    const role = ROLES.includes(t.role) ? t.role : 'builder';
    const model = MODELS.includes(t.model || '') ? (t.model || '') : '';
    seen.add(branch); ids.add(id);
    tasks.push({ id, branch, agent: 'claude', role, model, title: String(t.title || branch).slice(0, 100), prompt: prompt.slice(0, 6000),
      files: (Array.isArray(t.files) ? t.files : []).map(String).slice(0, 12), after: (Array.isArray(t.after) ? t.after : []).map(String).slice(0, 6), approved: false, error: '' });
  }
  for (const t of tasks) {
    const bad = t.after.filter(x => !ids.has(x) || x === t.id);
    if (bad.length) errors.push(`Task "${t.title}": "after" names unknown task id(s) ${bad.join(', ')}.`);
    t.after = t.after.filter(x => ids.has(x) && x !== t.id);
  }
  // a cycle in "after" would wait forever
  const byId = new Map(tasks.map(t => [t.id, t]));
  const cyclic = id => { const stack = [[id, new Set()]]; while (stack.length) { const [cur, path] = stack.pop(); for (const nx of byId.get(cur)?.after || []) { if (nx === id) return true; if (!path.has(nx)) stack.push([nx, new Set([...path, nx])]); } } return false; };
  for (const t of tasks) if (cyclic(t.id)) { errors.push(`Task "${t.title}" waits on itself through "after" (a cycle).`); t.after = []; }
  const warnings = [];
  const reach = (t, s = new Set()) => { for (const id of t.after) if (!s.has(id)) { s.add(id); reach(byId.get(id) || { after: [] }, s); } return s; };
  for (let i = 0; i < tasks.length; i++) for (let j = i + 1; j < tasks.length; j++) {
    const shared = tasks[i].files.filter(f => tasks[j].files.includes(f));
    if (shared.length && !reach(tasks[i]).has(tasks[j].id) && !reach(tasks[j]).has(tasks[i].id))
      warnings.push(`"${tasks[i].title}" and "${tasks[j].title}" both change ${shared.join(', ')} and run in parallel — expect a merge conflict.`);
  }
  if (tasks.length >= 4 && tasks.every(t => t.prompt.length < 220)) warnings.push('Many very small tasks — one bigger task may be faster and avoid coordination overhead.');
  const block = tasks.length ? { type: 'plan', summary: String(d.summary || '').slice(0, 300), output: String(d.output || '').slice(0, 300), warnings, tasks, dismissed: false } : null;
  return { block, errors };
}

// d: { actions: [{ do, branch, text, why }] }. agentOf(branch) -> { status, name, review } | undefined
export function validateActions(d, { agentOf = () => undefined } = {}) {
  const errors = [], items = [];
  const list = Array.isArray(d?.actions) ? d.actions : [];
  if (!list.length) return { block: null, errors: ['No actions were given.'] };
  for (const [n, x] of list.slice(0, 10).entries()) {
    const act = ['merge', 'tell', 'stop', 'review', 'resume', 'resolve'].includes(x?.do) ? x.do : null, branch = String(x?.branch || '');
    const where = `Action ${n + 1} (${x?.do || '?'} ${branch})`;
    if (!act) { errors.push(`${where}: "do" must be one of merge, tell, stop, review, resume, resolve.`); continue; }
    if (!BRANCH_RE.test(branch)) { errors.push(`${where}: unknown branch.`); continue; }
    if (act === 'tell' && !String(x.text || '').trim()) { errors.push(`${where}: "tell" needs the message in "text".`); continue; }
    const target = agentOf(branch);
    let problem = '';
    if (['tell', 'stop', 'resume', 'resolve', 'review'].includes(act) && !target) problem = 'No agent is on that branch.';
    else if (act === 'tell' && target.status === 'idle') problem = `${target.name} has stopped — propose "resume" with the message instead.`;
    else if (act === 'resume' && target.status !== 'idle') problem = `${target.name} is not stopped.`;
    else if (act === 'resolve' && !(target.review?.status === 'done' && target.review.comments.some(c => c.status === 'open'))) problem = 'There are no open review comments on that branch.';
    else if (act === 'stop' && target.status === 'idle') problem = `${target.name} is already stopped.`;
    if (problem) { errors.push(`${where}: ${problem}`); continue; }
    items.push({ do: act, branch, agent: '', text: String(x.text || '').slice(0, 2000), why: String(x.why || '').slice(0, 200), status: 'proposed', note: '' });
  }
  return { block: items.length ? { type: 'actions', items } : null, errors };
}
