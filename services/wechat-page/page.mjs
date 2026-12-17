import { events } from './events.mjs';

const endpoint = '/api/mask/wechat/bind';
const headers = { 'X-Mask-Page': '1' };
const byId = name => document.getElementById(name);
const title = byId('title'), hint = byId('hint'), progress = byId('progress');
const generate = byId('generate'), qr = byId('qr'), result = byId('result');
const pin = byId('pin'), verify = byId('verify'), submit = verify.querySelector('button');
let ticket, clock, attempt, verifyRound = 0, connecting = false;

byId('help').onclick = () => byId('instructions').showModal();
byId('dismiss').onclick = () => byId('instructions').close();

function show(mode, heading, note, footer = '', button = '') {
  clearInterval(clock);
  byId('stage').dataset.mode = mode;
  title.textContent = heading;
  hint.textContent = note;
  byId('chat').hidden = mode !== 'start';
  byId('spinner').hidden = mode !== 'busy';
  qr.hidden = mode !== 'qr';
  if (qr.hidden) qr.removeAttribute('src');
  verify.hidden = mode !== 'verify';
  pin.value = '';
  result.hidden = !['success', 'warning'].includes(mode);
  result.textContent = mode === 'success' ? '✓' : '!';
  progress.textContent = footer;
  progress.hidden = !footer;
  generate.hidden = !button;
  generate.querySelector('span').textContent = button;
}

function displayQr(data) {
  ticket = data.ticket;
  show('qr', '用微信扫一扫', '扫描下方二维码，在手机上确认连接', '等待扫码');
  qr.src = data.image;
  const expires = Date.parse(data.expiresAt);
  const update = () => {
    const seconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
    if (!seconds) {
      show('busy', '正在核对状态', '二维码已到期，正在确认本次连接结果。', '请保持页面打开');
      return;
    }
    const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    progress.textContent = '等待扫码 · 剩余 ' + duration;
  };
  clock = setInterval(update, 1000);
  update();
}

function uncertain() {
  show('warning', '暂时无法确认连接', '请先在微信 ClawBot 中发送「你好」核对结果，避免重复扫码。', '如未收到回复，请联系管理员');
}

function status(value) {
  switch (value) {
    case 'verify_required':
      show('verify', '输入验证数字', ++verifyRound === 1 ? '请查看手机微信的提示' : '请按手机上的最新提示重新输入');
      submit.disabled = false;
      pin.focus();
      return false;
    case 'waiting':
      show('busy', '等待手机确认', '请继续完成微信里的确认操作', '请保持页面打开');
      return false;
    case 'connecting':
      connecting = true;
      show('busy', '正在连接 Mask', '已收到确认，正在准备你的独立工作区。', '请保持页面打开');
      return false;
    case 'connected':
      show('success', '微信已连接 Mask', '打开「微信 ClawBot」私聊，给 Mask 发一句「你好」开始对话。', '可以关闭此页面了');
      break;
    case 'already_bound':
      show('warning', '微信已绑定', '已有连接保持不变。请先在微信 ClawBot 中检查原有对话。', '如需连接其他微信，请打开新页面');
      break;
    case 'storage_unconfirmed':
    case 'activation_unconfirmed':
      uncertain();
      break;
    case 'expired':
      if (connecting) uncertain();
      else show('warning', '二维码已过期', '请重新生成二维码，再用手机微信扫码。', '', '重新生成二维码');
      break;
    default:
      if (connecting) uncertain();
      else show('warning', '本次连接未完成', '请检查手机上的微信提示，确认后再试。', '', '重新生成二维码');
  }
  return true;
}

async function begin() {
  if (attempt) return;
  connecting = false;
  verifyRound = 0;
  const controller = new AbortController();
  attempt = controller;
  show('busy', '正在生成二维码', '正在向微信申请本次连接的专属二维码', '请保持页面打开');
  try {
    const reply = await fetch(endpoint, { method: 'POST', headers, signal: controller.signal, redirect: 'error' });
    if (reply.status === 403) {
      show('warning', '取码请求被拒绝', '请从原来的扫码入口重新打开页面。如仍有问题，请联系管理员。', '', '重新生成二维码');
      return;
    }
    if (!reply.ok || !reply.headers.get('content-type')?.startsWith('text/event-stream')) throw Error();
    for await (const { event, value } of events(reply.body)) {
      if (event === 'qr') displayQr(value);
      if (event === 'status' && status(value.status)) return;
    }
    throw Error();
  } catch {
    if (ticket || connecting) uncertain();
    else show('warning', '暂时无法取码', '请稍后重新生成二维码。如仍有问题，请联系管理员。', '', '重新生成二维码');
  } finally {
    ticket = null;
    attempt = null;
    clearInterval(clock);
  }
}

verify.addEventListener('submit', async event => {
  event.preventDefault();
  if (!ticket || verify.hidden || submit.disabled || !/^\d+$/u.test(pin.value)) return;
  const round = verifyRound, current = ticket;
  submit.disabled = true;
  hint.textContent = '正在核对，请稍候…';
  try {
    const body = JSON.stringify({ ticket, code: pin.value });
    pin.value = '';
    const reply = await fetch(endpoint + '/verify', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body, signal: AbortSignal.timeout(22000), redirect: 'error',
    });
    if (reply.status !== 202) throw Error();
  } catch {
    if (!verify.hidden && current === ticket && round === verifyRound) {
      submit.disabled = false;
      hint.textContent = '提交未确认，请按手机提示重试。';
      pin.focus();
    }
  }
});

generate.addEventListener('click', begin);
window.addEventListener('pagehide', () => {
  attempt?.abort();
  qr.removeAttribute('src');
  pin.value = '';
});
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
// Import the official login module only. A QR requires an explicit click.
fetch(endpoint, { method: 'HEAD', headers, redirect: 'error' }).catch(() => {});
