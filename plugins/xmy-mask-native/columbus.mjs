import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const maxStreamChars = 4 * 1024 * 1024;
const separator = /\r?\n\r?\n/u;
const finalEvents = new Set(['chunk', 'final_summary', 'final_summary_chunk', 'workflow_step', 'workflow_pending_input', 'done', 'error']);

export function readOpcSetting(stateDirectory, key, env = process.env) {
  if (stateDirectory) {
    try {
      const value = parseEnv(readFileSync(join(stateDirectory, '.env'), 'utf8'))[key];
      if (value !== undefined) return value || undefined;
    } catch (error) {
      if (error.code !== 'ENOENT') return undefined;
    }
  }
  return env[key];
}

export function readColumbusToken(stateDirectory, env) {
  return readOpcSetting(stateDirectory, 'XMY_MASK_OPC_TOKEN', env);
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

function sseEvent(block) {
  let name;
  const lines = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /u, ''));
  }
  if (name === 'workflow_route' || name === 'workflow_step_chunk') {
    if (lines.some(line => line.trim())) return { name };
    return;
  }
  if (!finalEvents.has(name)) return;
  const data = JSON.parse(lines.join('\n'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid OPC event');
  return { name, data };
}

function attachment(item, explicit) {
  const source = item?.url ?? item?.download_url ?? item?.src ?? item?.href;
  if (typeof source !== 'string') return;
  const url = URL.parse(source);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  const type = String(item.type ?? item.kind ?? '').toLowerCase();
  const mime = String(item.mime_type ?? item.mime ?? '').split(';')[0].trim().toLowerCase();
  if (type === 'image' || mime.startsWith('image/')) return url.href;
  if (!['file', 'document', 'audio', 'video'].includes(type) && !/^(?:application|audio|video|text)\//u.test(mime) &&
      !(explicit && !type && (item.download_url || item.name || item.file_name || item.filename ||
        /\.(?:docx|xlsx|pptx|pdf|md|txt|csv|tsv|png|jpe?g|gif|webp|mp3|mp4|m4a|wav|webm)$/iu.test(url.pathname)))) return;
  let name = item.name ?? item.file_name ?? item.filename;
  if (typeof name !== 'string' || !name.trim()) {
    name = url.pathname.split('/').pop();
    try { name = decodeURIComponent(name); } catch { /* Keep the original file name. */ }
  }
  return { url: url.href, name, mime };
}

function associate(entry, source) {
  if (!source) return;
  if (entry.source && entry.source !== source) entry.ambiguous = true;
  else entry.source = source;
}

// OPC may encode the visible content/media groups as a JSON string inside a message.
// Read only presentation fields, never node state, customer records or model metadata.
function finalContent(data, media = new Map()) {
  const sections = [];
  function visit(value, depth = 0, includeText = true) {
    if (!value || depth > 8) return;
    if (typeof value === 'string') {
      if (/^\s*[[{]/u.test(value)) {
        try { return visit(JSON.parse(value), depth + 1, includeText); } catch { /* Ordinary prose. */ }
      }
      if (includeText && value.trim()) sections.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1, includeText);
      return;
    }
    if (value.data_only || (value.role && value.role !== 'assistant')) return;
    const attached = [];
    for (const item of [value, value.media, value.attachments].flat()) {
      const file = !item?.data_only && (!item?.role || item.role === 'assistant') && attachment(item, item !== value);
      if (!file) continue;
      const url = file.url ?? file;
      const entry = media.get(url) ?? { file };
      const label = [item.product_name, item.title, item.caption, item.alt, value.product_name, value.title,
        item.name, item.file_name, item.filename]
        .find(field => typeof field === 'string' && field.trim());
      if (label && label !== file.name) entry.label ??= label;
      media.set(url, entry);
      attached.push(entry);
    }
    const count = sections.length;
    // A separate group can carry files even when display_messages already provided the text.
    for (const group of [value.display_messages, value.content_media, value.contentMedia, value.messages,
      value.content ?? value.text ?? value.answer ?? value.message]) {
      visit(group, depth + 1, includeText && sections.length === count);
    }
    // Preserve a nested display group's actual caption. An array's position
    // alone says nothing about which product an image belongs to.
    if (depth && attached.length) {
      const caption = includeText ? (sections.length === count + 1 && sections[count]) : value.content ?? value.text;
      if (typeof caption === 'string' && caption.trim()) {
        for (const entry of attached) associate(entry, caption);
      }
    }
  }
  visit(data);
  return { content: sections.join('\n\n'), media };
}

function collectAttachments({ media, attachments }, target) {
  if (media || attachments) finalContent({ media, attachments }, target);
}

function updateSnapshot(message, data) {
  const { content, media } = finalContent(data);
  // Preserve split fragments, but don't relabel a replaced product's old images.
  if (content && message.content && !content.startsWith(message.content)) message.media.clear();
  for (const [url, item] of media) message.media.set(url, item);
  if (content && content !== message.content) {
    message.content = content;
    message.deltas = '';
  }
}

function mergedText({ content, deltas }) {
  if (deltas.startsWith(content)) return deltas;
  if (content.startsWith(deltas) || content.endsWith(deltas)) return content;
  return content + deltas;
}

export async function readOpcResult(body, { signal, onProgress, inputs } = {}) {
  const messages = new Map();
  const workflowFinals = new Map();
  const hiddenMessages = new Set();
  const questions = new Set();
  const agentMedia = new Map();
  let agentText = '';
  let workflow = false;
  let done;
  let failed = false;

  function collect(block) {
    const event = sseEvent(block);
    if (!event) return;
    const { name, data } = event;
    if (name === 'error') { failed = true; return; }
    if (name === 'done') { done = data; return; }
    onProgress?.();
    if (!data) return;
    const id = data.message_id;
    if (name === 'workflow_step') workflow = true;
    if (data.data_only === true) {
      hiddenMessages.add(id);
      messages.delete(id);
      workflowFinals.delete(id);
      return;
    }
    if (name === 'workflow_pending_input') {
      if (typeof data.question === 'string' && data.question.trim()) questions.add(data.question);
      return;
    }
    if (data.role && data.role !== 'assistant') return;
    if (name === 'chunk') {
      const delta = data.delta ?? data.content ?? data.text;
      if (typeof delta === 'string') agentText += delta;
      collectAttachments(data, agentMedia);
      return;
    }
    if (typeof id !== 'string' || !id) return;
    if (name === 'workflow_step') {
      if (data.final_output === true && data.role === 'assistant' && data.status === 'completed') {
        const result = workflowFinals.get(id) ?? { content: '', media: new Map() };
        updateSnapshot(result, data);
        workflowFinals.set(id, result);
      }
      return;
    }
    if (name === 'final_summary') hiddenMessages.delete(id);
    if (hiddenMessages.has(id)) return;
    const message = messages.get(id) ?? { content: '', deltas: '', media: new Map() };
    if (name === 'final_summary_chunk') {
      if (typeof data.delta === 'string') message.deltas += data.delta;
      collectAttachments(data, message.media);
    } else {
      updateSnapshot(message, data);
    }
    messages.set(id, message);
  }

  let pending = '';
  let length = 0;
  for await (const chunk of body.pipeThrough(new TextDecoderStream(), { signal })) {
    length += chunk.length;
    if (length > maxStreamChars) throw new Error('OPC stream exceeds the size limit');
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

  const visible = messages.size ? messages : workflowFinals;
  const visibleDone = !done.finished && !done.data_only && (!done.role || done.role === 'assistant')
    && (!done.message_id || (!hiddenMessages.has(done.message_id) && (!visible.size || visible.has(done.message_id))));
  if (visibleDone && typeof done.question === 'string' && done.question.trim()) questions.add(done.question);
  const sections = [];
  const media = new Map();
  function append({ content, media: items }) {
    if (content.trim()) sections.push(content);
    for (const [url, entry] of items) {
      entry.source ??= content;
      const previous = media.get(url);
      if (previous?.ambiguous) entry.ambiguous = true;
      associate(entry, previous?.source);
      media.set(url, entry);
    }
  }
  for (const [id, message] of messages) {
    const step = workflowFinals.get(id);
    const result = finalContent(mergedText(message), message.media);
    if (step) {
      result.content ||= step.content;
      for (const [url, item] of result.media) {
        const prior = step.media.get(url);
        if (prior) {
          item.label ??= prior.label;
          item.source ??= prior.source;
        }
      }
      result.media = new Map([...step.media, ...result.media]);
    }
    append(result);
  }
  if (!sections.length && !media.size && done.ok === true && !done.finished) {
    for (const [id, result] of workflowFinals) {
      if (!hiddenMessages.has(id)) append(result);
    }
    // A plain agent stream can end without a workflow final or a summary.
    if (!workflow && !hiddenMessages.size && !messages.size && visibleDone) {
      const { display_messages, content_media, media, attachments, answer, content } = done;
      const result = finalContent({ display_messages, content_media, media, attachments, content: answer || content }, agentMedia);
      append(result);
      if (!result.content && !questions.size) append(finalContent(agentText));
    }
  }
  if (!done.finished) {
    if (visible.size && visibleDone) collectAttachments(done, media);
    for (const question of questions) if (!sections.some(text => text.includes(question))) sections.push(question);
  }
  const mediaUrls = [];
  const files = [];
  // OPC can echo uploaded originals and previews alongside the actual edit.
  function resource(value) {
    const url = URL.parse(value);
    if (!url) return;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:sign|signature|token|expires|ossaccesskeyid|x-(?:oss|amz|cos)-.*)$/iu.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.href;
  }
  const references = inputs && new Set(inputs.flatMap(item => [item.content, item.preview_url, item.thumb_url])
    .filter(Boolean).map(resource));
  function withoutInputs(text) {
    if (!references || !text) return text;
    return text.replace(/https?:\/\/[^\s<>"'，。！？；）：】)]+/giu,
      link => references.has(resource(link)) ? '' : link).trim();
  }
  const reply = withoutInputs(sections.join('\n\n'));
  const mediaHints = new Map();
  const viewOnly = [];
  for (const [url, { file, label, source, ambiguous }] of media) {
    if (references?.has(resource(url))) continue;
    if (ambiguous) {
      viewOnly.push(typeof file === 'string' ? { url, image: true } : file);
      continue;
    }
    (typeof file === 'string' ? mediaUrls : files).push(file);
    const group = source && source !== reply && reply.includes(source) ? source : undefined;
    if (label || group) mediaHints.set(url, { ...(label && { label: withoutInputs(label) }), ...(group && { source: withoutInputs(group) }) });
  }
  const action = done.finished ? 'cancelled' : questions.size ? 'needs_input' :
    (reply || mediaUrls.length || files.length || viewOnly.length) ? 'completed' : 'empty';
  return { action, ...(reply && { reply }), ...(mediaUrls.length && { mediaUrls }), ...(files.length && { files }),
    ...(mediaHints.size && { mediaHints }), ...(viewOnly.length && { viewOnly }) };
}
