import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const formats = ['pptx', 'docx', 'xlsx', 'pdf', 'csv', 'md', 'txt'];
const heading = { type: 'string', minLength: 1, maxLength: 80 };
const section = {
  type: 'object', additionalProperties: false, required: ['heading'],
  properties: {
    heading, text: { type: 'string' }, bullets: { type: 'array', items: { type: 'string' } },
    imageId: { type: 'string', description: '在 Word、PPT 或 PDF 本节嵌入本人 JPEG/PNG 原图。填 xmy_mask_office_read 的图片 id 或数字人候选 readId，不能填路径或网址。' },
    imageLayout: { type: 'string', enum: ['left', 'right', 'full'], description: '仅 PPT 插图可选，图居左、居右或单独大图展示。' },
    headers: { type: 'array', items: heading, description: '表头，和 rows 一起使用。' },
    rows: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } },
      description: '二维数据，每行与表头等长。金额等用数字，编号用字符串，缺值用 null。' },
    totals: { type: 'array', items: heading, description: '仅 Excel，需要合计的数值列的表头名称。' },
    chart: { type: 'string', enum: ['bar', 'line'], description: '仅 PPT，用表格生成图表。首列分类，其余 1–4 列为数字，最多 12 行。' },
    notes: { type: 'string', description: '仅 PPT，演讲者备注。' },
  },
};
const parameters = {
  type: 'object', additionalProperties: false, required: ['format', 'title', 'sections'],
  properties: {
    format: { type: 'string', enum: formats }, title: heading, subtitle: { type: 'string', maxLength: 140 },
    sections: { type: 'array', minItems: 1, maxItems: 100, items: section,
      description: '每项是一个章节、PPT 内容页或 Excel 工作表。表格文件只填 heading、headers、rows 和可选 totals。CSV 只填一张表。' },
  },
};

const validText = (v, n = 32767) => typeof v === 'string' && v.length <= n && v.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(v);
const label = v => validText(v, 80) && v.trim().length > 0;
const known = (o, schema) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every(k => Object.hasOwn(schema.properties, k));
const cell = v => v === null || typeof v === 'boolean' || Number.isFinite(v) || validText(v);

function validate(input) {
  if (!known(input, parameters) || !formats.includes(input.format) || !label(input.title) ||
      (input.subtitle !== undefined && !validText(input.subtitle, 140)) ||
      !Array.isArray(input.sections) || !input.sections.length || input.sections.length > 100) {
    return '请提供支持的格式、标题和 1 至 100 个章节。标题最多 80 字，副标题最多 140 字。';
  }
  if (JSON.stringify(input).length > 500_000) return '单份文件内容过长，请按章节拆分。';
  const ppt = input.format === 'pptx';
  const sheet = ['xlsx', 'csv'].includes(input.format);
  if (input.format === 'csv' && (input.sections.length !== 1 || input.subtitle)) return 'CSV 只保存一张数据表，多个工作表请用 Excel。';
  for (const part of input.sections) {
    if (!known(part, section) || !label(part.heading)) return '请给每个章节或工作表提供 80 字以内的标题。';
    const { text, bullets, headers, rows, chart, notes, totals } = part;
    if ((text !== undefined && !validText(text)) ||
        (bullets !== undefined && (!Array.isArray(bullets) || !bullets.every(v => validText(v) && v.trim()))) ||
        (notes !== undefined && (!ppt || !validText(notes)))) return '请检查正文和要点，演讲备注仅适用于 PPT。';
    if (sheet && (text || bullets?.length)) return '工作表请用表头和数据行表达内容。';
    if (part.imageId !== undefined && (!['docx', 'pdf', 'pptx'].includes(input.format) ||
        typeof part.imageId !== 'string' || !part.imageId.trim())) return 'Word、PPT 或 PDF 插图请使用本人图片的文件 id。';
    if (part.imageLayout !== undefined && (!ppt || !part.imageId || !section.properties.imageLayout.enum.includes(part.imageLayout))) {
      return '图片版式只适用于带图的 PPT 页面。';
    }
    if (!sheet && !text?.trim() && !bullets?.length && !rows?.length && !part.imageId) return '请补充章节正文、要点、插图或表格数据。';
    if (!sheet && [headers, rows, chart, totals].every(v => v === undefined)) continue;
    const columns = ppt ? 8 : sheet ? 128 : 12;
    if (!Array.isArray(headers) || !headers.length || headers.length > columns || !headers.every(label) ||
        !Array.isArray(rows) || (!sheet && !rows.length) || (ppt && rows.length > 100) ||
        !rows.every(row => Array.isArray(row) && row.length === headers.length && row.every(cell))) {
      return '表头与数据列数需一致，最多 ' + columns + ' 列。PPT 每节最多 100 行。单元格仅填写文字、数字、布尔值或 null。';
    }
    if (chart !== undefined && (!ppt || !['bar', 'line'].includes(chart) || headers.length < 2 ||
        headers.length > 5 || rows.length > 12 || rows.some(row =>
          !label(row[0]) || row[0].length > 12 || !row.slice(1).every(Number.isFinite)))) {
      return 'PPT 图表需要 1 至 12 行数据，第一列为不超过 12 字的分类，其后 1 至 4 列为数字。';
    }
    if (totals !== undefined && (input.format !== 'xlsx' || !Array.isArray(totals) ||
        totals.length > headers.length || new Set(totals).size !== totals.length || totals.some(name => {
          const i = headers.indexOf(name);
          return i < 0 || headers.lastIndexOf(name) !== i || rows.some(row => row[i] !== null && !Number.isFinite(row[i]));
        }))) return 'Excel 合计请指定唯一的数值列名，缺失数据用 null。';
  }
}

// Run outside the Gateway event loop, with no credentials or outbound capability.
export async function runOffice(job, pluginDir, signal) {
  const stop = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
  stop.throwIfAborted();
  const worker = new Worker(new URL('./render.mjs', import.meta.url), {
    workerData: { ...job, pluginDir }, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  const { promise, resolve, reject } = Promise.withResolvers();
  const cancel = () => reject(stop.reason);
  stop.addEventListener('abort', cancel, { once: true });
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', () => reject(new Error('Office worker stopped')));
  try {
    return await promise;
  } finally {
    stop.removeEventListener('abort', cancel);
    await worker.terminate();
  }
}

const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const failure = (code, reply) => result({ delivery: 'not_submitted', code, reply });

export function createOfficeTool({ pluginDir, workspace, submit, prepareImages }) {
  return {
    name: 'xmy_mask_office', label: '制作并发送办公文件',
    description: '在本人工作区新建并发送可编辑的 PowerPoint、Word、Excel 或 PDF、CSV、Markdown、TXT 文件到当前微信。按需求写完整内容，每份文件调用一次。submitted 后不要重复发送，仅在文件全部提交且没有待答问题时用 NO_REPLY 结束。',
    parameters,
    async execute(_id, input, signal) {
      const reason = validate(input);
      if (reason) return failure('invalid_input', reason);
      let phase = 'workspace';
      try {
        signal?.throwIfAborted();
        const root = await workspace();
        const ids = [...new Set(input.sections.map(part => part.imageId).filter(Boolean))];
        let sources, originals;
        if (ids.length) {
          phase = 'image';
          originals = await prepareImages(ids, signal);
          await originals.verify();
          sources = new Map(ids.map((id, i) => {
            const { mime, source } = originals.images[i];
            if (!['image/jpeg', 'image/png'].includes(mime)) throw Error('Unsupported office image');
            return [id, source];
          }));
          // Buffers are outside the worker heap. Budget originals, encoded copies and the output archive.
          const imageBytes = input.sections.reduce((n, s) => n + (s.imageId ? sources.get(s.imageId).size : 0), 0);
          const available = process.availableMemory();
          if (available > 0 && 4 * imageBytes > available) {
            return failure('image_size', '当前可用内存不足以处理这批原图，请按章节分份制作，保留原图。');
          }
        }
        phase = 'render';
        const { data, errorCode } = await runOffice({ input, sources }, pluginDir, signal);
        if (errorCode === 'image') return failure('image', '图片无法解读，请核对 JPEG 或 PNG 原件，文件未发送。');
        if (errorCode === 'missing_dependency') return failure(errorCode, '当前服务缺少文件生成组件，未生成附件。');
        if (errorCode === 'layout') return failure(errorCode, '内容超出版面，请缩短标题或拆分较长的表格行。');
        if (!data?.length) return failure('render', '本次文件生成失败，未发送附件。');
        const stem = Array.from(input.title.replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, 48).join('');
        const filename = (stem || 'Mask') + '-' + randomUUID().slice(0, 8) + '.' + input.format;
        const path = join(root, filename);
        phase = 'workspace';
        await originals?.verify();
        if (root !== await workspace()) throw new Error('Workspace changed');
        signal?.throwIfAborted();
        phase = 'save';
        await writeFile(path, data, { flag: 'wx', mode: 0o600, signal });
        phase = 'delivery';
        signal?.throwIfAborted();
        const delivery = await submit(path, signal);
        return result({ delivery, filename, bytes: data.length,
          ...(delivery === 'unconfirmed' && { reply: '文件已生成，微信发送结果未确认，请先核对收件，避免重复发送。' }) });
      } catch {
        signal?.throwIfAborted();
        return failure(phase, {
          image: '插图不可用，请核对本人可用的 JPEG 或 PNG 原图，文件未发送。',
          workspace: '当前微信工作区不可用，未发送附件。', render: '本次文件生成未完成，未发送附件。',
          save: '文件保存失败，未发送附件。', delivery: '无法确认当前会话与附件归属，未发送附件。',
        }[phase]);
      }
    },
  };
}
