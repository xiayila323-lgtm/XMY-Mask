import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { bindPath, isMobileBind, isUnbind, unbindPath } from '../../plugins/xmy-mask-native/weixin/qr-http.mjs';
import { events } from './events.mjs';

const assets = new Map([
  ['/', 'index.html', 'text/html'], ['/page.css', 'page.css', 'text/css'],
  ['/page.mjs', 'page.mjs', 'text/javascript'], ['/events.mjs', 'events.mjs', 'text/javascript'],
].map(([route, file, type]) => [route, { type, body: readFileSync(new URL(file, import.meta.url)) }]));
const live = new Set(['waiting', 'verify_required', 'connecting']);
const ended = new Set(['connected', 'already_bound', 'expired', 'cancelled', 'failed',
  'storage_unconfirmed', 'activation_unconfirmed', 'workbench_unconfirmed']);
const unbindErrors = new Map([
  ['invalid_request', 400], ['forbidden', 403], ['binding_mismatch', 409],
  ['workbench_unavailable', 503], ['disconnect_unconfirmed', 503],
]);

function localRenderer(plugin) {
  // Use the same local QR library as the installed WeChat plugin. No remote QR service.
  const require = createRequire(join(plugin, 'package.json'));
  const QR = require('qrcode-terminal/vendor/QRCode/index.js');
  const level = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js');
  return text => {
    if (typeof text !== 'string' || !text.trim()) throw Error('Empty QR');
    if (/^data:image\/png;base64,[a-z0-9+/]+=*$/iu.test(text)) return text;
    const grid = new QR(-1, level.M);
    grid.addData(text);
    grid.make();
    const n = grid.getModuleCount();
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (grid.isDark(y, x)) d += 'M' + x + ' ' + y + 'h1v1h-1z';
    }
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ' + (n + 8) + ' ' + (n + 8) +
      '" shape-rendering="crispEdges"><rect x="-4" y="-4" width="100%" height="100%" fill="white"/><path d="' + d + '"/></svg>';
    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  };
}

function localConfig() {
  const config = process.env.OPENCLAW_CONFIG_PATH || join(process.env.OPENCLAW_STATE_DIR || join(homedir(), '.openclaw'), 'openclaw.json');
  const { gateway, plugins } = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/u, ''));
  const plugin = plugins.load.paths.find(p => basename(p) === 'openclaw-weixin' && p.includes('@tencent-weixin'));
  if (gateway.bind !== 'loopback' || !Number.isInteger(gateway.port) || !plugin ||
      typeof gateway.auth.token !== 'string' || !gateway.auth.token) throw Error('Local configuration unavailable');
  return { gatewayUrl: 'http://127.0.0.1:' + gateway.port, token: gateway.auth.token, renderQr: localRenderer(plugin) };
}

export function createWechatPage({ gatewayUrl, token, renderQr,
  bindToken = process.env.MASK_WORKBENCH_BIND_TOKEN,
  publicOrigin = process.env.MASK_WECHAT_PAGE_ORIGIN || '' } = localConfig()) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(gatewayUrl)) throw Error('Expected a loopback gateway');
  const publicUrl = publicOrigin ? new URL(publicOrigin) : null;
  if (publicUrl && (publicUrl.protocol !== 'https:' || publicUrl.origin !== publicOrigin)) {
    throw Error('Expected an HTTPS public origin without path or credentials');
  }
  const endpoint = gatewayUrl + bindPath;
  const tickets = new Map();
  const auth = { Authorization: 'Bearer ' + token };
  const workbenchAuth = bindToken && Buffer.from('Bearer ' + bindToken);
  const end = (res, status) => res.writeHead(status).end();

  async function unbind(input, res) {
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    if (!isUnbind(input)) return json(400, { error: 'invalid_request' });
    const reply = await fetch(gatewayUrl + unbindPath, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
    // Do not expose Gateway headers, diagnostic text or account metadata.
    const data = await reply.json();
    if (reply.status === 200 && data?.ok === true && data.status === 'unbound') {
      return json(200, { ok: true, status: 'unbound' });
    }
    if (unbindErrors.get(data?.error) === reply.status) return json(reply.status, { error: data.error });
    return end(res, 502);
  }

  async function verify(input, res, workbench) {
    if (typeof input?.code !== 'string' || !/^\d+$/u.test(input.code) || Object.keys(input).length !== 2) return end(res, 400);
    const item = tickets.get(input.ticket);
    if (!item || item.workbench !== workbench) return end(res, 404);
    if (item.status !== 'verify_required') return end(res, 409);
    const reply = await fetch(endpoint + '/' + item.id + '/verify', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { ...auth, 'X-Mask-Bind-Key': item.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: input.code }),
    });
    await reply.body?.cancel();
    end(res, reply.status === 202 ? 202 : reply.status === 409 ? 409 : 502);
  }

  async function bind(res, mobile) {
    const owner = new AbortController();
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(350000)]);
    const ticket = randomUUID();
    const emit = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    const close = () => { tickets.delete(ticket); owner.abort(); };
    res.once('close', close);
    try {
      const reply = await fetch(endpoint, {
        method: 'POST', signal, redirect: 'error',
        headers: { ...auth, Accept: 'text/event-stream', 'Content-Type': 'application/json' },
        body: mobile ? JSON.stringify({ mobile }) : undefined,
      });
      if (!reply.ok || !reply.headers.get('content-type')?.startsWith('text/event-stream')) {
        await reply.body?.cancel();
        return end(res, reply.status === 503 ? 503 : 502);
      }
      const keepAlive = () => {
        if (res.headersSent && !res.destroyed) res.write(': waiting\n\n');
      };
      for await (const { event, value } of events(reply.body, keepAlive)) {
        signal.throwIfAborted();
        if (event === 'qr' && !tickets.has(ticket)) {
          if (!/^[0-9a-f-]{36}$/u.test(value.id) || !value.bindKey || !Number.isFinite(Date.parse(value.expiresAt))) break;
          const image = renderQr(value.qrContent);
          tickets.set(ticket, { id: value.id, key: value.bindKey, status: 'waiting', workbench: Boolean(mobile) });
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
          emit('qr', { ticket, image, expiresAt: value.expiresAt });
        } else {
          const item = tickets.get(ticket);
          if (!item || event !== 'status' || item.id !== value.id || !(live.has(value.status) || ended.has(value.status))) break;
          item.status = value.status;
          emit('status', { status: item.status });
          if (ended.has(item.status)) return res.end();
        }
      }
      throw Error('Unconfirmed stream');
    } finally { close(); }
  }

  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    // The TLS proxy preserves Host and Origin and overwrites X-Forwarded-Proto.
    const localHost = '127.0.0.1:' + req.socket.localPort;
    const local = req.headers.host === localHost;
    if (!local && (!publicUrl || req.headers.host !== publicUrl.host ||
        req.headers['x-forwarded-proto'] !== 'https')) return end(res, 403);
    const origin = local ? 'http://' + localHost : publicOrigin;
    const asset = assets.get(req.url);
    if (asset && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' });
      return res.end(asset.body);
    }
    // A browser's Origin cannot attest to a signed-in workbench account.
    const workbench = req.headers.authorization !== undefined;
    if (workbench) {
      const presented = Buffer.from(req.headers.authorization);
      if (req.method !== 'POST' || req.headers.origin !== undefined || !workbenchAuth ||
          presented.length !== workbenchAuth.length || !timingSafeEqual(presented, workbenchAuth)) return end(res, 403);
    } else {
      if (req.url === unbindPath) return end(res, 403);
      if (req.headers['x-mask-page'] !== '1' || (req.headers.origin && req.headers.origin !== origin)) return end(res, 403);
      if (req.url === bindPath && req.method === 'HEAD') {
        const reply = await fetch(endpoint, { method: 'HEAD', headers: auth, redirect: 'error', signal: AbortSignal.timeout(30000) });
        return end(res, reply.status === 204 ? 204 : 503);
      }
      if (req.method !== 'POST' || req.headers.origin !== origin) return end(res, 403);
      if (req.url === bindPath) {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0) return end(res, 400);
        return bind(res);
      }
    }
    if (req.url !== bindPath && req.url !== bindPath + '/verify' && req.url !== unbindPath) return end(res, 404);
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return end(res, 415);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 256) return end(res, 413);
    }
    let input;
    try { input = JSON.parse(body); } catch { return end(res, 400); }
    if (req.url === unbindPath) return unbind(input, res);
    if (req.url === bindPath + '/verify') return verify(input, res, workbench);
    if (!isMobileBind(input)) return end(res, 400);
    return bind(res, input.mobile);
  }
  return createServer((req, res) => {
    serve(req, res).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) return end(res, 502);
      res.end();
    });
  });
}

if (import.meta.main) {
  const port = Number(process.env.MASK_WECHAT_PAGE_PORT || 18790);
  const server = createWechatPage();
  server.listen(port, '127.0.0.1', () => console.log('Mask · http://127.0.0.1:' + server.address().port + '/'));
}
