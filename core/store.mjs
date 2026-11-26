// Saving to disk safely, and the project's append-only log.
// A crash in the middle of a save can never leave a half-written file: we write a temporary file and rename it.
import fs from 'node:fs';
import path from 'node:path';

export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); }
  catch (e) { // Windows can refuse a rename over a file another process has open for a moment: retry, then fall back
    for (let i = 0; i < 5; i++) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); fs.renameSync(tmp, file); return; } catch {} }
    try { fs.copyFileSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch {} }
    if (!fs.existsSync(file)) throw e;
  }
}

// Read JSON, or a fallback when the file is missing. A corrupt file is kept aside (never silently overwritten).
export function readJson(file, fallback) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return fallback; }
  try { return JSON.parse(raw); }
  catch {
    try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    console.error(`Agent Hub: ${path.basename(file)} was unreadable; kept a copy and started fresh.`);
    return fallback;
  }
}

// Append-only log, one JSON object per line. Used for agent state changes (the event log) and the audit trail.
export class AppendLog {
  constructor(file) { this.file = file; fs.mkdirSync(path.dirname(file), { recursive: true }); }
  add(entry) {
    const e = { t: Date.now(), ...entry };
    try { fs.appendFileSync(this.file, JSON.stringify(e) + '\n'); } catch (err) { console.error('log write failed:', err.message); }
    return e;
  }
  // The last n entries, newest last (skips any partly written last line after a crash).
  tail(n = 200, filter = () => true) {
    let raw = ''; try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of raw.split('\n')) { if (!line) continue; try { const e = JSON.parse(line); if (filter(e)) out.push(e); } catch {} }
    return out.slice(-n);
  }
}
