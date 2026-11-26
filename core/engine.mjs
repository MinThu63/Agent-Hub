// The Claude engine. Normally the Claude Agent SDK; tests set AGENT_HUB_ENGINE to a fake engine module
// with the same query() shape, so whole flows can be tested without using any of your Claude allowance.
import { pathToFileURL } from 'node:url';

const fake = process.env.AGENT_HUB_ENGINE;
const sdk = fake ? null : await import('@anthropic-ai/claude-agent-sdk');
const mod = fake ? await import(pathToFileURL(fake).href) : sdk;

export const query = mod.query;
export const isFake = !!fake;

// In-process tools for an agent (used by the PM: propose_plan, propose_actions, get_status).
// tools: [{ name, description, schema (zod shape), handler(args) -> { text, isError } }]
export function toolServer(name, tools) {
  const wrap = t => async args => {
    try { const r = await t.handler(args || {}); return { content: [{ type: 'text', text: r.text }], isError: !!r.isError }; }
    catch (e) { return { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true }; }
  };
  if (!sdk) return { type: 'fake', name, tools: tools.map(t => ({ name: t.name, call: wrap(t) })) };
  return sdk.createSdkMcpServer({ name, version: '1.0.0', tools: tools.map(t => sdk.tool(t.name, t.description, t.schema, wrap(t))) });
}
