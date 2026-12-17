import { buffer } from 'node:stream/consumers';

const ink = '183449';
const teal = '096C62';
const muted = '506B7B';
const cellFill = (row) => row === 0 ? teal : row % 2 ? 'F0F6F5' : 'FAFCFC';
const paragraphs = (text) => String(text ?? '').split(/\r\n?|\n/);

// Use the same column proportions in Word and PDF. A long remark should not squeeze out every other field.
function tableData({ headers, rows }, width) {
  const data = [headers, ...rows].map(row => headers.map((_, col) => String(row[col] ?? '')));
  const weights = headers.map((_, col) => data.reduce((n, row) => Math.max(n, Math.min(18, row[col].length)), 5));
  const total = weights.reduce((sum, n) => sum + n, 0);
  const widths = weights.map(n => Math.floor(width * (0.5 / headers.length + 0.5 * n / total)));
  widths[weights.indexOf(Math.max(...weights))] += width - widths.reduce((sum, n) => sum + n, 0);
  return { data, widths };
}

function word({ title, subtitle, sections }, require) {
  const { Document, Packer, Paragraph, TextRun, Table, TableBorders, TableRow, TableCell, Footer, PageNumber, HeadingLevel } = require('docx');
  const width = 9986; // A4 minus two 960 twip margins
  const content = [];
  const run = (text, size = 22, color = ink, bold = false) => new TextRun({ text, font: 'Microsoft YaHei', size, color, bold });
  function add(text, { size, color, heading, bullet } = {}) {
    for (const line of paragraphs(text)) {
      content.push(new Paragraph({
        heading, keepNext: Boolean(heading), widowControl: true, bullet: bullet ? { level: 0 } : undefined,
        spacing: { before: heading === HeadingLevel.HEADING_1 ? 240 : 0, after: 120, line: 330 },
        children: [run(line, size, color, Boolean(heading))],
      }));
    }
  }
  add(title, { size: 46, heading: HeadingLevel.TITLE });
  if (subtitle) add(subtitle, { size: 23, color: muted });
  for (const section of sections) {
    if (section.heading) add(section.heading, { size: 30, color: teal, heading: HeadingLevel.HEADING_1 });
    if (section.text) add(section.text);
    for (const bullet of section.bullets ?? []) add(bullet, { bullet: true });
    if (!section.headers?.length) continue;
    const { data, widths } = tableData(section, width);
    content.push(new Table({
      width: { size: width, type: 'dxa' }, columnWidths: widths, layout: 'fixed', borders: TableBorders.NONE,
      margins: { top: 70, bottom: 70, left: 90, right: 90 },
      rows: data.map((row, index) => new TableRow({
        tableHeader: index === 0,
        children: row.map((value, col) => new TableCell({
          width: { size: widths[col], type: 'dxa' }, shading: { fill: cellFill(index) },
          children: paragraphs(value).map(text => new Paragraph({
            children: [run(text, 19, index ? ink : 'FFFFFF', !index)], spacing: { after: 0, line: 288 },
          })),
        })),
      })),
    }));
  }
  const footer = new Footer({ children: [new Paragraph({
    alignment: 'right', children: [new TextRun({ children: [PageNumber.CURRENT, ' / ', PageNumber.TOTAL_PAGES], size: 18, color: muted })],
  })] });
  return Packer.toBuffer(new Document({
    title, sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 960, bottom: 1120, left: 960, right: 960 } } },
      footers: { default: footer }, children: content,
    }],
  }));
}

// PDFKit's automatic tables clip a cell taller than a page. Split by measured lines instead.
function pdfTable(doc, section, width) {
  const { data, widths } = tableData(section, Math.floor(width));
  const left = doc.page.margins.left;
  const bottom = doc.page.maxY();
  const step = 15;
  const pad = 5;
  doc.font('bold').fontSize(9.5);
  function wrap(row) {
    const cells = row.map((value, col) => {
      const lines = [];
      for (const text of paragraphs(value)) {
        let line = '', used = 0;
        for (const char of text) {
          const advance = doc.widthOfString(char);
          if (line && used + advance > widths[col] - 2 * pad) {
            lines.push(line);
            line = '';
            used = 0;
          }
          line += char;
          used += advance;
        }
        lines.push(line);
      }
      return lines;
    });
    return { cells, count: Math.max(...cells.map(lines => lines.length)) };
  }
  let y = doc.y;
  const height = n => step * n + 2 * pad;
  const capacity = () => Math.floor((bottom - y - 2 * pad) / step);
  function draw(row, index, start, count) {
    doc.rect(left, y, width, height(count)).fill('#' + cellFill(index));
    doc.font(index ? 'normal' : 'bold').fillColor(index ? '#' + ink : '#FFFFFF');
    let x = left;
    row.cells.forEach((lines, col) => {
      lines.slice(start, start + count).forEach((line, i) => {
        doc.text(line, x + pad, y + pad + step * i, { lineBreak: false });
      });
      x += widths[col];
    });
    y += height(count);
  }
  const header = wrap(data[0]);
  doc.font('normal');
  const first = wrap(data[1]);
  const pageHeight = bottom - doc.page.margins.top;
  const repeat = height(header.count) + height(1) <= pageHeight;
  function nextPage(index) {
    doc.addPage();
    y = doc.y;
    if (index && repeat) draw(header, 0, 0, header.count);
  }
  const minRowHeight = height(header.count) + height(first.count) <= pageHeight ? height(first.count) : height(1);
  if (bottom - y < height(header.count) + minRowHeight && doc.y > doc.page.margins.top) nextPage(0);
  data.forEach((values, index) => {
    const row = index === 0 ? header : index === 1 ? first : wrap(values);
    if (index && row.count > capacity() && height(row.count) + height(header.count) <= pageHeight) nextPage(index);
    for (let start = 0; start < row.count;) {
      if (capacity() < 1) nextPage(index);
      const count = Math.min(capacity(), row.count - start);
      draw(row, index, start, count);
      start += count;
    }
  });
  doc.x = left;
  doc.y = y + 8;
}

function pdf({ title, subtitle, sections }, require) {
  const PDFDocument = require('pdfkit');
  const doc = new PDFDocument({ size: 'A4', margin: 48, bufferPages: true, info: { Title: title } });
  doc.registerFont('normal', require.resolve('@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf'));
  doc.registerFont('bold', require.resolve('@expo-google-fonts/noto-sans-sc/700Bold/NotoSansSC_700Bold.ttf'));
  const left = doc.page.margins.left;
  const width = doc.page.width - 2 * left;
  const bottom = doc.page.maxY();
  function add(text, size, color, bold = false, bullet = false) {
    const inset = bullet ? 14 : 0;
    doc.font(bold ? 'bold' : 'normal').fontSize(size).fillColor('#' + color);
    const options = { width: width - inset, lineGap: 2.5 };
    const need = bold ? doc.heightOfString(text, options) + 24 : doc.currentLineHeight(true) + options.lineGap;
    if (doc.y + need > bottom && doc.y > doc.page.margins.top) doc.addPage();
    if (bullet) doc.circle(left + 4, doc.y + 9, 1.8).fill('#' + teal).fillColor('#' + color);
    doc.text(text, left + inset, doc.y, options);
    doc.y += 6;
  }
  add(title, 23, ink, true);
  if (subtitle) add(subtitle, 11.5, muted);
  for (const section of sections) {
    if (section.heading) {
      doc.y += 8;
      add(section.heading, 15, teal, true);
    }
    if (section.text) add(section.text, 11, ink);
    for (const item of section.bullets ?? []) add(item, 11, ink, false, true);
    if (section.headers?.length) pdfTable(doc, section, width);
  }
  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    doc.moveTo(left, bottom + 10).lineTo(left + width, bottom + 10).lineWidth(0.5).stroke('#C6D9D7');
    const page = (i + 1) + ' / ' + count;
    doc.font('normal').fontSize(9).fillColor('#' + muted);
    doc.text(page, left + width - doc.widthOfString(page), bottom + 16, { lineBreak: false });
  }
  doc.end();
  return buffer(doc);
}

export async function document(input, require) {
  return input.format === 'docx' ? word(input, require) : pdf(input, require);
}
