import { randomBytes, randomUUID } from 'node:crypto';

export const bindPath = '/api/mask/wechat/bind';
export const unbindPath = '/api/mask/wechat/unbind';
const route = /^\/api\/mask\/wechat\/bind(?:\/([a-f0-9-]{36})(\/verify)?)?$/u;

const validMobile = mobile => typeof mobile === 'string' && /^(?:\+86|0086)?1[3-9]\d{9}$/u.test(mobile);
export function isMobileBind(body) {
  return validMobile(body?.mobile) && Object.keys(body).length === 1;
}

export function isUnbind(body) {
  return validMobile(body?.mobile) && Object.keys(body).length === 3 &&
    typeof body.robot_id === 'string' && /^(?:[a-z0-9][a-z0-9._-]{0,127}|wx:[a-f0-9]{64})$/u.test(body.robot_id) &&
    typeof body.binding_event_id === 'string' &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(body.binding_event_id);
}

async function input(req) {
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    if (text.length + chunk.length > 256) throw Error('Invalid request');
    text += chunk;
  }
  const data = text.trim() ? JSON.parse(text) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid request');
  return data;
}

// Keep the authenticated request alive through confirmation and channels.start.
// No detached task borrows an operator's authority after the response ends.
export function createWechatBindHandler({ scope, prepare, start, connect, workbench, logger, ttlMs = 300_000 }) {
  const tickets = new Map();
  // Only confirmations from a QR requested after disconnection may reconnect
  // that sender. Other people scanning at the same time are unaffected.
  const scans = new Set();
  const invalidate = sender => { for (const scan of scans) scan.add(sender); };
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function json(status, body) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      }
      return true;
    }
    const auth = scope();
    if (!auth?.gatewayMethodDispatchAllowed || !auth.client?.connect?.scopes?.includes('operator.admin')) {
      return json(403, { error: 'forbidden' });
    }
    const owner = auth.client.authenticatedUserProfile?.profileId;
    const unlink = req.url === unbindPath;
    const match = route.exec(req.url);
    const missing = () => json(404, { error: 'not_found' });
    if (!match && !unlink) return missing();
    const [, lookup, verification] = match ?? [];
    if (!unlink && !lookup && req.method === 'HEAD' && prepare) {
      await auth.revalidate?.();
      if (auth.hasCurrentClientAuthority?.() === false || auth.signal?.aborted) return json(403, { error: 'forbidden' });
      prepare();
      res.writeHead(204, { Allow: 'POST, HEAD' });
      res.end();
      return true;
    }
    const method = lookup && !verification ? 'GET' : 'POST';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return json(405, { error: 'method_not_allowed' });
    }
    if (unlink && req.headers.origin !== undefined) return json(403, { error: 'forbidden' });
    if (unlink && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json(415, { error: 'unsupported_media_type' });
    }
    let body;
    try { body = await input(req); } catch { return json(400, { error: 'invalid_request' }); }
    if (unlink) {
      if (!isUnbind(body)) return json(400, { error: 'invalid_request' });
      if (!workbench?.unbindTarget || !workbench.unbound || !connect?.unbind) return json(503, { error: 'workbench_unavailable' });
      const check = async () => {
        await auth.revalidate?.();
        if (auth.hasCurrentClientAuthority?.() === false || auth.signal?.aborted || res.destroyed || res.writableEnded) {
          throw Error('Disconnected');
        }
      };
      try { await check(); } catch { return json(403, { error: 'forbidden' }); }
      try {
        const status = await connect.unbind(body, check, invalidate);
        if (status === 'unbound') return json(200, { ok: true, status });
        if (status === 'binding_mismatch') return json(409, { error: status });
      } catch { /* Do not disclose account details or Gateway errors. */ }
      return json(503, { error: 'disconnect_unconfirmed' });
    }
    await auth.revalidate?.();
    if (lookup) {
      const ticket = tickets.get(lookup);
      if (!ticket || ticket.owner !== owner || req.headers['x-mask-bind-key'] !== ticket.key) return missing();
      if (!verification) return json(200, ticket.view);
      if (typeof body.code !== 'string' || !/^\d+$/u.test(body.code) || Object.keys(body).length !== 1) {
        return json(400, { error: 'invalid_code' });
      }
      if (ticket.view.status !== 'verify_required') return json(409, { error: 'not_waiting_for_code' });
      try { ticket.verify(body.code); } catch { return json(409, { error: 'code_not_accepted' }); }
      return json(202, ticket.view);
    }
    if (req.headers.origin !== undefined) return json(403, { error: 'forbidden' });
    if (!isMobileBind(body)) return json(400, { error: 'invalid_request' });
    if (!workbench?.bound) return json(503, { error: 'workbench_unavailable' });
    // Keep the authenticated phone in this request only, never in a QR, PIN request or status.
    const notify = identity => workbench.bound({ ...identity, mobile: body.mobile });
    const id = randomUUID();
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(ttlMs);
    const signal = AbortSignal.any([controller.signal, deadline, ...(auth.signal ? [auth.signal] : [])]);
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const view = { id, status: 'waiting' };
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    // Some native admin clients share a profile. The URL alone cannot be
    // used to observe another login or submit a PIN on its behalf.
    const ticket = { owner, view, key: randomBytes(24).toString('base64url') };
    const disconnected = new Set();
    scans.add(disconnected);
    let confirmedSender;
    const assertCurrent = async () => {
      if (disconnected.has(confirmedSender)) cancel();
      signal.throwIfAborted();
      await auth.revalidate?.();
      if (auth.hasCurrentClientAuthority?.() === false || res.destroyed || res.writableEnded) throw Error('Disconnected');
      signal.throwIfAborted();
    };
    function emit(status) {
      view.status = status;
      if (res.headersSent && !res.destroyed && !res.writableEnded) {
        res.write('event: status\ndata: ' + JSON.stringify(view) + '\n\n');
      }
    }
    let heartbeat, provider = 'waiting';
    try {
      const started = performance.now();
      const login = await start({ signal, onVerify: () => emit('verify_required') });
      const total = Math.round(performance.now() - started);
      // Cancellation may race the authority check before awaiting the result.
      login.result.catch(() => {});
      await assertCurrent();
      ticket.verify = code => {
        signal.throwIfAborted();
        login.verify(code);
        emit('waiting');
      };
      tickets.set(id, ticket);
      if (Number.isSafeInteger(login.requestMs) && login.requestMs >= 0) {
        res.setHeader('Server-Timing', 'load;dur=' + Math.max(0, total - login.requestMs) + ', weixin;dur=' + login.requestMs);
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      res.write('event: qr\ndata: ' + JSON.stringify({ ...view, expiresAt, bindKey: ticket.key, qrContent: login.qrContent }) + '\n\n');
      heartbeat = setInterval(() => res.write(': waiting\n\n'), 15_000).unref();
      const result = await login.result;
      confirmedSender = result.userId;
      delete ticket.verify;
      await assertCurrent();
      if (result.alreadyConnected) {
        provider = 'binded_redirect';
        emit('already_bound');
      } else if (result.expired) emit('expired');
      else if (!result.connected) emit('failed');
      else {
        provider = 'confirmed';
        emit('connecting');
        const status = await connect(result, assertCurrent, notify);
        emit(status);
      }
    } catch {
      if (!res.headersSent) return json(503, { error: 'binding_unavailable' });
      emit(deadline.aborted ? 'expired' : controller.signal.aborted ? 'cancelled' : 'failed');
    } finally {
      scans.delete(disconnected);
      clearInterval(heartbeat);
      res.removeListener('close', cancel);
      cancel();
      delete ticket.verify;
      if (tickets.has(id)) setTimeout(() => tickets.delete(id), ttlMs).unref();
      if (!res.writableEnded && !res.destroyed) res.end();
      // Only fixed status codes. Never include login data or upstream errors.
      logger?.info?.(`Mask WeChat QR provider=${provider} result=${view.status}`);
    }
    return true;
  };
}
