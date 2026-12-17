import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import JSZip from 'jszip';
import { SaxesParser } from 'saxes';
import { createOfficeTool } from '../plugins/xmy-mask-native/office/tool.mjs';
import { extract } from '../plugins/xmy-mask-native/office/extract.mjs';

const require = createRequire(import.meta.url);
const table = { heading: '季度明细', headers: ['月份', '成交额'], rows: [['九月', 0], ['十月', 120], ['十一月', 280.5]] };
const input = { title: '门店经营 & 活动回顾', subtitle: '示例数据', sections: [
  { heading: '本期进展', text: '补充资料 <待确认>。', bullets: ['核对数据', '安排复盘'] }, table,
] };

function fixture(t) {
  const temp = realpathSync(tmpdir());
  const root = mkdtempSync(join(temp, 'mask-office-'));
  t.after(() => { if (dirname(root) === temp) rmSync(root, { recursive: true, force: true }); });
  const files = [];
  const tool = createOfficeTool({ workspace: () => root, submit(path) {
    assert.equal(dirname(path), root);
    files.push(readFileSync(path));
    return 'submitted';
  } });
  const call = async (args, signal) => JSON.parse((await tool.execute('test', args, signal)).content[0].text);
  async function create(args) {
    const before = files.length;
    const response = await call(args);
    assert.equal(response.delivery, 'submitted', JSON.stringify(response));
    assert.equal(files.length, before + 1);
    assert.equal(response.bytes, files.at(-1).length);
    assert.equal(response.filename.endsWith('.' + args.format), true);
    return files.at(-1);
  }
  return { create, call, files, root };
}

async function verifiedZip(buffer) {
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  for (const part of zip.file(/\.(xml|rels)$/u)) {
    new SaxesParser().write(await part.async('string')).close();
  }
  return zip;
}

test('Word emits editable paragraphs, a table and a footer, PDF embeds Chinese fonts', async t => {
  const { create } = fixture(t);
  const doc = await create({ ...input, format: 'docx' });
  const zip = await verifiedZip(doc);
  assert.match(await zip.file('word/document.xml').async('string'), /<w:tbl>/u);
  assert.ok(zip.file(/word\/footer\d+\.xml/u).length);
  const text = await extract(doc, 'docx', require);
  for (const expected of [input.title, '核对数据', '补充资料 <待确认>。', '九月\t0', '十一月\t280.5']) assert.ok(text.includes(expected));
  const pdf = await create({ ...input, format: 'pdf' });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.match(pdf.toString('latin1'), /\/FontFile[23]/u);
  assert.match(pdf.toString('latin1'), /%%EOF\s*$/u);
});

test('mentor reviews and updated action plans share the Word tool without replacing earlier drafts', async t => {
  const { create, root, call } = fixture(t);
  const base = { title: '周末经营复盘', format: 'docx' };
  const review = await create({ ...base, sections: [{ heading: '现场反馈', text: '三位家长到场。' }] });
  const [first] = readdirSync(root);
  const original = await verifiedZip(review);
  assert.doesNotMatch(await original.file('word/document.xml').async('string'), /<w:tbl>|90天/u);
  const plan = await create({ ...base, sections: [
    { heading: '已有资源', headers: ['器材', '场地'], rows: [['手机 & 支架', '<室外> | 室内']] },
    { heading: '本周安排', headers: ['时间', '动作'], rows: [['周六', '教家长拍照'], ['收到反馈后', '确认意愿']] },
    { heading: '本次指标', headers: ['利润', '预算（元）', '活动'], rows: [['未提供', 0, '1 场']] },
  ] });
  const zip = await verifiedZip(plan);
  const xml = await zip.file('word/document.xml').async('string');
  assert.equal(xml.match(/<w:tblHeader\/>/gu)?.length, 3);
  const body = await extract(plan, 'docx', require);
  for (const value of ['手机 & 支架\t<室外> | 室内', '收到反馈后\t确认意愿', '未提供\t0\t1 场']) assert.ok(body.includes(value));
  assert.equal((await call({ ...base, sections: [{ heading: '空章节' }] })).code, 'invalid_input');
  assert.equal(readdirSync(root).length, 2);
  assert.deepEqual(readFileSync(join(root, first)), review);
});

test('long Chinese PDF tables flow across pages and user text cannot become a file or link', async t => {
  const { create } = fixture(t);
  const pdf = await create({ format: 'pdf', title: '活动回访', sections: [{
    heading: '客户反馈', headers: ['来源', '备注'],
    rows: [['https://example.invalid/', '跨页文本'.repeat(1000)], ['周末', '末行']],
  }] });
  const bytes = pdf.toString('latin1');
  assert.ok(bytes.match(/\/Type \/Page\b/gu)?.length >= 2);
  assert.doesNotMatch(bytes, /\/(URI|EmbeddedFile)\b/u);
});

test('PowerPoint keeps slide notes, editable chart data, and all rows across pages', async t => {
  const { create } = fixture(t);
  const deck = await create({ ...input, format: 'pptx', sections: [
    { ...table, chart: 'bar', notes: '请展示成交额变化' },
    { ...table, chart: 'line' },
    { ...table, rows: Array.from({ length: 44 }, (_, i) => ['记录' + (i + 1), i]) },
  ] });
  const zip = await verifiedZip(deck);
  assert.ok(zip.file(/^ppt\/slides\/slide\d+\.xml$/u).length >= 6);
  assert.equal(zip.file(/^ppt\/charts\/chart\d+\.xml$/u).length, 2);
  assert.match(await zip.file('ppt/notesSlides/notesSlide2.xml').async('string'), /请展示成交额变化/u);
  const text = await extract(deck, 'pptx', require);
  assert.match(text, /十一月\t280\.5/u);
  assert.match(text, /记录44\t43/u);
});

test('Excel supports separate sheets and cached totals, text stays literal across exports', async t => {
  const { create } = fixture(t);
  const sections = [
    { ...table, totals: ['成交额'] },
    { ...table, heading: '季度明细', rows: [['=2+3', -15], ['001', null]] },
    { heading: '空列对齐', headers: ['姓名', '电话', '备注', '人数'], rows: [['示例', null, null, 0]] },
  ];
  const xlsx = await create({ ...input, format: 'xlsx', sections });
  const zip = await verifiedZip(xlsx);
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(sheet, /<f>SUM\(B4:B6\)<\/f><v>400.5<\/v>/u);
  assert.match(sheet, /autoFilter/u);
  assert.doesNotMatch(await zip.file('xl/worksheets/sheet2.xml').async('string'), /<f>/u);
  const text = await extract(xlsx, 'xlsx', require);
  assert.match(text, /合计\t400\.5/u);
  assert.match(text, /季度明细 \(2\)/u);
  assert.match(text, /=2\+3\t-15/u);
  assert.match(text, /示例\t\t\t0/u);
  const csv = await create({ title: '表', format: 'csv', sections: [sections[1]] });
  assert.equal(csv.toString(), '\uFEFF"月份","成交额"\r\n"\'=2+3","-15"\r\n"001",""\r\n');
  const md = await create({ ...input, format: 'md' });
  const txt = await create({ ...input, format: 'txt' });
  assert.match(md.toString(), /## 季度明细\n\n\| 月份 \| 成交额 \|/u);
  assert.match(txt.toString(), /九月\t0/u);
});

test('the model cannot pass a recipient, paths, executable formulas, illegal XML, or incompatible content', async t => {
  const { call, root } = fixture(t);
  for (const overrides of [
    { to: 'someone' }, { path: '../file' }, { title: '坏\0标题' }, { format: 'exe' },
    { sections: [{ ...table, rows: [['五月', { formula: 'ABC' }]] }] },
    { sections: [{ ...table, totals: ['月份'] }] },
    { sections: [{ ...table, rows: [['六月']] }] },
    { format: 'pptx', sections: [{ ...table, chart: 'bar', rows: [['六月', '无']] }] },
  ]) assert.equal((await call({ title: '导出', format: 'xlsx', sections: [table], ...overrides })).code, 'invalid_input');
  await assert.rejects(call({ ...input, format: 'docx' }, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(readdirSync(root), []);
});

test('Office extraction ignores external data and rejects macros, DTD and damaged packages', async () => {
  const external = new JSZip();
  external.file('xl/workbook.xml', '<workbook><sheets><sheet name="test" r:id="r1"/></sheets></workbook>');
  external.file('xl/_rels/workbook.xml.rels',
    '<Relationships><Relationship Id="r1" TargetMode="External" Target="worksheets/sheet1.xml"/></Relationships>');
  external.file('xl/worksheets/sheet1.xml', '<worksheet/>');
  await assert.rejects(extract(await external.generateAsync({ type: 'nodebuffer' }), 'xlsx', require));
  for (const [name, value] of [['word/vbaProject.bin', 'unsafe'], ['word/document.xml', '<!DOCTYPE test><test/>'],
    ['word/document.xml', '<doc>']]) {
    const zip = new JSZip();
    zip.file('word/document.xml', '<document/>');
    zip.file(name, value);
    await assert.rejects(extract(await zip.generateAsync({ type: 'nodebuffer' }), 'docx', require));
  }
  await assert.rejects(extract(Buffer.from('not a zip'), 'xlsx', require));
});
