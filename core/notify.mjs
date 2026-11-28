// Which changes in a project are worth a notification on the boss's phone. Pure: compares the previous and the new
// state of one project and returns the notifications to send (title, body, the screen to open, a tag that replaces an
// older notification about the same thing). Unit tested.

const short = (s, n = 140) => { s = String(s || '').replace(/[`*#>_]/g, '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const hhmm = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const proposalsIn = log => log.reduce((n, e) => n + (e.blocks || []).reduce((k, b) => k + (b.type === 'plan' && !b.dismissed ? b.tasks.filter(t => t.state === 'todo' && !t.approved).length : b.type === 'actions' ? b.items.filter(i => i.status === 'proposed').length : 0), 0), 0);

export function notificationsFor(project, prev, next) {
  if (!prev || !next) return []; // the first state after a start is the baseline: nothing is "new"
  const out = [], name = project.name, id = project.id;
  const agentsOf = st => new Map((st.worktrees || []).filter(w => w.agent).map(w => [w.br, w.agent]));
  const before = agentsOf(prev), after = agentsOf(next);
  for (const [br, a] of after) {
    const was = before.get(br);
    if (a.req && a.req.id !== was?.req?.id)
      out.push({ title: `${name}: ${br} needs you`, body: short(String(a.req.text).replace(/^Run: /, 'Wants to run: ')), url: `#p/${id}/team`, tag: `ask-${id}-${br}`, kind: 'ask' });
    if (was && was.status !== a.status) {
      if (a.status === 'done' && was.status === 'running') out.push({ title: `${name}: ${br} finished`, body: short(a.task === 'Finished' ? 'Its work is ready.' : a.task), url: `#a/${id}/${encodeURIComponent(br)}`, tag: `agent-${id}-${br}`, kind: 'done' });
      else if (a.status === 'idle' && a.error && !/^Stopped/.test(a.error)) out.push({ title: `${name}: ${br} stopped`, body: short(a.error), url: `#a/${id}/${encodeURIComponent(br)}`, tag: `agent-${id}-${br}`, kind: 'error' });
    }
  }
  const pmBefore = prev.pm?.log || [], pmAfter = next.pm?.log || [];
  const props0 = proposalsIn(pmBefore), props1 = proposalsIn(pmAfter);
  if (props1 > props0) out.push({ title: `${name}: the PM needs your OK`, body: `${props1} proposal${props1 > 1 ? 's' : ''} to approve.`, url: `#p/${id}`, tag: `pm-${id}`, kind: 'proposal' });
  else {
    const lastId = pmBefore.length ? pmBefore[pmBefore.length - 1].id : 0;
    const replies = pmAfter.filter(e => e.id > lastId && e.kind === 'text' && e.text);
    // one notification when the PM has finished replying (not for every piece of a reply)
    if (replies.length && next.pm?.status !== 'running') out.push({ title: `${name}: the PM replied`, body: short(replies[replies.length - 1].text), url: `#p/${id}`, tag: `pm-${id}`, kind: 'reply' });
  }
  const m0 = (prev.merged || []).length, m1 = (next.merged || []).length;
  if (m1 > m0 && next.merged?.[0]) out.push({ title: `${name}: ${next.merged[0].branch} merged`, body: `Merged into ${next.main || 'main'}.`, url: `#p/${id}`, tag: `merge-${id}`, kind: 'merge' });
  if (next.plan?.status === 'rejected' && prev.plan?.status !== 'rejected')
    out.push({ title: 'Claude usage limit reached', body: `Agents are paused and resume by themselves at ${hhmm(next.plan.resetsAt)}.`, url: '#', tag: 'limit', kind: 'limit' });
  return out;
}
