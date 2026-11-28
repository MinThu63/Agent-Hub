// A stand-in for the Claude Agent SDK's query(), for tests. It never calls Claude. It reads simple directives
// from the messages it gets and behaves like an agent: asks permission through canUseTool, writes files,
// reports token usage, hits a usage limit, and so on.
//   WRITE <path> <text>   create a file (after asking canUseTool('Write'))
//   RUN <command>         ask canUseTool('Bash') for a command (does not run it)
//   SLEEP <ms>            work for a while (stops when aborted)
//   LIMIT                 the Claude usage limit is hit (once per folder) — resets 2s later
//   FAIL <text>           the turn ends with an error result
//   PLAN <json>           (PM) call the propose_plan tool with this JSON and report its answer
//   ACTIONS <json>        (PM) call the propose_actions tool
// A prompt that asks for a ```review block gets an approving review.
import fs from 'node:fs';
import path from 'node:path';

const limitedOnce = new Set();
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); }); });
let n = 0;

export function query({ prompt, options = {} }) {
  const signal = options.abortController?.signal, sid = options.resume || `fake-${process.pid}-${++n}`;
  const tools = Object.fromEntries((options.mcpServers?.hub?.tools || []).map(t => [t.name, t.call]));
  async function* messages() { if (typeof prompt === 'string') yield prompt; else for await (const m of prompt) yield typeof m.message.content === 'string' ? m.message.content : m.message.content.map(b => b.type === 'text' ? b.text : b.type === 'image' ? `[IMAGE ${b.source?.media_type} ${b.source?.data?.length}]` : JSON.stringify(b)).join(' '); }
  const assistant = (text, extra = {}) => ({ type: 'assistant', session_id: sid, parent_tool_use_id: null, message: { id: `msg-${++n}`, role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 20 } }, ...extra });
  const toolUse = (name, input) => ({ type: 'assistant', session_id: sid, parent_tool_use_id: null, message: { id: `msg-${++n}`, role: 'assistant', content: [{ type: 'tool_use', id: `tu-${n}`, name, input }], usage: { input_tokens: 50, output_tokens: 10 } } });
  return (async function* () {
    yield { type: 'system', subtype: 'init', session_id: sid };
    for await (const text of messages()) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const said = [];
      if (/```review/.test(text)) {
        yield assistant('Looks good.\n```review\n{"verdict":"approve","summary":"Does what the task asked.","comments":[]}\n```');
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sid }; return;
      }
      for (const line of text.split('\n')) {
        const [cmd, ...rest] = line.trim().replace(/^\[[^\]]*\]\s*/, '').split(' '); const arg = rest.join(' '); // a leading tag like "[from the boss's phone]" is ignored
        if (cmd === 'WRITE') {
          const [file, ...body] = rest; yield toolUse('Write', { file_path: file, content: body.join(' ') });
          const ok = options.permissionMode === 'acceptEdits' ? { behavior: 'allow' } : await options.canUseTool('Write', { file_path: file, content: body.join(' ') }, { signal });
          if (ok.behavior === 'allow') { fs.mkdirSync(path.dirname(path.join(options.cwd, file)), { recursive: true }); fs.writeFileSync(path.join(options.cwd, file), body.join(' ') + '\n'); said.push(`wrote ${file}`); }
          else said.push(`could not write ${file}: ${ok.message}`);
        } else if (cmd === 'RUN') {
          yield toolUse('Bash', { command: arg });
          const ok = await options.canUseTool('Bash', { command: arg }, { signal });
          said.push(`${ok.behavior === 'allow' ? 'ran' : 'was not allowed to run'} ${arg}`);
        } else if (cmd === 'SLEEP') { await sleep(Number(arg) || 1000, signal); said.push('worked a while'); }
        else if (cmd === 'LIMIT' && !limitedOnce.has(options.cwd)) {
          limitedOnce.add(options.cwd);
          yield { type: 'rate_limit_event', session_id: sid, rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 2, rateLimitType: 'five_hour', utilization: 1 } };
          return;
        } else if (cmd === 'FAIL') { yield { type: 'result', subtype: 'error_during_execution', is_error: true, result: arg, session_id: sid }; said.length = 0; said.push('__failed'); break; }
        else if (cmd === 'LESSON' && tools.save_lesson) { const r = await tools.save_lesson({ text: arg }); said.push(`${r.isError ? 'TOOL ERROR' : 'TOOL OK'}: ${r.content[0].text}`); }
        else if (cmd === 'SHOW_INSTRUCTIONS') said.push('INSTRUCTIONS: ' + String(options.systemPrompt?.append || 'none').replace(/\n/g, ' | '));
        else if (cmd === 'SEE_IMAGES') said.push('SAW ' + ((text.match(/\[IMAGE [^\]]+\]/g) || []).join(', ') || 'no images'));
        else if ((cmd === 'PLAN' || cmd === 'ACTIONS') && tools[cmd === 'PLAN' ? 'propose_plan' : 'propose_actions']) {
          yield toolUse(cmd === 'PLAN' ? 'mcp__hub__propose_plan' : 'mcp__hub__propose_actions', {});
          const r = await tools[cmd === 'PLAN' ? 'propose_plan' : 'propose_actions'](JSON.parse(arg));
          said.push(`${r.isError ? 'TOOL ERROR' : 'TOOL OK'}: ${r.content[0].text}`);
        }
      }
      if (said[0] === '__failed') continue;
      yield assistant(said.length ? `Done: ${said.join('; ')}.` : 'Nothing to do.');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: sid };
    }
  })();
}
