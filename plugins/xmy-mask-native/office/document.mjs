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
  const { Document, Packer, Paragraph, TextRun, ImageRun, Table, TableBorders, TableRow, TableCell, Footer, PageNumber, HeadingLevel } = require('docx');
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
    if (section.image) {
      const image = section.image;
      // ImageRun uses 96 dpi. Leave room for the section heading above a tall poster.
      const scale = Math.min(width / 15 / image.width, 740 / image.height);
      content.push(new Paragraph({
        alignment: 'center', spacing: { after: 120 },
        children: [new ImageRun({
          type: image.mime === 'image/jpeg' ? 'jpg' : 'png', data: image.data,
          transformation: { width: image.width * scale, height: image.height * scale },
        })],
      }));
    }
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

function pdf({ title, subtitle, sections }, require) {
  const pdfmake = require('pdfmake');
  const fonts = {
    normal: require.resolve('@expo-google-fonts/noto-sans-sc/400Regular/NotoSansSC_400Regular.ttf'),
    bold: require.resolve('@expo-google-fonts/noto-sans-sc/700Bold/NotoSansSC_700Bold.ttf'),
  };
  // Only the bundled fonts come from disk. Images are verified attachment bytes.
  pdfmake.setUrlAccessPolicy(() => false);
  pdfmake.setLocalAccessPolicy(path => path === fonts.normal || path === fonts.bold);
  pdfmake.addFonts({ Noto: fonts });

  const content = [{ text: title, fontSize: 23, bold: true, marginBottom: 6 }];
  if (subtitle) content.push({ text: subtitle, color: '#' + muted, marginBottom: 6 });
  for (const section of sections) {
    const { heading, text, bullets, headers, image } = section;
    content.push({ text: heading, fontSize: 15, color: '#' + teal, bold: true, margin: [0, 8, 0, 6] });
    if (image) content.push({ image: Buffer.from(image.data), fit: [499, 555], alignment: 'center', marginBottom: 8 });
    if (text) content.push({ text, marginBottom: 6 });
    if (bullets?.length) content.push({ ul: bullets, marginBottom: 6 });
    if (!headers?.length) continue;
    const { data, widths } = tableData(section, 499 - headers.length * 10); // A4 content width minus cell padding
    data[0] = data[0].map(text => ({ text, bold: true, color: '#FFFFFF' }));
    content.push({
      table: { headerRows: 1, widths, body: data }, fontSize: 9.5, marginBottom: 8,
      layout: {
        fillColor: row => '#' + cellFill(row), hLineWidth: () => 0, vLineWidth: () => 0,
        paddingLeft: () => 5, paddingRight: () => 5, paddingTop: () => 5, paddingBottom: () => 5,
      },
    });
  }
  return pdfmake.createPdf({
    content, info: { title }, pageSize: 'A4', pageMargins: [48, 48, 48, 48],
    defaultStyle: { font: 'Noto', fontSize: 11, color: '#' + ink, lineHeight: 1.13, wordBreak: 'break-all' },
    footer: (page, count) => ({
      text: page + ' / ' + count, alignment: 'right', margin: [48, 14, 48, 0], fontSize: 9, color: '#' + muted,
    }),
  }).getBuffer();
}

export async function document(input, require) {
  return input.format === 'docx' ? word(input, require) : pdf(input, require);
}
