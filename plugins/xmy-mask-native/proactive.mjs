import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { principalFilesDirectory } from './personal-data.mjs';

const actions = new Set(['reminder', 'followup', 'completion', 'recommendation', 'advice']);
const defaultSettings = Object.freeze({
  enabled: false, pauseUntil: null, timeZone: 'Asia/Shanghai', quietStart: '21:00', quietEnd: '08:00',
  maxPerDay: 2, minIntervalMinutes: 30,
});
const hour = 3_600_000;
const day = 24 * hour;
const permitLifetime = 30_000;
const hash = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const identifier = (value) => typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value);
export const skippedDelivery = Symbol('No notification was attempted');

function localClock(now, timeZone) {
  const pieces = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const fields = Object.fromEntries(pieces.map(({ type, value }) => [type, value]));
  return { date: fields.year + fields.month + fields.day, time: fields.hour + ':' + fields.minute };
}

function quietAt(time, start, end) {
  if (!start || !end) return false;
  return start < end ? time >= start && time < end : time >= start || time < end;
}

function validateSettings(settings) {
  if (Object.keys(settings).some(key => !Object.hasOwn(defaultSettings, key)) || typeof settings.enabled !== 'boolean' ||
    (settings.pauseUntil !== null && !Number.isSafeInteger(settings.pauseUntil)) ||
    typeof settings.timeZone !== 'string' || !settings.timeZone ||
    !Number.isInteger(settings.maxPerDay) || settings.maxPerDay < 1 || settings.maxPerDay > 50 ||
    !Number.isInteger(settings.minIntervalMinutes) || settings.minIntervalMinutes < 0 || settings.minIntervalMinutes > 1440) {
    throw new Error('Invalid proactive preferences');
  }
  localClock(0, settings.timeZone);
  const validTime = (value) => typeof value === 'string' && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(value);
  if (!(settings.quietStart === null && settings.quietEnd === null) &&
    !(validTime(settings.quietStart) && validTime(settings.quietEnd) && settings.quietStart !== settings.quietEnd)) {
    throw new Error('Quiet time requires two different local times');
  }
}

function contained(root, candidate) {
  const key = relative(root, candidate);
  return Boolean(key) && !isAbsolute(key) && key !== '..' && !key.startsWith('../') && !key.startsWith('..\\');
}

function artifactVersion(workspace, filename, requireOwnedFile) {
  const name = resolve(workspace, filename);
  if (isAbsolute(filename) || !contained(workspace, name) || (requireOwnedFile && /[:\u0000]/u.test(filename))) {
    throw new Error('Artifact must be inside the personal workspace');
  }
  try {
    const file = lstatSync(name);
    if (!file.isFile() || !file.size) return null;
    const canonical = realpathSync(name);
    if (!contained(workspace, canonical) || (requireOwnedFile && (file.nlink !== 1 || relative(name, canonical)))) return null;
    return file.size + '/' + file.mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function ordinaryDirectory(directory) {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory))) {
    throw new Error('Expected an ordinary Mask state directory');
  }
  return directory;
}

function stateRoot(stateDirectory) {
  if (!isAbsolute(stateDirectory) || !lstatSync(stateDirectory).isDirectory()) {
    throw new Error('Expected the private Gateway state directory');
  }
  return realpathSync(stateDirectory);
}

function checkedDatabaseFile(directory) {
  for (const name of ['proactive.sqlite', 'proactive.sqlite-wal', 'proactive.sqlite-shm', 'proactive.sqlite-journal']) {
    const file = lstatSync(join(directory, name), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('Expected an ordinary Mask proactive database file');
  }
  return join(directory, 'proactive.sqlite');
}

function permitDigest(binding, contextToken, message) {
  const peer = binding.fromUserId ?? binding.peerId;
  const scope = [binding.principalId, binding.accountId, peer, binding.bindingVersion, binding.sessionKey, contextToken];
  if (!scope.every(identifier) || typeof message !== 'string' || !message.trim() || message.length > 4000) {
    throw new Error('A reminder needs an authenticated text delivery scope');
  }
  return hash([...scope, message]);
}

function checkSharedReminderPermit(stateDirectory, { binding, contextToken, message }, consume) {
  let db;
  try {
    const proof = permitDigest(binding, contextToken, message);
    const directory = join(stateRoot(stateDirectory), 'proactive');
    if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync(directory))) return false;
    const filename = checkedDatabaseFile(directory);
    if (!lstatSync(filename).isFile()) return false;
    db = new DatabaseSync(filename);
    db.exec('PRAGMA busy_timeout=3000');
    const match = `
      FROM reminder_permits AS permit WHERE proof=? AND expires>?
      AND EXISTS (SELECT 1 FROM notifications WHERE owner=permit.owner AND id=permit.notification AND status='sending')
    `;
    return consume ? db.prepare('DELETE ' + match).run(proof, Date.now()).changes === 1 :
      Boolean(db.prepare('SELECT 1 ' + match).get(proof, Date.now()));
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

export function hasSharedReminderPermit(stateDirectory, delivery) {
  return checkSharedReminderPermit(stateDirectory, delivery, false);
}

export function consumeSharedReminderPermit(stateDirectory, delivery) {
  return checkSharedReminderPermit(stateDirectory, delivery, true);
}

export function openSharedProactive(stateDirectory, settings, binding) {
  if (!identifier(binding?.principalId) || !identifier(binding.bindingVersion)) {
    throw new Error('A verified principal and binding version are required');
  }
  const state = stateRoot(stateDirectory);
  const directory = join(state, 'proactive');
  if (settings?.directory !== directory) throw new Error('Expected a dedicated Mask proactive directory');
  checkedDatabaseFile(ordinaryDirectory(directory));
  const workspace = principalFilesDirectory(state, binding.principalId);
  const principal = dirname(workspace);
  for (const folder of [dirname(principal), principal, workspace]) ordinaryDirectory(folder);
  return openProactive(directory, binding, workspace);
}

function ownerKey(binding) {
  const peer = binding.peerId ?? binding.fromUserId;
  if (!binding.accountId || !peer) throw new Error('A verified direct binding is required');
  if (!Object.hasOwn(binding, 'bindingVersion')) return hash([binding.accountId, peer]);
  if (!identifier(binding.principalId) || !identifier(binding.bindingVersion)) {
    throw new Error('A verified principal and binding version are required');
  }
  return hash([binding.principalId, binding.accountId, peer, binding.bindingVersion]);
}

// A service tick must not create workspaces or open a store per idle account.
// claim() still rechecks the due time, preferences and ownership transactionally.
export function dueReminderOwners(state, now) {
  const directory = join(stateRoot(state), 'proactive');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || relative(directory, realpathSync(directory))) return;
  const filename = checkedDatabaseFile(directory);
  if (!lstatSync(filename, { throwIfNoEntry: false })) return;
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT DISTINCT owner FROM notifications
      WHERE (status='pending' AND due<=?) OR (status='sending' AND claimed<=?)`).all(now, now - hour);
    const due = new Set(rows.map(row => row.owner));
    if (due.size) return binding => due.has(ownerKey(binding));
  } finally {
    db.close();
  }
}

export function openProactive(directory, binding, workspace) {
  if (!binding?.peerId) throw new Error('A verified direct binding is required');
  const owner = ownerKey(binding);
  const shared = Object.hasOwn(binding, 'bindingVersion');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const home = realpathSync(workspace);
  const db = new DatabaseSync(join(directory, 'proactive.sqlite'));
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS preferences (owner TEXT PRIMARY KEY, options TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS notifications (
        owner TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, due INTEGER NOT NULL, expires INTEGER NOT NULL,
        text TEXT NOT NULL, basis TEXT NOT NULL, artifact TEXT, version TEXT, claimed INTEGER,
        status TEXT NOT NULL DEFAULT 'pending', receipt TEXT, PRIMARY KEY (owner,id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notification_due ON notifications(owner,status,due);
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  if (shared) {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS reminder_permits (
        proof TEXT PRIMARY KEY, owner TEXT NOT NULL, notification TEXT NOT NULL, expires INTEGER NOT NULL
      ) STRICT`);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  const prefs = () => {
    const row = db.prepare('SELECT options FROM preferences WHERE owner=?').get(owner);
    return row ? { ...defaultSettings, ...JSON.parse(row.options) } : { ...defaultSettings };
  };
  const single = (id) => db.prepare('SELECT id, kind, due, status FROM notifications WHERE owner=? AND id=?').get(owner, id);

  function transact(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function claim(now, hasContext) {
    const settings = prefs();
    if (!settings.enabled) return { status: 'disabled' };
    if (settings.pauseUntil && now < settings.pauseUntil) return { status: 'paused' };
    const local = localClock(now, settings.timeZone);
    if (quietAt(local.time, settings.quietStart, settings.quietEnd)) return { status: 'quiet' };
    db.prepare("UPDATE notifications SET status='unconfirmed' WHERE owner=? AND status='sending' AND claimed<=?").run(owner, now - hour);
    db.prepare("UPDATE notifications SET status='expired' WHERE owner=? AND status='pending' AND expires<=?").run(owner, now);

    const ready = db.prepare("SELECT * FROM notifications WHERE owner=? AND status='pending' AND due<=? ORDER BY due,id").iterate(owner, now);
    let selected;
    for (const item of ready) {
      if (item.artifact) {
        const version = artifactVersion(home, item.artifact, shared);
        if (!version || version === item.version) continue;
      }
      selected = item;
      break;
    }
    if (!selected) return { status: 'idle' };
    if (db.prepare("SELECT 1 FROM notifications WHERE owner=? AND status='sending'").get(owner)) return { status: 'busy' };
    const recent = db.prepare('SELECT claimed FROM notifications WHERE owner=? AND claimed>? ORDER BY claimed DESC').all(owner, now - 2 * day);
    if (recent[0]?.claimed + settings.minIntervalMinutes * 60_000 > now ||
      recent.filter(item => localClock(item.claimed, settings.timeZone).date === local.date).length >= settings.maxPerDay) {
      return { status: 'frequency' };
    }
    if (!hasContext()) return { status: 'no-context' };
    db.prepare("UPDATE notifications SET status='sending',claimed=? WHERE owner=? AND id=?").run(now, owner, selected.id);
    return { status: 'sending', selected };
  }

  return {
    configure(changes) {
      return transact(() => {
        const settings = { ...prefs(), ...changes };
        validateSettings(settings);
        db.prepare('INSERT INTO preferences VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET options=excluded.options')
          .run(owner, JSON.stringify(settings));
        return settings;
      });
    },
    add({ kind, dueAt, text, basis, artifact }, now = Date.now()) {
      if (!actions.has(kind) || !Number.isSafeInteger(dueAt) || dueAt < now - day || dueAt > now + 180 * day ||
        typeof text !== 'string' || !text.trim() || text.length > 1200 ||
        typeof basis !== 'string' || !basis.trim() || basis.length > 500 ||
        (kind === 'completion' ? typeof artifact !== 'string' || !artifact.trim() || artifact.length > 320 : artifact != null)) {
        throw new Error('A notification needs a date, an explicit basis and an appropriate deliverable');
      }
      const id = hash([owner, kind, dueAt, text.trim(), basis.trim(), artifact ?? null]);
      const version = artifact ? artifactVersion(home, artifact, shared) : null;
      db.prepare('INSERT OR IGNORE INTO notifications (owner,id,kind,due,expires,text,basis,artifact,version) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(owner, id, kind, dueAt, dueAt + 7 * day, text.trim(), basis.trim(), artifact ?? null, version);
      return { ...single(id), enabled: prefs().enabled };
    },
    cancel(id) {
      return db.prepare("UPDATE notifications SET status='cancelled' WHERE owner=? AND id=? AND status='pending'").run(owner,id).changes === 1;
    },
    status() {
      return {
        preferences: prefs(),
        events: db.prepare('SELECT id,kind,due,status,text,basis FROM notifications WHERE owner=? ORDER BY due DESC,id LIMIT 40').all(owner),
      };
    },
    issueDeliveryPermit(notification, contextToken, message) {
      if (!shared) throw new Error('A reminder permit requires a shared Mask binding');
      const proof = permitDigest(binding, contextToken, message);
      return transact(() => {
        if (single(notification)?.status !== 'sending') return undefined;
        const now = Date.now();
        db.prepare('DELETE FROM reminder_permits WHERE expires<=?').run(now);
        const issued = db.prepare('INSERT OR IGNORE INTO reminder_permits VALUES (?,?,?,?)').run(proof, owner, notification, now + permitLifetime);
        return issued.changes === 1 ? proof : undefined;
      });
    },
    discardDeliveryPermit(proof) {
      return db.prepare('DELETE FROM reminder_permits WHERE owner=? AND proof=?').run(owner, proof).changes === 1;
    },
    async tick(now, { hasContext, send, check = (work) => work() }) {
      const result = await check(() => transact(() => claim(now, hasContext)));
      const event = result.selected;
      if (!event) return result;
      let acknowledgement;
      try {
        acknowledgement = await send(event);
      } catch {
        acknowledgement = undefined;
      }
      if (acknowledgement === skippedDelivery) {
        db.prepare("UPDATE notifications SET status='pending',claimed=NULL WHERE owner=? AND id=? AND status='sending'")
          .run(owner, event.id);
        return { status: 'no-context', kind: event.kind, artifactVerified: event.kind === 'completion' };
      }
      const messageId = acknowledgement?.messageId;
      const accepted = (typeof messageId === 'string' && messageId.length > 0) || Number.isSafeInteger(messageId);
      const status = accepted ? 'sent' : 'unconfirmed';
      db.prepare("UPDATE notifications SET status=?,receipt=? WHERE owner=? AND id=? AND status='sending'")
        .run(status, accepted ? String(messageId) : null, owner, event.id);
      return { status, id: event.id, kind: event.kind, artifactVerified: event.kind === 'completion' };
    },
    close: () => db.close(),
  };
}
