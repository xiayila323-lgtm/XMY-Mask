import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const channel = 'openclaw-weixin';
const storage = 'xmy-principals';
const attachmentLimit = 25 * 1024 * 1024;
const personalFileLimit = 256 * 1024 * 1024;
const textLimit = 64 * 1024;
const textExtensions = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml']);
const opaqueId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');

function validIdentity(identity) {
  return identity?.channelId === channel &&
    [identity.accountId, identity.fromUserId, identity.sessionKey, identity.principalId].every(value =>
      typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value));
}

function validMemoryOwner(identity) {
  return identity?.channelId === channel &&
    [identity.accountId, identity.fromUserId, identity.sessionKey].every(value =>
      typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value)) &&
    (identity.principalId === undefined || validIdentity(identity));
}

export function principalFilesDirectory(stateDirectory, principalId) {
  return join(stateDirectory, storage, digest(principalId), 'files');
}

function scopedPath(root, target) {
  const name = relative(root, target);
  if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name) || /[:\u0000]/u.test(name)) {
    throw new Error('Path outside the owned directory');
  }
  return name.split(sep);
}

function ordinaryPath(root, target, finalDirectory = false, create = false) {
  let path = root;
  const segments = scopedPath(root, target);
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const directory = finalDirectory || index < segments.length - 1;
    if (directory && create) {
      try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || relative(path, realpathSync(path)) !== '' ||
        (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error('Expected an ordinary path inside the owned directory');
    }
  }
  return path;
}

function stateRoot(stateDirectory) {
  if (!isAbsolute(stateDirectory) || !lstatSync(stateDirectory).isDirectory()) {
    throw new Error('Expected the private Gateway state directory');
  }
  return realpathSync(stateDirectory);
}

function withDatabase(stateDirectory, work) {
  const state = stateRoot(stateDirectory);
  const directory = ordinaryPath(state, join(state, storage), true, true);
  const filename = join(directory, 'personal.sqlite3');
  for (const sidecar of ['', '-wal', '-shm', '-journal']) {
    try { ordinaryPath(directory, filename + sidecar); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(
      'CREATE TABLE IF NOT EXISTS personal_memory (' +
      'principal_id TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (principal_id, name)) STRICT;' +
      'CREATE TABLE IF NOT EXISTS personal_files (' +
      'principal_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, bytes INTEGER NOT NULL,' +
      ' content_type TEXT, source_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (principal_id, id), UNIQUE (principal_id, source_id)) STRICT;'
    );
    return work(db, state);
  } finally {
    db.close();
  }
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readLimited(root, input, limit = attachmentLimit, prefixBytes = limit) {
  const path = ordinaryPath(root, input);
  const expected = lstatSync(path);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino ||
        relative(path, realpathSync(path)) !== '' || stat.size > limit) throw new Error('File unavailable or too large');
    const data = Buffer.alloc(Math.min(stat.size, prefixBytes));
    let length = 0;
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, length);
      if (!count) throw new Error('File changed during read');
      length += count;
    }
    const finalStat = fstatSync(fd);
    if (finalStat.size !== stat.size || finalStat.mtimeMs !== stat.mtimeMs) throw new Error('File changed during read');
    return data;
  } finally {
    closeSync(fd);
  }
}

export function nativeStagingRoot(state, accountId) {
  // Tencent 2.4.10 stages direct uploads in resolveQuoteMediaSubdir(accountId).
  const cleaned = accountId.trim().toLowerCase().replace(/[^a-z0-9._-]+/gu, '_').replace(/\.\.+/gu, '_');
  const prefix = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned.slice(0, 48) : 'default';
  return join(state, 'media', 'inbound', 'openclaw-weixin-quotes', prefix + '-' + digest(accountId).slice(0, 16));
}

function safeName(input) {
  const leaf = basename(input.replace(/\\/gu, '/')).normalize('NFC');
  let name = Array.from(leaf.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, '_')).slice(0, 120).join('').trim().replace(/[. ]+$/u, '');
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name)) name = '_' + name;
  return name || '附件';
}

function ownedFile(state, principalId, file) {
  if (!opaqueId.test(file.id) || safeName(file.name) !== file.name) throw new Error('Invalid attachment record');
  const directory = principalFilesDirectory(state, principalId);
  const path = ordinaryPath(state, join(directory, file.id, file.name));
  if (lstatSync(path).size !== file.bytes) throw new Error('Attachment size changed');
  return path;
}

export function readInboundAttachment(stateDirectory, identity, attachment, prefixBytes) {
  if (!validMemoryOwner(identity) || typeof attachment?.path !== 'string' || !isAbsolute(attachment.path)) {
    throw new Error('附件来源与当前微信身份不匹配');
  }
  const state = stateRoot(stateDirectory);
  try {
    const staging = ordinaryPath(state, nativeStagingRoot(state, identity.accountId), true);
    return readLimited(staging, attachment.path, attachmentLimit, prefixBytes);
  } catch (error) {
    throw new Error('附件来源不在当前微信账号的暂存区，或文件不可安全读取', { cause: error });
  }
}

export function saveInboundAttachment(stateDirectory, identity, attachment) {
  if (!validIdentity(identity)) throw new Error('附件来源与当前微信身份不匹配');
  const data = readInboundAttachment(stateDirectory, identity, attachment);
  const principalId = identity.principalId;
  const name = safeName(typeof attachment.name === 'string' ? attachment.name : basename(attachment.path));
  const contentType = typeof attachment.contentType === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu.test(attachment.contentType)
    ? attachment.contentType : null;
  const sourceId = typeof attachment.sourceId === 'string' && attachment.sourceId.length > 0 && attachment.sourceId.length <= 512
    ? JSON.stringify([identity.accountId, identity.fromUserId, attachment.sourceId]) : null;
  let fileDirectory;
  let copiedPath;
  try {
    return withDatabase(stateDirectory, (db, state) => transaction(db, () => {
      if (sourceId) {
        const existing = db.prepare('SELECT id, name, bytes, content_type AS contentType FROM personal_files WHERE principal_id = ? AND source_id = ?')
          .get(principalId, sourceId);
        if (existing) {
          ownedFile(state, principalId, existing);
          return existing;
        }
      }
      const usage = db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM personal_files WHERE principal_id = ?')
        .get(principalId);
      if (usage.files >= 200 || usage.bytes + data.length > personalFileLimit) throw new Error('个人附件存储空间不足');

      const id = randomUUID();
      const root = ordinaryPath(state, principalFilesDirectory(state, principalId), true, true);
      const directory = join(root, id);
      mkdirSync(directory, { mode: 0o700 });
      fileDirectory = directory;
      const target = join(fileDirectory, name);
      const fd = openSync(target, 'wx', 0o600);
      copiedPath = target;
      try { writeFileSync(fd, data); } finally { closeSync(fd); }
      db.prepare('INSERT INTO personal_files VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(principalId, id, name, data.length, contentType, sourceId, Date.now());
      return { id, name, bytes: data.length, contentType };
    }));
  } catch (error) {
    if (copiedPath) unlinkSync(copiedPath);
    if (fileDirectory) rmdirSync(fileDirectory);
    throw error;
  }
}

const parcel = result => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
const denied = () => ({ status: 'denied', message: '当前微信会话无法执行这项操作。' });
const unavailable = () => ({ status: 'unavailable', message: '操作暂未完成，请稍后再试。' });
const notFound = () => ({ status: 'not_found', message: '你的个人空间中没有这项记录。' });

function exactArgs(args, actions) {
  const keys = Object.hasOwn(actions, args?.action) ? actions[args.action] : undefined;
  return keys && keys.every(key => Object.hasOwn(args, key)) &&
    Object.keys(args).length === keys.length + 1;
}

const memoryActions = { list: [], get: ['key'], save: ['key', 'text'], delete: ['key'] };
const fileActions = { list: [], read: ['id'], send: ['id'] };

function memoryOperation(state, principalId, assertCurrent, args) {
  if (!exactArgs(args, memoryActions)) return denied();
  return withDatabase(state, db => {
    if (args.action === 'list') {
      return { status: 'ok', memories: db.prepare('SELECT name AS key, updated_at AS updatedAt FROM personal_memory WHERE principal_id = ? ORDER BY updated_at DESC, name LIMIT 100').all(principalId) };
    }
    if (typeof args.key !== 'string' || !args.key.trim() || args.key.length > 100) return denied();
    const name = args.key.trim().normalize('NFC');
    const existing = db.prepare('SELECT name AS key, text, updated_at AS updatedAt FROM personal_memory WHERE principal_id = ? AND name = ?');
    if (args.action === 'get') {
      const memory = existing.get(principalId, name);
      return memory ? { status: 'ok', memory } : notFound();
    }
    if (args.action === 'delete') {
      return transaction(db, () => {
        assertCurrent();
        const result = db.prepare('DELETE FROM personal_memory WHERE principal_id = ? AND name = ?').run(principalId, name);
        return result.changes ? { status: 'deleted' } : notFound();
      });
    }
    if (typeof args.text !== 'string' || !args.text.trim() || Buffer.byteLength(args.text) > 8192) return denied();
    return transaction(db, () => {
      assertCurrent();
      if (!existing.get(principalId, name) &&
          db.prepare('SELECT COUNT(*) AS count FROM personal_memory WHERE principal_id = ?').get(principalId).count >= 500) {
        return { status: 'limit_reached', message: '个人记忆已满，请先删除不再需要的记录。' };
      }
      db.prepare('INSERT INTO personal_memory VALUES (?, ?, ?, ?) ON CONFLICT (principal_id, name) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at')
        .run(principalId, name, args.text, Date.now());
      return { status: 'saved', key: name };
    });
  });
}

function trustedContext(identity, context) {
  return validMemoryOwner(identity) && context?.agentId === 'mask' && context.messageChannel === channel &&
    context.agentAccountId === identity.accountId && context.requesterSenderId === identity.fromUserId &&
    context.sessionKey === identity.sessionKey && typeof context.assertInvocationCurrent === 'function';
}

export function trustedDelivery(identity, context) {
  const route = context.deliveryContext;
  return route?.channel === channel && route.accountId === identity.accountId &&
    route.to === identity.fromUserId && typeof context.delivery?.send === 'function';
}

async function fileOperation(stateDirectory, identity, context, args) {
  if (!exactArgs(args, fileActions) ||
      (args.action !== 'list' && (typeof args.id !== 'string' || !opaqueId.test(args.id)))) return denied();
  if (args.action === 'list') {
    return withDatabase(stateDirectory, db => ({
      status: 'ok',
      files: db.prepare('SELECT id, name, bytes, content_type AS contentType, created_at AS createdAt FROM personal_files WHERE principal_id = ? ORDER BY created_at DESC, id LIMIT 100')
        .all(identity.principalId),
    }));
  }
  const file = withDatabase(stateDirectory, db =>
    db.prepare('SELECT id, name, bytes, content_type AS contentType FROM personal_files WHERE principal_id = ? AND id = ?')
      .get(identity.principalId, args.id));
  if (!file) return notFound();
  const state = stateRoot(stateDirectory);
  const path = ownedFile(state, identity.principalId, file);
  if (args.action === 'read') {
    if (file.bytes > textLimit || !(file.contentType?.startsWith('text/') || textExtensions.has(extname(file.name).toLowerCase()))) {
      return { status: 'unsupported', message: '这里可以读取较小的 UTF-8 文本文件，也可以把原文件发回给你。' };
    }
    const raw = readLimited(state, path, textLimit);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { text = null; }
    if (text === null || text.includes('\u0000')) {
      return { status: 'unsupported', message: '这个文件无法按 UTF-8 文本读取，也可以把原文件发回给你。' };
    }
    return { status: 'ok', id: file.id, name: file.name, text };
  }
  if (!trustedDelivery(identity, context)) return denied();
  context.assertInvocationCurrent();
  await context.delivery.send({ mediaUrl: path });
  return { status: 'submitted', id: file.id, name: file.name };
}

export function createPersonalTools(stateDirectory, identity, context) {
  if (!trustedContext(identity, context)) return [];
  function tool(name, label, description, actions, properties, operation) {
    return {
      name, label, description,
      parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: { action: { type: 'string', enum: Object.keys(actions) }, ...properties },
      },
      async execute(_callId, args) {
        try {
          if (!trustedContext(identity, context)) return parcel(denied());
          context.assertInvocationCurrent();
        } catch {
          return parcel(denied());
        }
        try { return parcel(await operation(args)); } catch { return parcel(unavailable()); }
      },
    };
  }
  const owner = identity.principalId ?? identity.storageKey ?? identity.sessionKey;
  const memory = tool('xmy_mask_memory', '我的个人记忆',
    '列出、读取、保存或删除当前微信使用者的个人记忆。只在用户明确要求时保存或删除。get/delete 需要 key，save 需要 key 和 text。',
    memoryActions, { key: { type: 'string' }, text: { type: 'string' } },
    args => identity.storageKey?.startsWith('pending:')
      ? { status: 'pending', message: '工作台正在确认绑定，个人记忆暂未读写。' }
      : memoryOperation(stateDirectory, owner, () => context.assertInvocationCurrent(), args));
  if (!identity.principalId) return [memory];
  const files = tool('xmy_mask_files', '我的微信附件',
    '查看当前主理人上传的附件。先用 list 取得文件 ID，再用 read 读取文本，或用 send 将原文件发回当前微信会话。',
    fileActions, { id: { type: 'string' } }, args => fileOperation(stateDirectory, identity, context, args));
  return [memory, files];
}
