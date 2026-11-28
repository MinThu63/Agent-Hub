// How did each task go? Measured from the project's event log, so it costs nothing (no Claude calls).
// One outcome per task (a worker branch), written when the task ends (merged or removed); summaries over many tasks
// show what works and what doesn't, per project, per model and per Agent Hub version. Pure functions, unit tested.

// events: the project's event log entries for one branch, oldest first (from its last "start" on).
export function outcomeOf(branch, events, extra = {}) {
  const ev = events.filter(e => e.agent === branch);
  const start = [...ev].reverse().find(e => e.kind === 'start');
  const since = start ? ev.slice(ev.lastIndexOf(start)) : ev;
  const count = (kind, f = () => true) => since.filter(e => e.kind === kind && f(e)).length;
  const lastState = [...since].reverse().find(e => e.kind === 'state' && e.tok != null);
  const merged = since.some(e => e.kind === 'merge');
  const fixRounds = count('fix_request');
  const reviewIssues = since.filter(e => e.kind === 'review').reduce((n, e) => n + (e.issues || 0), 0);
  const testFails = count('test', e => !e.pass);
  const denials = count('approval', e => e.allowed === false);
  const approvals = count('approval');
  const stalls = count('stalled');
  const budgetStops = count('budget');
  const limitPauses = count('state', e => e.to === 'paused');
  const startedAt = start?.t || since[0]?.t || Date.now(), endedAt = since[since.length - 1]?.t || startedAt;
  return {
    branch, role: start?.role || 'builder', model: start?.model || '', version: extra.version || '', project: extra.project || '',
    startedAt, endedAt, minutes: Math.round((endedAt - startedAt) / 6000) / 10, tokens: lastState?.tok || 0,
    merged, fixRounds, reviewIssues, testFails, denials, approvals, stalls, budgetStops, limitPauses,
    // "first try": merged with no fix round, no review issue and no failing test along the way
    firstTry: merged && fixRounds === 0 && reviewIssues === 0 && testFails === 0,
    // how often the boss had to step in (approvals, denials, budget or stuck interventions)
    interventions: approvals + budgetStops + stalls,
  };
}

const pct = (n, d) => d ? Math.round(n / d * 100) : null;
const avg = (xs) => xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length * 10) / 10 : null;
export function summarize(outcomes) {
  const all = outcomes.filter(Boolean), merged = all.filter(o => o.merged);
  return {
    tasks: all.length, merged: merged.length, abandoned: all.length - merged.length,
    firstTryRate: pct(all.filter(o => o.firstTry).length, all.length),
    mergeRate: pct(merged.length, all.length),
    avgFixRounds: avg(all.map(o => o.fixRounds)),
    avgInterventions: avg(all.map(o => o.interventions)),
    tokensPerMerged: merged.length ? Math.round(merged.reduce((n, o) => n + o.tokens, 0) / merged.length) : null,
    minutesPerMerged: merged.length ? avg(merged.map(o => o.minutes)) : null,
    reviewIssues: all.reduce((n, o) => n + o.reviewIssues, 0), testFails: all.reduce((n, o) => n + o.testFails, 0),
    denials: all.reduce((n, o) => n + o.denials, 0), stalls: all.reduce((n, o) => n + o.stalls, 0), budgetStops: all.reduce((n, o) => n + o.budgetStops, 0),
  };
}
export function groupBy(outcomes, key) {
  const m = new Map(); for (const o of outcomes) { const k = o[key] || '?'; if (!m.has(k)) m.set(k, []); m.get(k).push(o); }
  return [...m].map(([k, list]) => ({ key: k, ...summarize(list) }));
}

// Is this version doing worse than an earlier one? Only with enough tasks on both, and only by a clear margin.
export function compareVersions(curr, prev, min = 8) {
  if (!curr || !prev || curr.tasks < min || prev.tasks < min) return { verdict: 'not enough tasks yet', worse: [] };
  const worse = [];
  if (prev.firstTryRate - curr.firstTryRate >= 15) worse.push(`first-try success fell from ${prev.firstTryRate}% to ${curr.firstTryRate}%`);
  if (prev.mergeRate - curr.mergeRate >= 15) worse.push(`tasks merged fell from ${prev.mergeRate}% to ${curr.mergeRate}%`);
  if (prev.tokensPerMerged && curr.tokensPerMerged > prev.tokensPerMerged * 1.4) worse.push(`tokens per merged task rose from ${prev.tokensPerMerged.toLocaleString()} to ${curr.tokensPerMerged.toLocaleString()}`);
  if (curr.avgInterventions - prev.avgInterventions >= 1) worse.push(`you had to step in more (${prev.avgInterventions} → ${curr.avgInterventions} times per task)`);
  return { verdict: worse.length ? 'worse' : 'fine', worse };
}

// A short, plain report for a retrospective (what the PM of Agent Hub's own project is asked to improve).
export function report(outcomes, crashes = []) {
  const s = summarize(outcomes), lines = [];
  lines.push(`Tasks: ${s.tasks} (${s.merged} merged, ${s.abandoned} not merged). First-try success: ${s.firstTryRate ?? '—'}%. Average fix rounds: ${s.avgFixRounds ?? '—'}.`);
  lines.push(`Tokens per merged task: ${s.tokensPerMerged?.toLocaleString() ?? '—'}. Minutes per merged task: ${s.minutesPerMerged ?? '—'}. Times the boss stepped in per task: ${s.avgInterventions ?? '—'}.`);
  lines.push(`Review issues: ${s.reviewIssues}. Failing test runs: ${s.testFails}. Denied actions: ${s.denials}. Possibly stuck: ${s.stalls}. Stopped by budget: ${s.budgetStops}.`);
  const byModel = groupBy(outcomes, 'model').filter(g => g.tasks >= 2);
  if (byModel.length > 1) lines.push('By model: ' + byModel.map(g => `${g.key} ${g.firstTryRate}% first try, ${g.tokensPerMerged?.toLocaleString() ?? '—'} tokens/merged (${g.tasks} tasks)`).join('; ') + '.');
  const byProject = groupBy(outcomes, 'project').filter(g => g.tasks >= 2);
  if (byProject.length) lines.push('By project: ' + byProject.map(g => `${g.key}: ${g.firstTryRate}% first try (${g.tasks} tasks)`).join('; ') + '.');
  const hard = outcomes.filter(o => !o.firstTry).sort((a, b) => (b.fixRounds + b.reviewIssues + b.testFails) - (a.fixRounds + a.reviewIssues + a.testFails)).slice(0, 5);
  if (hard.length) lines.push('Hardest tasks: ' + hard.map(o => `${o.project}/${o.branch} (${o.fixRounds} fix rounds, ${o.reviewIssues} review issues, ${o.testFails} failing test runs${o.merged ? '' : ', not merged'})`).join('; ') + '.');
  if (crashes.length) lines.push(`Crashes and errors reported by the app: ${crashes.length}. Most recent: ` + crashes.slice(-3).map(c => `${c.where}: ${String(c.text).split('\n')[0].slice(0, 120)}`).join(' | '));
  return lines.join('\n');
}
