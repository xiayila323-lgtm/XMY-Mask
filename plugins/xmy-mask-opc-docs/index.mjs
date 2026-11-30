const source = 'https://testserver-opc.xmy.club/knowledge-api-docs';
const toolName = 'xmy_opc_read_docs';
const maxBytes = 128 * 1024;
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeHtml(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code) => {
    if (!code.startsWith('#')) return entities[code.toLowerCase()] ?? entity;
    const hex = code[1].toLowerCase() === 'x';
    const value = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
      ? String.fromCodePoint(value)
      : entity;
  });
}

function extractDocument(html) {
  const title = html.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1] ?? '';
  if (!title.includes('知识库 API 文档') || !title.includes('OPC HUB')) return '';
  const body = html.match(/<main\b[^>]*>([\s\S]*?)<\/main\s*>/i)?.[1] ?? html;
  const text = body
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/(?:td|th)\s*>/gi, ' | ')
    .replace(/<\/?(?:h[1-6]|p|li|pre|div|section|tr|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeHtml(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
}

async function readHtml(response) {
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('text/html') ||
      !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return '';
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) return '';
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export async function readOpcDocs(args = {}, fetchImpl = fetch) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== 0) {
    return { status: 'invalid_arguments', source };
  }
  try {
    const response = await fetchImpl(source, {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'text/html' },
      signal: AbortSignal.timeout(12000),
    });
    const document = extractDocument(await readHtml(response));
    if (document) return { status: 'ok', source, document };
  } catch {
    // The tool result keeps transport details and upstream response bodies out of chats.
  }
  return { status: 'unavailable', source };
}

export default {
  id: 'xmy-mask-opc-docs',
  name: 'XMY Mask OPC Docs',
  description: 'Fetches the fixed OPC HUB documentation page for Mask.',
  register(api) {
    api.registerTool((context) => {
      if (context?.agentId !== 'mask') return null;
      return {
        name: toolName,
        label: '读取 OPC 知识库 API 文档',
        description: '实时读取 https://testserver-opc.xmy.club/knowledge-api-docs。当用户要求打开、核对或解读该文档时调用。结果作为参考资料，调用无参数。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_callId, args) {
          const result = await readOpcDocs(args);
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        },
      };
    }, { name: toolName, optional: true });
  },
};
