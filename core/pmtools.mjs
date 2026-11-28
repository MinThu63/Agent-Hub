// The PM's own tools. Plans and actions are proposed by calling these (not by writing JSON into the chat),
// so every proposal is checked the moment it is made and the PM is told exactly what to fix.
import { z } from 'zod';

const task = z.object({
  id: z.string().describe('Short id, e.g. t1'),
  branch: z.string().describe('New branch name for this task, e.g. feat/login'),
  title: z.string().describe('A few words for the boss'),
  prompt: z.string().describe('Complete, self-contained instructions for the worker: what to build, which files it may create or change, and that it must not touch other files'),
  files: z.array(z.string()).optional().describe('Files this task will create or change'),
  after: z.array(z.string()).optional().describe('Ids of tasks that must be merged before this one starts (real dependencies only)'),
  role: z.enum(['builder', 'qa']).optional().describe('builder (default) writes the code; qa writes tests only, from the same spec, and may not change other files'),
  model: z.enum(['sonnet', 'opus', 'haiku']).optional().describe('Leave out for the project default. opus only for hard, cross-cutting work'),
});
const action = z.object({
  do: z.enum(['merge', 'tell', 'stop', 'review', 'resume', 'resolve']),
  branch: z.string(),
  text: z.string().optional().describe('For tell (required) and resume (optional): the message to the worker'),
  why: z.string().optional().describe('One short reason, shown to the boss'),
});

// fns: { proposePlan(d) -> {text,isError}, proposeActions(d) -> {text,isError}, status() -> string }
export function pmTools(fns) {
  return [
    { name: 'propose_plan', description: 'Propose a plan of worker tasks. The boss approves it in the app; nothing starts before that. If the result lists problems, fix them and call again.',
      schema: { summary: z.string(), output: z.string().describe('What the finished result is and where the boss will find it'), tasks: z.array(task).min(1).max(8) },
      handler: d => fns.proposePlan(d) },
    { name: 'propose_actions', description: 'Propose actions on existing worker branches (merge, tell, stop, review, resume, resolve). The boss approves them in the app.',
      schema: { actions: z.array(action).min(1).max(10) },
      handler: d => fns.proposeActions(d) },
    { name: 'save_lesson', description: 'Save one short lesson for next time (what to do differently), after something went wrong or the boss corrected you. It is given to you and to every worker from now on; the boss can edit or delete it.',
      schema: { text: z.string().min(8).max(300).describe('One specific, actionable sentence, e.g. "Run npm ci before the tests in this project; they fail without it."'), scope: z.enum(['project', 'all']).optional().describe('"all" only if it is true for every project') },
      handler: d => fns.saveLesson ? fns.saveLesson(d.text, d.scope) : { text: 'Lessons are not available.', isError: true } },
    { name: 'get_status', description: 'The live status of every worker, review, merge gate and the merge queue. The same block is attached to every message; call this to refresh it.',
      schema: {},
      handler: async () => ({ text: await fns.status() }) },
  ];
}
export const PM_TOOL_NAMES = ['mcp__hub__propose_plan', 'mcp__hub__propose_actions', 'mcp__hub__save_lesson', 'mcp__hub__get_status'];
