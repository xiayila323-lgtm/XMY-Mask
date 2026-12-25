import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { redactDiagnostic } from './output.mjs';
import { isMobileBind, isUnbind } from './qr-http.mjs';

const digest = (...ids) => createHash('sha256').update(JSON.stringify(ids)).digest('hex');
const robot = id => id.length <= 128 ? id : 'wx:' + digest(id);
const backoff = [1000, 3000, 10_000, 30_000, 60_000];
const active = row => row?.status === 'pending' || row?.status === 'bound';
const detached = owner => 'unlinked:' + digest(owner.sessionKey, owner.savedAt);
const bytes = value => Buffer.byteLength(value, 'utf8');
const labels = new Map([['[图片]', 'image'], ['[视频]', 'video'], ['[语音]', 'voice'], ['[文件]', 'file']]);

// OpenClaw separates uncached input and cache reads/writes in normalized usage.
function replyUsage(usage) {
  if (!usage || usage.usageReport?.state === 'unavailable') return;
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
  const prompt = input + cacheRead + cacheWrite;
  const total = usage.total ?? prompt + output;
  if (![input, output, cacheRead, cacheWrite, prompt].every(n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff) ||
      total !== prompt + output) return;
  return { input_tokens: prompt, output_tokens: output, total_tokens: total };
}

// Tencent normally shares its run ID with OpenClaw. With progress disabled
// only the sender knows it. In both cases match the exact rendered reply.
export function createWorkbenchReplies(workbench, renderWechatText) {
  const pending = new Map();
  const turnKey = (session, id) => id ? digest('turn', session, id) : session;
  const receipt = (account, peer, id, content) => digest('sent', account, peer, id, content);
  const render = text => Promise.resolve().then(() => renderWechatText(text)).then(value => digest(value)).catch(() => undefined);
  const balanceKey = (owner, sessionId) =>
    digest('balance', owner.sessionKey, sessionId, owner.savedAt, owner.storageKey);
  function keep(key, row) {
    pending.delete(key);
    if (pending.size >= 1024) pending.delete(pending.keys().next().value);
    pending.set(key, row);
  }
  return {
    // A direct lookup skips the model transcript. Retain only the numeric
    // receipt for this chat, never an authorization decision or a phone.
    lastBalance(owner, sessionId) {
      const key = balanceKey(owner, sessionId);
      const row = pending.get(key);
      if (row?.expires > Date.now()) return row.balance;
      pending.delete(key);
    },
    begin(owner, sessionId, runId, continued = false) {
      const key = turnKey(owner.sessionKey, runId);
      const prior = continued && pending.get(key);
      const carry = prior && prior.sessionId === sessionId && prior.owner.savedAt === owner.savedAt
        ? prior.reported ?? prior.carry : undefined;
      const turn = { owner, sessionId, carry };
      keep(key, turn);
      // A terminal tool has usage but no assistant prose. Bind that usage
      // once to the first actual reply, still requiring Tencent's receipt.
      return (id, text) => {
        const u = turn.reported;
        turn.reported = undefined;
        const usage = u && { input: u.input_tokens, output: u.output_tokens, total: u.total_tokens };
        keep(key, { owner, sessionId, reply: { id, usage, rendered: render(text), expires: Date.now() + 120_000 } });
      };
    },
    capture(sessionKey, sessionId, runId, text, usage, balance) {
      const turn = pending.get(turnKey(sessionKey, runId)) ?? pending.get(sessionKey);
      if (!turn || !runId || turn.reply?.balance !== undefined || (sessionId && turn.sessionId !== sessionId) ||
          (turn.reply && turn.reply.id !== runId)) return;
      // A second final hook without usage must not erase the reported total.
      if (!usage && turn.reply?.usage && text) return;
      turn.reply = undefined;
      // Even a cancelled draft can report model usage without final text.
      // Rebuild from the previous flush, not from another hook on this run.
      const current = replyUsage(usage);
      if (turn.carry && current) usage = {
        input: current.input_tokens + turn.carry.input_tokens,
        output: current.output_tokens + turn.carry.output_tokens,
        total: current.total_tokens + turn.carry.total_tokens,
      };
      if (current) turn.reported = turn.carry ? replyUsage(usage) : current;
      if (typeof text !== 'string' || !text.trim() || text.trim() === 'NO_REPLY') return;
      turn.reply = { id: runId, rendered: render(text), usage, balance, expires: Date.now() + 120_000 };
    },
    async sending(owner, runId, content, queued) {
      const exact = turnKey(owner.sessionKey, runId);
      const key = pending.has(exact) ? exact : owner.sessionKey;
      const turn = pending.get(key);
      const reply = turn?.reply;
      if (!reply || !content || turn.owner.savedAt !== owner.savedAt || reply.expires <= Date.now()) return;
      if (await reply.rendered !== digest(content) || pending.get(key)?.reply !== reply) return;
      turn.reported = undefined;
      pending.delete(key);
      // Queued sendText emits its own Tencent receipt without a run ID.
      const id = receipt(owner.accountId, owner.fromUserId, queued ? undefined : runId, content);
      if (pending.has(id)) pending.delete(id); // indistinguishable receipts
      else keep(id, { owner: turn.owner, sessionId: turn.sessionId, reply });
    },
    sent(event, context) {
      const runId = event.runId ?? context.runId;
      if ((context.conversationId && context.conversationId !== event.to) || (context.runId && context.runId !== runId)) return;
      const id = receipt(context.accountId, event.to, runId, event.content);
      const row = pending.get(id);
      if (!row) return;
      pending.delete(id);
      if (event.success === true && row.reply.expires > Date.now()) {
        if (Number.isFinite(row.reply.balance)) {
          keep(balanceKey(row.owner, row.sessionId), { balance: row.reply.balance, expires: Date.now() + 15 * 60_000 });
        }
        workbench.assistantMessage(row.owner, { id: row.reply.id, content: event.content, usage: row.reply.usage });
      }
    },
  };
}

// Only this turn's original input. Never include a quoted reply, model prompt,
// local file path or the result of a tool that later handles the message.
export function recordWechatInput(workbench, owner, source) {
  const raw = source.RawBody ?? source.Body;
  const text = source.CommandBody == null || raw?.trim() === source.CommandBody ? raw : source.CommandBody;
  const label = labels.get(text);
  const id = source.MessageSidFull || source.MessageSid;
  const time = source.Timestamp;
  let items = [];
  if (!source.ReplyToIsQuote) {
    if (source.media?.length) items = source.media;
    else if (source.MediaUrls?.length) items = source.MediaUrls.map(url => ({ url }));
    else if (source.MediaUrl || source.MediaPath || label) items = [{ url: source.MediaUrl }];
  }
  if (!items.length) {
    if (!label) workbench.userMessage(owner, { id, time, content: text });
    return;
  }
  for (const [index, item] of items.entries()) {
    const mime = item.contentType ?? item.kind ?? source.MediaTypes?.[index] ?? source.MediaType;
    const type = label ?? (/^image/u.test(mime) ? 'image' : /^video/u.test(mime) ? 'video' :
      /^(audio|voice)/u.test(mime) ? 'voice' : 'file');
    const url = item.url ?? source.MediaUrls?.[index] ?? (index === 0 ? source.MediaUrl : undefined);
    workbench.userMessage(owner, {
      id: id && digest(id, index), time, type, content: !label && index === 0 ? text : undefined,
      mediaUrl: typeof url === 'string' && /^https:\/\//iu.test(url) ? url : undefined,
    });
  }
}

function publicMedia(value) {
  if (typeof value !== 'string' || bytes(value) > 2048 || !URL.canParse(value) || /[\s\\]/u.test(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !value.includes('#') &&
    ![...url.searchParams.keys()].some(key => /token|signature|credential|auth|secret|key|^sig$/iu.test(key));
}

function bodyOf({ type = 'text', content, mediaUrl }, token) {
  const text = typeof content === 'string' ? content : '';
  if (bytes(text) > 65535 || redactDiagnostic(text, [token]) !== text ||
      /(?:验证码|校验码|动态口令|登录码|密码|密钥|二维码)\s*[:：为是]?\s*[a-z0-9:/_-]{4,}|^\s*\d{6}\s*$|(?:weixin|wxp):\/\/|data:image\/|-----BEGIN .*PRIVATE KEY-----/iu.test(text)) return;
  if (['image', 'voice', 'video', 'file'].includes(type) && publicMedia(mediaUrl) && !mediaUrl.includes(token)) {
    return { message_type: type, media_url: mediaUrl, ...(text && { content: text }) };
  }
  // Keep an actual caption even if the attachment has only a local path.
  if (text.trim() && type !== 'voice') return { message_type: 'text', content: text };
}

function quotaResult(data, token, mobile) {
  if (data?.ok !== true || typeof data.billing_enabled !== 'boolean' || typeof data.can_continue !== 'boolean' ||
      !Number.isFinite(data.remaining_points) || data.remaining_points < 0 || typeof data.message !== 'string') {
    return { status: 'unavailable' };
  }
  // The workbench decides eligibility, including zero balances with billing off.
  return {
    status: data.can_continue ? 'allow' : 'deny',
    billingEnabled: data.billing_enabled, remainingPoints: data.remaining_points,
    message: redactDiagnostic(data.message, [token, mobile.slice(-11)]),
  };
}

// One ordered outbox per robot. A quota decision is for the current invocation
// only. Never cache it, put it in the outbox or wait on unrelated callbacks.
export function openWorkbench({ stateDirectory, origin, token, now = Date.now, request = fetch, warn = () => {}, onExhausted }) {
  if (!token || /\s/u.test(token) || new URL(origin).origin !== origin || !origin.startsWith('https://')) {
    throw Error('Invalid workbench configuration');
  }
  const root = join(realpathSync(stateDirectory), 'xmy-workbench');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, digest(origin) + '.sqlite');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (relative(root, realpathSync(root)) || (stat && (!stat.isFile() || stat.nlink !== 1))) {
    throw Error('Invalid workbench directory');
  }
  const db = new DatabaseSync(file);
  db.exec([
    'PRAGMA secure_delete=ON',
    'CREATE TABLE IF NOT EXISTS links (account TEXT PRIMARY KEY, sender TEXT, saved TEXT, mobile TEXT, binding TEXT, status TEXT, changed INTEGER)',
    'CREATE TABLE IF NOT EXISTS personal_spaces (phone_key TEXT PRIMARY KEY, owner TEXT UNIQUE, binding TEXT NOT NULL, saved INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY, account TEXT, binding TEXT, kind TEXT, body TEXT, attempt INTEGER DEFAULT 0, due INTEGER DEFAULT 0)',
    'CREATE INDEX IF NOT EXISTS ordered ON outbox(account,seq)',
    'CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, binding TEXT)',
    'CREATE INDEX IF NOT EXISTS by_binding ON seen(binding)',
    'UPDATE outbox SET attempt=0, due=0 WHERE due=-1',
  ].join(';'));
  const find = db.prepare('SELECT * FROM links WHERE account=?');
  const byBinding = db.prepare('SELECT * FROM links WHERE binding=?');
  const byPhone = db.prepare('SELECT owner, binding FROM personal_spaces WHERE phone_key=?');
  const claimed = db.prepare('SELECT 1 FROM personal_spaces WHERE owner=?');
  const phoneKey = mobile => digest(origin, mobile.slice(-11));
  // Keep the data owner across authorization changes. A late callback for an
  // older grant cannot give that connection access again.
  const confirm = db.prepare('INSERT INTO personal_spaces(phone_key,binding,saved) VALUES(?,?,?) ' +
    'ON CONFLICT(phone_key) DO UPDATE SET binding=excluded.binding,saved=excluded.saved WHERE excluded.saved>personal_spaces.saved');
  function confirmSpace(row) {
    if (row?.status === 'bound' && isMobileBind({ mobile: row.mobile }) && Number.isFinite(Date.parse(row.saved))) {
      confirm.run(phoneKey(row.mobile), row.binding, Date.parse(row.saved));
    }
  }
  for (const row of db.prepare("SELECT * FROM links WHERE status='bound'").all()) confirmSpace(row);

  // Upgrade a live installation before the next scan can replace a links row.
  // Resolve the owner through the same native proof as a real inbound turn.
  async function restoreSpaces(restore) {
    const rows = db.prepare("SELECT l.account,l.sender,l.saved FROM links l JOIN personal_spaces p ON p.binding=l.binding WHERE l.status='bound' AND p.owner IS NULL").all();
    for (const row of rows) {
      try { await restore(row.account, row.sender, row.saved); }
      catch { warn('Mask workbench could not restore an existing workspace. The next verified message will check it.'); }
    }
  }

  // Only a verified native turn can resolve a profile. Neither the mobile
  // nor the old session is accepted from tool arguments or a public QR.
  function storageKey(owner, legacy) {
    const row = find.get(owner.accountId);
    if (!row && !claimed.get(owner.sessionKey)) return owner.sessionKey;
    if (row?.status === 'pending' && row.sender === owner.fromUserId && row.saved === owner.savedAt) return 'pending:' + row.binding;
    if (row?.status !== 'bound' || row.sender !== owner.fromUserId || row.saved !== owner.savedAt) return detached(owner);
    const phone = phoneKey(row.mobile);
    const space = byPhone.get(phone);
    if (space?.binding !== row.binding) return detached(owner);
    if (space.owner) return space.owner;
    // The first link may have a pre-workbench workspace. Attach it in place,
    // never copy its files, credentials, transcript or personal memory.
    const previous = legacy?.(id => !find.get(id));
    let key = previous && !claimed.get(previous) ? previous : owner.sessionKey;
    if (claimed.get(key)) key = 'workbench:' + randomUUID();
    db.prepare('UPDATE personal_spaces SET owner=? WHERE phone_key=? AND binding=? AND owner IS NULL')
      .run(key, phone, row.binding);
    const saved = byPhone.get(phone);
    return saved?.binding === row.binding && saved.owner ? saved.owner : detached(owner);
  }
  const enqueue = db.prepare('INSERT INTO outbox(account,binding,kind,body) VALUES(?,?,?,?)');
  const heads = db.prepare('SELECT * FROM outbox WHERE seq IN (SELECT min(seq) FROM outbox GROUP BY account) AND due BETWEEN 0 AND ? ORDER BY seq LIMIT 8');
  const remember = db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?)');
  const remove = db.prepare('DELETE FROM outbox WHERE seq=?');
  const retry = db.prepare('UPDATE outbox SET due=?,attempt=attempt+1 WHERE seq=?');
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try { operation(); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function transition({ accountId, senderId, savedAt, mobile }, status) {
    const prev = find.get(accountId);
    const opening = status === 'bound';
    if (!opening && (!active(prev) || prev.saved !== savedAt)) return;
    const id = randomUUID();
    const time = Math.max(now(), (prev?.changed ?? 0) + 1);
    const binding = opening ? id : prev.binding;
    const body = { mobile, robot_id: robot(accountId), status, event_id: id, event_time: time };
    transaction(() => {
      db.prepare('INSERT OR REPLACE INTO links VALUES(?,?,?,?,?,?,?)')
        .run(accountId, senderId, savedAt, mobile, binding, opening ? 'pending' : status, time);
      enqueue.run(accountId, binding, 'bind', JSON.stringify(body));
      if (!opening) db.prepare('DELETE FROM seen WHERE binding=?').run(binding);
    });
  }

  function bound(params) {
    if (!isMobileBind({ mobile: params.mobile }) || typeof params.accountId !== 'string' ||
        !/^[a-z0-9][a-z0-9._-]{0,159}$/u.test(params.accountId) ||
        !params.senderId || !Number.isFinite(Date.parse(params.savedAt))) throw Error('Incomplete workbench binding');
    const prev = find.get(params.accountId);
    if (active(prev)) {
      if (prev.saved === params.savedAt && prev.sender === params.senderId && prev.mobile.slice(-11) === params.mobile.slice(-11)) return;
      // A fresh, verified authorization can arrive before the next reconciliation.
      if (Date.parse(params.savedAt) <= Date.parse(prev.saved)) throw Error('Workbench binding conflict');
      retire(prev, 'expired');
    }
    transition(params, 'bound');
  }

  function retire(row, status) {
    transition({ accountId: row.account, senderId: row.sender, savedAt: row.saved, mobile: row.mobile }, status);
  }

  function expired({ accountId, senderId, savedAt }) {
    if (typeof accountId !== 'string') return;
    const row = find.get(accountId);
    if (active(row) && row.sender === senderId && row.saved === savedAt) retire(row, 'expired');
  }

  // The original bound.event_id identifies one grant even if a phone has
  // several robots. Never derive a native file path from the caller's robot_id.
  function unbindTarget(input) {
    if (!isUnbind(input)) return;
    const row = byBinding.get(input.binding_event_id);
    if (!row || !['bound', 'unbound'].includes(row.status) || robot(row.account) !== input.robot_id ||
        phoneKey(row.mobile) !== phoneKey(input.mobile)) return;
    return { accountId: row.account, senderId: row.sender, savedAt: row.saved, status: row.status };
  }

  function unbound(input) {
    const grant = unbindTarget(input);
    if (!grant) throw Error('Workbench binding changed');
    if (grant.status === 'bound') retire(find.get(grant.accountId), 'unbound');
    // Leave personal_spaces intact. Only a new applied binding for this phone
    // can attach its stored owner to a new WeChat session.
  }

  function message(owner, item, role, usage) {
    const row = find.get(owner.accountId);
    if (!active(row) || row.sender !== owner.fromUserId || row.saved !== owner.savedAt || !owner.sessionKey) return;
    const time = item.time ?? now();
    if (!Number.isSafeInteger(time) || time < row.changed || time > now() + 300_000) return;
    const data = bodyOf(item, token);
    if (!data) {
      warn('Mask workbench skipped protected, oversized or unavailable message content.');
      return;
    }
    const id = role === 'user' ? digest(row.binding, item.id || randomUUID()) : digest(row.binding, role, item.id);
    const body = JSON.stringify({
      mobile: row.mobile, robot_id: robot(row.account), conversation_id: digest(row.binding, owner.sessionKey),
      message_id: id, role, message_time: time, ...data, ...(usage && { usage }),
    });
    if (bytes(body) > 128 * 1024) return warn('Mask workbench message exceeds the request size limit.');
    transaction(() => {
      if (!item.id || remember.run(id, row.binding).changes) enqueue.run(row.account, row.binding, 'message', body);
    });
  }

  // QR expiry, stopped channels and failed probes say nothing about a binding.
  // Only an explicit stale-token signal, replaced authorization or confirmed
  // removal from BOTH Tencent stores retires it.
  async function reconcile(paused) {
    const links = db.prepare("SELECT * FROM links WHERE status IN ('pending','bound')").all();
    if (!links.length) return;
    const dir = join(stateDirectory, 'openclaw-weixin');
    const ids = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8'));
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id)) return;
    const listed = new Set(ids);
    const files = new Set(await readdir(join(dir, 'accounts')));
    for (const row of links) {
      const name = row.account + '.json';
      let status;
      if (!listed.has(row.account) && !files.has(name)) status = 'unbound';
      else if (paused?.(row.account, row.saved)) status = 'expired';
      else if (listed.has(row.account) && files.has(name)) {
        try {
          const auth = JSON.parse(await readFile(join(dir, 'accounts', name), 'utf8'));
          if (auth.userId && auth.savedAt && (auth.userId !== row.sender || auth.savedAt !== row.saved)) status = 'expired';
        } catch { continue; }
      }
      if (status) retire(row, status);
    }
  }

  async function post(kind, body, signal) {
    let status, result;
    try {
      const timeout = AbortSignal.timeout(kind === 'quota' ? 5000 : 10_000);
      const response = await request(origin + '/api/mask/robot/' + kind, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json; charset=utf-8' },
        body,
      });
      status = response.status;
      if (status === 200) result = await response.json();
      else await response.body?.cancel();
    } catch { /* Never log the remote error, headers, body or mobile. */ }
    return { status, result };
  }

  async function quota(owner, signal) {
    const unavailable = { status: 'unavailable' };
    if (!owner?.accountId || !owner.sessionKey || signal?.aborted || !db.isOpen) return unavailable;
    const row = find.get(owner.accountId);
    if (!row) return { status: 'unlinked' };
    if (row.status !== 'bound' || row.sender !== owner.fromUserId || row.saved !== owner.savedAt ||
        !isMobileBind({ mobile: row.mobile })) return unavailable;
    const { result } = await post('quota', JSON.stringify({ mobile: row.mobile }), signal);
    if (signal?.aborted || !db.isOpen || byBinding.get(row.binding)?.status !== 'bound') return unavailable;
    return quotaResult(result, token, row.mobile);
  }

  async function deliver(row, signal) {
    const { status, result } = await post(row.kind, row.body, signal);
    if (signal?.aborted) return;
    const opening = row.kind === 'bind' && JSON.parse(row.body).status === 'bound';
    // A rejected phone or a conflicting owner must never accrue a chat backlog.
    const refused = opening && [400, 404, 409, 413, 415, 422].includes(status);
    if (!refused && (result?.ok !== true || (row.kind === 'bind' && typeof result.applied !== 'boolean'))) {
      const delay = (!status || status >= 500 || [200, 408, 429].includes(status)) && backoff[row.attempt];
      retry.run(delay ? now() + delay : -1, row.seq);
      if (!delay) warn('Mask workbench ' + row.kind + ' pending after ' + (status ?? 'network failure') + '.');
      return;
    }
    let removed;
    transaction(() => {
      removed = remove.run(row.seq).changes;
      if (opening) {
        const applied = db.prepare("UPDATE links SET status=? WHERE binding=? AND status='pending'")
          .run(result?.applied ? 'bound' : 'stale', row.binding);
        if (result?.applied && applied.changes) confirmSpace(find.get(row.account));
        if (!result?.applied) {
          db.prepare('DELETE FROM outbox WHERE binding=?').run(row.binding);
          db.prepare('DELETE FROM seen WHERE binding=?').run(row.binding);
          warn('Mask workbench binding not applied (HTTP ' + status + '). No dependent messages sent.');
        }
      }
    });
    // Only the consumer that removed this exact receipt may notify. An HTTP
    // duplicate can be the first observed success after a network timeout.
    if (removed && onExhausted && row.kind === 'message' && result?.can_continue === false) {
      const { role, usage } = JSON.parse(row.body);
      // A balance lookup has no inference usage and cannot exhaust the account.
      if (role !== 'assistant' || !usage) return;
      const grant = byBinding.get(row.binding);
      if (grant?.status !== 'bound' || grant.account !== row.account ||
          byPhone.get(phoneKey(grant.mobile))?.binding !== row.binding) return;
      const balance = quotaResult(result, token, grant.mobile);
      if (balance.status !== 'deny' || !balance.billingEnabled) return;
      try {
        await onExhausted({ accountId: grant.account, fromUserId: grant.sender, savedAt: grant.saved }, balance);
      } catch { warn('Mask workbench balance notice could not be sent.'); }
    }
  }

  let running;
  async function drain(signal) {
    while (!signal?.aborted) {
      const rows = heads.all(now());
      if (!rows.length) break;
      await Promise.all(rows.map(row => deliver(row, signal)));
    }
  }
  return {
    bound, expired, unbindTarget, unbound, reconcile, storageKey, restoreSpaces, quota,
    userMessage(owner, item) { message(owner, item, 'user'); },
    assistantMessage(owner, item) {
      if (item.id) message(owner, item, 'assistant', replyUsage(item.usage));
    },
    flush(signal) { return running ??= drain(signal).finally(() => { running = undefined; }); },
    close: () => db.close(),
  };
}

// Tool discovery also registers the plugin. Only a running service owns a store.
const services = new Map();
export function registerWorkbench(api, { stateDirectory, stockPackage, restore, onExhausted }, env = process.env) {
  const { MASK_WORKBENCH_ORIGIN: origin, MASK_WORKBENCH_TOKEN_FILE: file } = env;
  if (!origin && !file) return;
  if (!file || !isAbsolute(file) || !origin?.startsWith('https://') || !URL.canParse(origin) || new URL(origin).origin !== origin) {
    api.logger.warn('Mask workbench configuration unavailable. Check the HTTPS origin and token file.');
    return { quota: async () => ({ status: 'unavailable' }), storageKey: detached };
  }
  const key = digest(stateDirectory, origin);
  let store;
  api.registerService({
    id: 'xmy-mask-workbench', apiVersion: 2,
    start({ scheduler, logger }) {
      try {
        store = openWorkbench({ stateDirectory, origin, token: readFileSync(file, 'utf8').trim(), onExhausted,
          warn: text => logger.warn(text) });
      } catch {
        logger.warn('Mask workbench offline. Check the token file and private state directory.');
        return;
      }
      services.set(key, store);
      scheduler.schedule({ id: 'callbacks', delayMs: 0, everyMs: 1000, async run() {
        try { await store.flush(scheduler.signal); }
        catch { logger.warn('Mask workbench delivery queue unavailable.'); }
      } });
      scheduler.schedule({ id: 'bindings', delayMs: 0, everyMs: 60_000, async run() {
        try {
          const guard = stockPackage && await import(pathToFileURL(join(stockPackage, 'dist/src/api/session-guard.js'))).catch(() => null);
          // Tencent 2.4.10 keeps a one-hour stale-token pause by account ID.
          // A pause from a previous login does not invalidate a newer login.
          await store.reconcile((id, saved) => guard?.isSessionPaused(id) &&
            Date.now() + guard.getRemainingPauseMs(id) - 3600_000 >= Date.parse(saved));
        } catch { logger.warn('Mask workbench could not verify WeChat account status.'); }
      } });
      if (restore) return store.restoreSpaces(restore);
    },
    stop() {
      if (services.get(key) === store) services.delete(key);
      store?.close();
      store = undefined;
    },
  });
  return {
    get bound() { return services.get(key)?.bound; },
    get unbindTarget() { return services.get(key)?.unbindTarget; },
    get unbound() { return services.get(key)?.unbound; },
    async quota(owner, signal) { return services.get(key)?.quota(owner, signal) ?? { status: 'unavailable' }; },
    storageKey(owner, legacy) { return services.get(key)?.storageKey(owner, legacy) ?? detached(owner); },
    expired(proof) { services.get(key)?.expired(proof); },
    userMessage(owner, item) { services.get(key)?.userMessage(owner, item); },
    assistantMessage(owner, item) { services.get(key)?.assistantMessage(owner, item); },
  };
}
