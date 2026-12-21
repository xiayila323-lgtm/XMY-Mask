import { Readable } from 'node:stream';

const invalid = () => { throw new Error('Invalid or unsupported Office file'); };
const relationId = attributes => attributes[Object.keys(attributes).find(key => key.endsWith(':id'))];
const tooLarge = () => { throw new RangeError('Office file too large'); };

export const pageSize = 12000;
export function textPage(body, offset, size = pageSize) {
  let end = Math.min(body.length, offset + size);
  if (end < body.length && /[\uD800-\uDBFF]/u.test(body[end - 1])) end--;
  return { text: body.slice(offset, end), nextOffset: end < body.length ? end : null };
}

// Only callers below select parts. Relationship targets never become arbitrary paths.
export async function extract(data, format, require) {
  const { SaxesParser } = require('saxes');
  const zip = await require('jszip').loadAsync(data);
  const files = Object.values(zip.files);
  if (files.length > 4096) tooLarge();
  if (files.some(f => /(?:^|\/)(?:vbaProject\.bin|vbaData\.xml|macrosheets\/)/i.test(f.name) ||
    (f.unsafeOriginalName && f.unsafeOriginalName !== f.name))) invalid();

  let bytes = 0, elements = 0, output = '';
  function write(value) {
    if (output.length + value.length > 2_000_000) tooLarge();
    output += value;
  }
  async function parse(path, { open, text, close }) {
    const file = zip.file(path);
    if (!file) invalid();
    const stack = [];
    const parser = new SaxesParser();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    parser.on('doctype', invalid);
    parser.on('opentag', ({ name, attributes }) => {
      if (++elements > 1_200_000 || stack.length > 128 || name.length > 1024) tooLarge();
      const tag = name.split(':').at(-1);
      open?.(tag, attributes, stack.at(-1));
      stack.push(tag);
    });
    const content = value => text?.(value, stack.at(-1), stack.at(-2));
    parser.on('text', content);
    parser.on('cdata', content);
    parser.on('closetag', () => { const tag = stack.pop(); close?.(tag); });
    // Count actual inflated bytes, including repeated reads, before decoding each chunk.
    for await (const chunk of Readable.wrap(file.nodeStream())) {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024) tooLarge();
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    parser.write(decoder.decode()).close();
  }
  if (zip.file('[Content_Types].xml')) await parse('[Content_Types].xml', {
    open(tag, a) { if (/macroEnabled|vbaProject|macrosheet/i.test(a.ContentType)) invalid(); },
  });
  if (format === 'docx') {
    await documentText(parse, 'word/document.xml', write);
  } else if (format === 'xlsx' || format === 'pptx') {
    const excel = format === 'xlsx';
    const main = excel ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    const links = await relationships(parse, main, excel ? 'worksheets/sheet' : 'slides/slide');
    const parts = [];
    await parse(main, {
      open(tag, a, parent) {
        if (excel ? tag !== 'sheet' || parent !== 'sheets' : tag !== 'sldId' || parent !== 'sldIdLst') return;
        const id = relationId(a);
        if (!excel && !id) return; // PowerPoint section metadata can also contain numeric sldId elements.
        const path = links.get(id);
        if (!path || parts.length >= 1024) invalid();
        parts.push({ name: a.name, path });
      },
    });
    if (excel) await sheets(parse, zip, parts, write);
    else for (const [i, { path }] of parts.entries()) {
      write('第 ' + (i + 1) + ' 页\n');
      const charts = await documentText(parse, path, write);
      if (!charts.length) continue;
      const refs = await relationships(parse, path, 'charts/chart');
      for (const id of charts) if (refs.has(id)) await chartText(parse, refs.get(id), write);
    }
  } else invalid();
  return output;
}

async function relationships(parse, path, kind) {
  const folder = path.split('/')[0];
  const allowed = new RegExp('^(?:/' + folder + '/|' + (kind === 'charts/chart' ? '\\.\\./' : '') + ')(' + kind + '[0-9]+\\.xml)$');
  const links = new Map();
  await parse(path.replace(/([^/]+)$/, '_rels/$1.rels'), {
    open(tag, a) {
      if (tag !== 'Relationship' || (a.TargetMode && a.TargetMode !== 'Internal')) return;
      const match = allowed.exec(a.Target);
      if (match) links.set(a.Id, folder + '/' + match[1]);
    },
  });
  return links;
}

// WordprocessingML and DrawingML share paragraph, text and table element names.
async function documentText(parse, path, write) {
  const charts = [];
  let inCell = false, hasCell = false, paragraph = false;
  await parse(path, {
    open(tag, a, parent) {
      if (tag === 'chart') charts.push(relationId(a));
      if (tag === 'tr') hasCell = false;
      if (tag === 'tc') {
        if (hasCell) write('\t');
        inCell = hasCell = true;
        paragraph = false;
      }
      if (tag === 'p' && inCell) {
        if (paragraph) write(' / ');
        paragraph = true;
      }
      if (tag === 'br' || tag === 'cr') write('\n');
      if (tag === 'tab' && parent === 'r') write('\t');
    },
    text(value, tag) { if (tag === 't') write(value); },
    close(tag) {
      if (tag === 'tc') inCell = false;
      if (tag === 'tr' || (tag === 'p' && !inCell)) write('\n');
    },
  });
  return charts;
}

async function chartText(parse, path, write) {
  let series, field, index;
  await parse(path, {
    open(tag, a) {
      if (tag === 'ser') series = new Map();
      if (['tx', 'cat', 'val', 'xVal', 'yVal'].includes(tag)) field = tag;
      if (tag === 'pt') index = a.idx;
    },
    text(value, tag) {
      if (!series || tag !== 'v' || !field) return;
      const key = field === 'tx' ? 'name' : index;
      const point = series.get(key) ?? ['', ''];
      point[field === 'val' || field === 'yVal' ? 1 : 0] += value;
      series.set(key, point);
    },
    close(tag) {
      if (tag === field) field = null;
      if (tag !== 'ser') return;
      if (series.has('name')) write(series.get('name')[0] + '\n');
      series.delete('name');
      for (const point of series.values()) write(point.join('\t') + '\n');
      series = null;
    },
  });
}

async function sheets(parse, zip, parts, write) {
  const strings = [];
  let value;
  if (zip.file('xl/sharedStrings.xml')) await parse('xl/sharedStrings.xml', {
    open(tag) { if (tag === 'si') value = ''; },
    text(v, tag, parent) { if (tag === 't' && parent !== 'rPh') value += v; },
    close(tag) { if (tag === 'si') strings.push(value); },
  });
  for (const { name, path } of parts) {
    write('工作表：' + name + '\n');
    let column, type, formula, row = 0;
    await parse(path, {
      open(tag, a) {
        if (tag === 'row') {
          column = 0;
          const next = a.r ? Number(a.r) : row + 1;
          if (!Number.isInteger(next) || next <= row || next > 1048576) invalid();
          write('\n'.repeat(next - row - 1));
          row = next;
        }
        if (tag === 'f') formula = true;
        if (tag !== 'c') return;
        let next = column + 1;
        if (a.r) {
          const letters = /^([A-Z]{1,3})[1-9]\d*$/.exec(a.r)?.[1];
          if (!letters) invalid();
          next = [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
          if (next > 16384 || next <= column) invalid();
        }
        write('\t'.repeat(next - column - (column ? 0 : 1)));
        column = next;
        type = a.t;
        value = '';
        formula = false;
      },
      text(v, tag, parent) {
        if (tag === 'v' || (type === 'inlineStr' && tag === 't' && parent !== 'rPh')) value += v;
      },
      close(tag) {
        if (tag === 'row') write('\n');
        if (tag !== 'c') return;
        if (formula && !value) write('[公式未计算]');
        else if (type === 's' && value) write(strings[Number(value)] ?? invalid());
        else if (type === 'b' && value) write(value === '1' ? 'TRUE' : 'FALSE');
        else write(value);
      },
    });
  }
}
