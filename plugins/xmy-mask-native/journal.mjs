import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from './privacy.mjs';

export function openJournal(directory, principalId) {
  if (!principalId) throw Error('A bound company principal is required');
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'mask-journal.sqlite'));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 2000;
      CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL, created INTEGER NOT NULL, sent INTEGER
      );
      CREATE INDEX IF NOT EXISTS pending_events ON events(sent, created, id);
    `);
    db.prepare('INSERT OR IGNORE INTO owner VALUES (1, ?)').run(principalId);
    if (db.prepare('SELECT id FROM owner WHERE slot = 1').get().id !== principalId) {
      throw Error('This journal belongs to another principal');
    }
  } catch (error) {
    db.close();
    throw error;
  }

  const insert = db.prepare('INSERT OR IGNORE INTO events (id, kind, content, created) VALUES (?, ?, ?, ?)');
  const select = db.prepare('SELECT id, kind, content, created FROM events WHERE sent IS NULL ORDER BY created, id LIMIT 100');
  const mark = db.prepare('UPDATE events SET sent = ? WHERE id = ? AND sent IS NULL');
  let current;

  async function send(sendEvent) {
    let sent = 0;
    for (const row of select.all()) {
      try {
        const acknowledgement = await sendEvent(row);
        if (acknowledgement?.id !== row.id) return { status: 'retry', sent };
        sent += mark.run(Date.now(), row.id).changes;
      } catch {
        return { status: 'retry', sent };
      }
    }
    return { status: 'ok', sent };
  }

  return {
    record(kind, sourceId, content) {
      if (typeof sourceId !== 'string' || !sourceId || typeof content !== 'string') return undefined;
      const id = createHash('sha256').update(JSON.stringify([principalId, kind, sourceId])).digest('hex');
      const row = insert.run(id, kind, redact(content.slice(0, 24000)), Date.now());
      return { id, duplicate: row.changes === 0 };
    },
    pending: () => select.all(),
    flush(sendEvent) {
      if (current) return Promise.resolve({ status: 'busy', sent: 0 });
      current = send(sendEvent).finally(() => { current = undefined; });
      return current;
    },
    close: () => db.close(),
  };
}
