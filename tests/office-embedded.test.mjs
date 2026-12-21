import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import JSZip from 'jszip';
import { document } from '../plugins/xmy-mask-native/office/document.mjs';
import { slides } from '../plugins/xmy-mask-native/office/slides.mjs';

const require = createRequire(import.meta.url);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPgzEnizEkCAAU2Aa/nZ8oZAAAAAElFTkSuQmCC', 'base64');
const image = { data: Uint8Array.from(png), mime: 'image/png', width: 2, height: 1 };
const title = '周末活动';
const section = { heading: '路线与集合点', text: '周六上午见', image };

test('Word embeds the original at its aspect ratio alongside editable text, and PDF contains the image', async () => {
  const file = { title, sections: [section] };
  const zip = await JSZip.loadAsync(await document({ ...file, format: 'docx' }, require));
  assert.deepEqual(await zip.file(/^word\/media\/.*\.png$/u)[0].async('nodebuffer'), png);
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /<w:t[^>]*>周六上午见<\/w:t>/u);
  const [, w, h] = xml.match(/<wp:extent cx="(\d+)" cy="(\d+)"/u);
  assert.equal(Number(w), 2 * Number(h));
  const pdf = await document({ ...file, format: 'pdf' }, require);
  assert.match(pdf.toString('latin1'), /\/Subtype \/Image\b/u);
});

function bounds(xml) {
  const [, x, y, w, h] = xml.match(/<a:off x="(\d+)" y="(\d+)"\/>\s*<a:ext cx="(\d+)" cy="(\d+)"/u).map(Number);
  assert.ok(x + w <= 13.34 * 914400 && y + h <= 7.5 * 914400);
  return { x, y, w, h };
}

test('PPT keeps text separate from pictures, with full-width continuations for tables, charts and prose', async () => {
  const table = { headers: ['月份', '人数'], rows: [['六月', 12]] };
  const zip = await JSZip.loadAsync(await slides({ title, sections: [
    { ...section, imageLayout: 'left', notes: '讲解路线', ...table },
    { ...section, ...table, chart: 'bar' },
    { ...section, imageLayout: 'full', bullets: ['图后说明'] },
    { heading: '长文', image, text: '周末集合'.repeat(220) + '结束' },
  ] }, require));
  const parts = zip.file(/^ppt\/slides\/slide\d+\.xml$/u);
  const page = n => zip.file('ppt/slides/slide' + n + '.xml').async('string');
  const originals = zip.file(/^ppt\/media\/.*\.png$/u);
  assert.equal(originals.length, 4);
  for (const item of originals) assert.deepEqual(await item.async('nodebuffer'), png);
  for (const n of [2, 4, 6]) {
    const xml = await page(n);
    const picture = bounds(xml.match(/<p:pic>.*?<\/p:pic>/su)[0]);
    assert.ok(Math.abs(picture.w - 2 * picture.h) <= 1);
    if (n === 6) {
      assert.doesNotMatch(xml, /周六上午见/u);
      assert.match(await page(7), /周六上午见.*图后说明/su);
    } else {
      const body = bounds(xml.match(/<p:sp>.*?<\/p:sp>/gsu).find(s => s.includes('<a:t>周六上午见</a:t>')));
      assert.ok(n === 2 ? picture.x + picture.w < body.x : body.x + body.w < picture.x);
    }
  }
  assert.match(await zip.file('ppt/notesSlides/notesSlide2.xml').async('string'), /讲解路线/u);
  assert.match(await page(3), /<a:tbl>/u);
  assert.match(await page(5), /<c:chart /u);
  assert.match(await page(8), /周末集合/u);
  assert.doesNotMatch(await page(parts.length), /<p:pic>/u);
  let prose = '';
  for (let n = 8; n <= parts.length; n++) {
    for (const [, value] of (await page(n)).matchAll(/<a:t>([^<]+)<\/a:t>/gu)) {
      if (value !== '长文' && !/^\d+$/u.test(value)) prose += value;
    }
  }
  assert.equal(prose, '周末集合'.repeat(220) + '结束');
});
