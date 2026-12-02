import fs from 'node:fs';
import path from 'node:path';
import type { CoachEvent } from './sources/types.js';

/** Append-only JSONL per session. Every line carries receivedAt (ms epoch, this server's clock). */
export function openSessionLog(dataDir: string, meetingUuid: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const safe = meetingUuid.replace(/[^a-zA-Z0-9_-]/g, '_');
  const file = path.join(dataDir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${safe}.jsonl`);
  const stream = fs.createWriteStream(file, { flags: 'a' });
  let closed = false;
  stream.on('error', (err) => console.error('session log error', err.message));
  return {
    file,
    write(e: CoachEvent | Record<string, unknown>) {
      if (closed) return; // an event landing as the call ends must not crash the process
      stream.write(JSON.stringify({ receivedAt: Date.now(), ...e }) + '\n');
    },
    /** Resolves once everything written so far is on disk. */
    close(): Promise<void> {
      closed = true;
      return new Promise((resolve) => stream.end(() => resolve()));
    },
  };
}
