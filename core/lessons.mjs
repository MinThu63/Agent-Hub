// Lessons: short, plain notes that make the next task go better ("tests here need npm ci first", "the boss wants the
// look approved before the rest is built"). Kept per project and across all projects, visible and editable by the boss
// in Settings, and given to the PM and the workers with every task. The PM adds them through its save_lesson tool
// when something went wrong or the boss corrected it; the boss can add, change or delete any of them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomic, readJson } from './store.mjs';

const MAX = 40, MAX_LEN = 300;
export class Lessons {
  constructor(file) { this.file = file; this.list = readJson(file, []); if (!Array.isArray(this.list)) this.list = []; }
  save() { writeAtomic(this.file, JSON.stringify(this.list, null, 1)); }
  add(text, source = 'pm') {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
    if (t.length < 8) throw new Error('A lesson needs a few words.');
    const dup = this.list.find(l => l.text.toLowerCase() === t.toLowerCase()); if (dup) { dup.at = Date.now(); this.save(); return dup; }
    const l = { id: crypto.randomBytes(4).toString('hex'), text: t, source, at: Date.now() };
    this.list.push(l); if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX); this.save(); return l;
  }
  edit(id, text) { const l = this.list.find(x => x.id === id); if (!l) throw new Error('That lesson is gone.'); l.text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN); l.at = Date.now(); l.source = 'boss'; this.save(); }
  remove(id) { this.list = this.list.filter(x => x.id !== id); this.save(); }
}
// The lessons as a block for an agent's instructions (newest first, kept short).
export function lessonsText(project, global, budget = 2000) {
  const pick = (list, room) => { const out = []; let n = 0; for (const l of [...list].sort((a, b) => b.at - a.at)) { if (n + l.text.length > room) break; out.push('- ' + l.text); n += l.text.length + 3; } return out; };
  const p = pick(project?.list || [], budget * .65), g = pick(global?.list || [], budget * .35);
  if (!p.length && !g.length) return '';
  return ['Lessons learned from earlier work (follow them unless the task says otherwise):', ...(p.length ? ['In this project:', ...p] : []), ...(g.length ? ['In all projects:', ...g] : [])].join('\n');
}
export const globalLessonsFile = dataDir => path.join(dataDir, 'lessons-global.json');
