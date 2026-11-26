// Telling problems apart, so the app reacts correctly: a usage limit pauses work until it resets,
// a sign-in problem needs the user, a network blip is retried, and none of them ever counts as "finished".

// Structured error codes from the Claude Agent SDK (SDKAssistantMessage.error) mapped to our kinds.
const SDK_KIND = {
  rate_limit: 'limit', billing_error: 'limit', overloaded: 'network', server_error: 'network',
  authentication_failed: 'auth', oauth_org_not_allowed: 'auth', account_on_hold: 'auth', verification_required: 'auth', cloud_credential_error: 'auth',
};
export function kindOfSdkError(code) { return SDK_KIND[code] || (code ? 'other' : ''); }

// Fallback when only text is available (older engines, or errors thrown before any structured message).
export function classifyError(msg) {
  const t = String(msg || '');
  if (/hit your .{0,30}limit|usage limit|limit reached|limit will reset|resets? (at |in )?\d|out of (extra )?usage|5-hour limit|weekly limit/i.test(t)) return 'limit';
  if (/rate.?limit|\b429\b|overloaded|\b529\b|too many requests/i.test(t)) return 'network'; // short-lived: retry soon
  if (/\b401\b|unauthori[sz]ed|invalid api key|authentication|not logged in|\/login|oauth/i.test(t)) return 'auth';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|fetch failed|\b50[0234]\b|socket hang up/i.test(t)) return 'network';
  return 'other';
}

// From an SDK rate_limit_event: is work blocked, and until when (ms since epoch)?
export function limitFromEvent(info) {
  if (!info || typeof info !== 'object') return null;
  const resetsAt = toMs(info.resetsAt);
  return { blocked: info.status === 'rejected', warning: info.status === 'allowed_warning', resetsAt, type: info.rateLimitType || '', utilization: typeof info.utilization === 'number' ? info.utilization : null };
}
// resetsAt may be seconds or milliseconds since the epoch.
export const toMs = v => { const n = Number(v); if (!n) return 0; return n < 1e12 ? n * 1000 : n; };

// "resets 7:50pm (Asia/Singapore)" in a message: the reset time, if we can read it; otherwise a safe default.
export function resetFromText(text, now = Date.now()) {
  const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(String(text || ''));
  if (!m) return now + 60 * 60 * 1000; // unknown: look again in an hour
  let h = Number(m[1]) % 12; const min = Number(m[2] || 0);
  if (/pm/i.test(m[3] || '')) h += 12; else if (!m[3]) h = Number(m[1]);
  const d = new Date(now); d.setHours(h, min, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// Retry delay for short-lived trouble (network, overloaded): 20s, 40s, 80s.
export const retryDelay = n => 20000 * 2 ** Math.max(0, n - 1);
