const FONT = 'Microsoft YaHei';
const INK = '183449';
const TEAL = '096C62';
const WIDTH = 11.7;
const LEFT = 0.82;
const BOTTOM = 6.96;

// Estimate wrapped lines in ems, but insert a break only at an actual page boundary.
function* pages(value, capacity, limit = Infinity, first) {
  let text = '', lines = 1, used = 0;
  for (const char of String(value ?? '').replace(/\r\n?/g, '\n')) {
    const width = /[ -~]/.test(char) ? 0.65 : 1;
    if (char === '\n' || used + width > (first?.capacity ?? capacity)) {
      if (++lines > (first?.limit ?? limit)) {
        yield { text, lines: lines - 1 };
        first = undefined; // Continuation slides use the full width.
        text = '';
        lines = 1;
        if (char === '\n') { used = 0; continue; }
      }
      used = 0;
    }
    used += width;
    text += char;
  }
  yield { text, lines };
}

function picture(current, { image, imageLayout, heading, text, bullets }) {
  const split = imageLayout !== 'full' && (text?.trim() || bullets?.length);
  const left = imageLayout === 'left';
  const height = BOTTOM - current.y;
  const scale = Math.min(WIDTH * (split ? 0.54 : 1) / image.width, height / image.height);
  const w = image.width * scale, h = image.height * scale;
  const x = split ? (left ? LEFT : LEFT + WIDTH - w) : LEFT + (WIDTH - w) / 2;
  current.slide.addImage({
    data: 'data:' + image.mime + ';base64,' + Buffer.from(image.data).toString('base64'),
    x, y: current.y + (height - h) / 2, w, h, altText: heading,
  });
  if (split) current.column = { x: left ? LEFT + w + 0.48 : LEFT, w: WIDTH - w - 0.48 };
  else current.y = BOTTOM;
}

function text(slide, value, y, h, fontSize, style = {}) {
  slide.addText(value, {
    x: LEFT, y, w: WIDTH, h, margin: 0, fontFace: FONT, fontSize, color: INK, lang: 'zh-CN',
    fit: 'shrink', valign: 'middle', paraSpaceBefore: 0, paraSpaceAfter: 0, ...style,
  });
}

function table({ headers, rows }, current, next) {
  const colW = WIDTH / headers.length;
  const capacity = Math.floor((colW - 0.26) * 72 / 15);
  const height = row => 0.16 + 0.31 * Math.max(...row.map(v => pages(v, capacity).next().value.lines));
  const headH = height(headers);
  let index = 0;
  while (index < rows.length) {
    if (headH + height(rows[index]) > BOTTOM - current.y) current = next();
    const start = index;
    const rowH = [headH];
    let h = headH;
    while (index < rows.length) {
      const size = height(rows[index]);
      if (current.y + h + size > BOTTOM) break;
      rowH.push(size);
      h += size;
      index++;
    }
    if (index === start) throw new RangeError('表格单行内容超出一页，请拆分为多行');
    const data = [headers, ...rows.slice(start, index)].map((row, r) => headers.map((_, col) => ({
      text: String(row[col] ?? ''),
      options: {
        fill: { color: r === 0 ? TEAL : r % 2 ? 'F0F6F5' : 'FFFFFF' },
        color: r === 0 ? 'FFFFFF' : INK, bold: r === 0, align: typeof row[col] === 'number' ? 'right' : 'left',
      },
    })));
    current.slide.addTable(data, {
      x: LEFT, y: current.y, w: WIDTH, h, rowH, autoPage: false,
      margin: [0.06, 0.1, 0.06, 0.1], fontFace: FONT, fontSize: 14, valign: 'middle',
      border: { type: 'solid', pt: 0.5, color: 'D5E6E3' },
    });
    current.y += h;
  }
}

export async function slides({ title, subtitle, sections }, require) {
  const PptxGenJS = require('pptxgenjs');
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.theme = { headFontFace: FONT, bodyFontFace: FONT, lang: 'zh-CN' };
  deck.author = 'Mask';
  deck.title = title;
  const cover = deck.addSlide();
  cover.background = { color: INK };
  cover.addShape(deck.ShapeType.rect, { x: LEFT, y: 0.89, w: 1.05, h: 0.09, fill: { color: '6AE2BD' } });
  text(cover, title, 1.44, 3.36, title.length > 48 ? 34 : 44, { bold: true, color: 'FFFFFF' });
  if (subtitle) text(cover, subtitle, 4.98, 1.74, 18, { color: 'BDEDDD', valign: 'top' });

  for (const section of sections) {
    const { notes, bullets = [], headers, rows, chart } = section;
    const heading = section.heading || title;
    function next() {
      const slide = deck.addSlide();
      const size = heading.length > 54 ? 21 : heading.length > 26 ? 26 : 30;
      const h = Math.max(0.7, pages(heading, Math.floor(740 / size)).next().value.lines * size / 48);
      if (h > 2.1) throw new RangeError('请缩短章节标题');
      text(slide, heading, 0.42, h, size, { bold: true, w: WIDTH - 0.88 });
      text(slide, String(deck.slides.length).padStart(2, '0'), 0.42, h, 15,
        { x: LEFT + WIDTH - 0.76, w: 0.76, align: 'right', bold: true, color: TEAL });
      slide.addShape(deck.ShapeType.line, { x: LEFT, y: h + 0.58, w: WIDTH, h: 0, line: { color: 'B5D8D3', width: 1 } });
      return { slide, y: h + 0.91 };
    }
    let current = next();
    const lineLimit = Math.min(9, Math.floor((BOTTOM - current.y - 0.06) / 0.44));
    if (notes) current.slide.addNotes(notes);
    if (section.image) picture(current, section);
    function paragraph(value, bullet = false) {
      if (!value) return;
      if (current.y + 0.5 > BOTTOM) current = next();
      const first = current.column && {
        capacity: Math.floor(35 * current.column.w / WIDTH) - (bullet ? 2 : 0),
        limit: Math.floor((BOTTOM - current.y - 0.06) / 0.44),
      };
      for (const part of pages(value, 35, lineLimit, first)) {
        const h = part.lines * 0.44 + 0.06;
        if (current.y + h > BOTTOM) current = next();
        text(current.slide, part.text, current.y, h, 20, {
          ...current.column, valign: 'top', lineSpacing: 30, ...(bullet && { bullet: { indent: 24 } }),
        });
        current.y += h + 0.14;
        bullet = false;
      }
    }
    paragraph(section.text);
    for (const item of bullets) paragraph(item, true);
    if (headers && current.column) current = next();
    if (chart) {
      const labels = rows.map(row => String(row[0]));
      const dense = labels.some(label => label.length * labels.length > 50);
      const vertical = chart === 'line' && dense;
      if (BOTTOM - current.y < (dense ? 4.6 : 3.85)) current = next();
      const series = headers.slice(1).map((name, i) => ({ name, labels, values: rows.map(row => row[i + 1]) }));
      current.slide.addChart(deck.ChartType[chart], series, {
        x: LEFT, y: current.y, w: WIDTH, h: BOTTOM - current.y,
        barDir: chart === 'bar' && dense ? 'bar' : 'col', barGrouping: 'clustered',
        chartColors: [TEAL, 'D58431', '486DA6', '973F78'], valGridLine: { color: 'DFEAE8', size: 0.6 },
        showLegend: true, legendPos: vertical ? 'r' : 'b', legendFontFace: FONT, legendFontSize: 13,
        catAxisLabelFontFace: FONT, catAxisLabelFontSize: vertical ? 10 : 12, valAxisLabelFontSize: 12,
        catAxisLabelRotate: vertical ? -90 : 0,
        showCatAxisTitle: true, catAxisTitle: headers[0], catAxisTitleFontFace: FONT, catAxisTitleFontSize: 12,
      });
    } else if (rows?.length) table(section, current, next);
  }
  return Buffer.from(await deck.write({ outputType: 'nodebuffer', compression: true }));
}
