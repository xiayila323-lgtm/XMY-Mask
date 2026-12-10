import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const appId = 'app_4b778a057b8044039bed93fb';
const maxStreamChars = 4 * 1024 * 1024;
const separator = /\r?\n\r?\n/u;
const finalEvents = new Set(['final_summary', 'final_summary_chunk', 'workflow_step', 'workflow_pending_input', 'done', 'error']);
const product = /(?:旅游|旅行)(?:海报)?产品|(?:旅游|旅行)团|亲子团|跟团(?:游)?|私家团|当地团|定制团|小包团|小团|报团|团期/u;
const itinerary = /旅游线路|旅行线路/u;
const combinedItinerary = /(?:都(?:要)?(?:去|玩|包含|包括|覆盖)|同游|一起去)的?(?:旅游|旅行)?(?:行程|线路)/u;
const commercial = /享梦游|报价|价格|人均|预算|团期|可订|预订|报名|库存/u;
const generalAdvice = /注意事项|注意(?:些什么|什么)|怎么规划|怎么玩|攻略|的区别|是什么意思/u;
const search = /找|查|搜|推荐|匹配|筛选|有没有|有.*(?:吗|么)[？?]?\s*$|想报|想订|想参加|想要/u;
const office = /^(?:(?:请|麻烦|帮忙|能不能|能否|帮我|给我)[\s，,]*)*(?:写|撰写|润色|总结|翻译|整理|做|制作|生成|设计|起草|改写)/u;

export const columbusCapability = Object.freeze({
  id: 'columbus.travel-products',
  name: '查享梦游旅游产品',
  description: '按当前微信需求查询享梦游可预订旅游产品、团期和价格，由哥伦布返回正文和海报。',
  level: 1,
  delivery: 'wechat',
});

export const columbusNotices = Object.freeze({
  denied: '这个会话无法调用享梦游旅游产品查询。',
  unconfigured: '享梦游旅游产品查询还没接通。',
  provider_unauthorized: '哥伦布接口当前未授权，暂时无法查询产品。',
  unavailable: '哥伦布这次查询失败，暂时无法确认是否有匹配产品。',
  empty: '哥伦布没有返回可交付的结果，暂时无法确认是否有匹配产品。',
  cancelled: '这次产品查询已结束。',
});

export function readColumbusToken(stateDirectory, env = process.env) {
  if (stateDirectory) {
    try {
      const token = parseEnv(readFileSync(join(stateDirectory, '.env'), 'utf8')).XMY_MASK_OPC_TOKEN;
      if (token !== undefined) return token || undefined;
    } catch (error) {
      if (error.code !== 'ENOENT') return undefined;
    }
  }
  return env.XMY_MASK_OPC_TOKEN;
}

export function createColumbusPosterLookup(settings, fetchImpl = fetch) {
  if (!settings) return undefined;
  const endpoint = URL.parse(settings.endpoint);
  if (!settings.host || endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password) {
    throw new Error('Invalid Columbus poster DNS settings');
  }

  // The native media loader still checks and pins all resolved addresses.
  return async (hostname, options) => {
    if (hostname !== settings.host) return lookup(hostname, options);
    const family = (typeof options === 'number' ? options : options?.family) === 6 ? 6 : 4;
    const type = family === 6 ? 28 : 1;
    const url = new URL(endpoint);
    url.searchParams.set('name', hostname);
    url.searchParams.set('type', family === 6 ? 'AAAA' : 'A');
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/dns-json' }, redirect: 'error', signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error('Columbus poster DNS request failed');
    const result = await response.json();
    const addresses = Array.isArray(result.Answer) ? result.Answer
      .filter(row => row?.type === type && isIP(row.data) === family)
      .map(row => ({ address: row.data, family })) : [];
    if (result.Status !== 0 || !addresses.length) throw new Error('Columbus poster could not resolve');
    return options?.all ? addresses : addresses[0];
  };
}

export function isTourProductSearch(text) {
  if (typeof text !== 'string' || text.length > 12000) return false;
  const query = text.trim();
  if (!query || query.startsWith('/') || office.test(query) || generalAdvice.test(query) || !search.test(query)) return false;
  if (commercial.test(query)) return product.test(query) || itinerary.test(query);
  return product.test(query) || combinedItinerary.test(query);
}

function sseEvent(block) {
  let name;
  const lines = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /u, ''));
  }
  if (!finalEvents.has(name)) return;
  const data = JSON.parse(lines.join('\n'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Columbus event');
  return { name, data };
}

function imageUrls(media) {
  if (!Array.isArray(media)) return [];
  const urls = [];
  for (const item of media) {
    const type = item?.type ?? item?.kind;
    const mime = item?.mime_type ?? item?.mime;
    const source = item?.url ?? item?.src ?? item?.href;
    if ((type !== 'image' && !mime?.startsWith?.('image/')) || typeof source !== 'string') continue;
    const url = URL.parse(source);
    if (url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) urls.push(url.href);
  }
  return urls;
}

function contentGroups(value) {
  if (typeof value === 'string') {
    if (!/^\s*[[{]/u.test(value)) return;
    try { value = JSON.parse(value); } catch { return; }
  }
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return;
  const groups = value.content_media ?? value.contentMedia ?? value.messages;
  return Array.isArray(groups) ? groups : [value];
}

function finalContent(data) {
  const media = imageUrls(data.media);
  const groupsInContent = contentGroups(data.content);
  for (const groups of [contentGroups(data.content_media), contentGroups(data.contentMedia), groupsInContent]) {
    if (!groups?.length) continue;
    const sections = [];
    const attachments = [];
    for (const group of groups) {
      const text = group?.content ?? group?.text ?? group?.answer ?? group?.message;
      if (typeof text === 'string' && text.trim()) sections.push(text);
      attachments.push(...imageUrls(group?.media ?? group?.content_media ?? group?.contentMedia ?? group?.attachments));
    }
    if (sections.length || attachments.length) {
      const plain = !groupsInContent && typeof data.content === 'string' ? data.content : '';
      return { content: sections.length ? sections.join('\n\n') : plain, media: [...media, ...attachments] };
    }
  }
  return { content: !groupsInContent && typeof data.content === 'string' ? data.content : '', media };
}

function mergedText({ content, deltas }) {
  if (deltas.startsWith(content)) return deltas;
  if (content.startsWith(deltas) || content.endsWith(deltas)) return content;
  return content + deltas;
}

async function readFinal(body) {
  const messages = new Map();
  const workflowFinals = new Map();
  const hiddenMessages = new Set();
  const questions = new Set();
  let done;
  let failed = false;

  function collect(block) {
    const event = sseEvent(block);
    if (!event) return;
    const { name, data } = event;
    if (name === 'error') { failed = true; return; }
    if (name === 'done') { done = data; return; }
    if (name === 'workflow_pending_input') {
      if (typeof data.question === 'string' && data.question.trim()) questions.add(data.question);
      return;
    }
    const id = data.message_id;
    if (typeof id !== 'string' || !id) return;
    if (data.data_only === true) {
      if (!messages.has(id)) hiddenMessages.add(id);
      return;
    }
    if (name === 'workflow_step') {
      if (data.final_output === true && data.role === 'assistant' && data.status === 'completed') {
        workflowFinals.set(id, finalContent(data));
      }
      return;
    }
    if (name === 'final_summary') hiddenMessages.delete(id);
    if (hiddenMessages.has(id)) return;
    const message = messages.get(id) ?? { content: '', deltas: '', media: new Set() };
    if (name === 'final_summary_chunk') {
      if (typeof data.delta === 'string') message.deltas += data.delta;
    } else {
      const { content, media } = finalContent(data);
      if (content.trim() && content !== message.content) {
        // An updated summary is the snapshot of deltas already received for this message.
        message.content = content;
        message.deltas = '';
      }
      for (const url of media) message.media.add(url);
    }
    messages.set(id, message);
  }

  let pending = '';
  let length = 0;
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    length += chunk.length;
    if (length > maxStreamChars) throw new Error('Columbus stream exceeds the size limit');
    pending += chunk;
    const blocks = pending.split(separator);
    pending = blocks.pop();
    for (const block of blocks) {
      collect(block);
      if (done || failed) break;
    }
    if (done || failed) break;
  }
  if (!done && !failed && pending) collect(pending);
  if (!done || failed || done.ok === false) return { action: 'unavailable' };

  const sections = [...messages.values()].map(mergedText).filter(text => text.trim());
  const media = new Set([...messages].flatMap(([id, message]) =>
    message.media.size ? [...message.media] : workflowFinals.get(id)?.media ?? []));
  if (!sections.length && !media.size && done.ok === true && !done.finished) {
    for (const [id, result] of workflowFinals) {
      if (hiddenMessages.has(id)) continue;
      if (result.content.trim()) sections.push(result.content);
      for (const url of result.media) media.add(url);
    }
  }
  const mediaUrls = [...media];
  if (!done.finished) {
    for (const question of questions) if (!sections.some(text => text.includes(question))) sections.push(question);
  }
  const reply = sections.join('\n\n');
  const action = done.finished ? 'cancelled' : questions.size ? 'needs_input' : (reply || mediaUrls.length) ? 'completed' : 'empty';
  return { action, ...(reply && { reply }), ...(mediaUrls.length && { mediaUrls }) };
}

export async function requestColumbusTourProducts({ origin, companyId, credential, query, requestId, signal, fetchImpl }) {
  const timeout = AbortSignal.timeout(120_000);
  const response = await fetchImpl(origin + '/api/v1/studio/chat/stream', {
    method: 'POST',
    redirect: 'error',
    headers: {
      'X-OPC-Company-ID': companyId,
      'X-OPC-Client-Request-ID': requestId,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(credential && { Authorization: 'Bearer ' + credential }),
    },
    body: JSON.stringify({ app_id: appId, message: query }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return { action: 'provider_unauthorized' };
    return { action: 'unavailable' };
  }
  return readFinal(response.body);
}
