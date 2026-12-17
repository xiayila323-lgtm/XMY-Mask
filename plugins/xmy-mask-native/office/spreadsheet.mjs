function sheetName(name, used) {
  const base = name.replace(/[*?:/\\[\]\p{Cc}]+/gu, ' ').replace(/^['\s]+|['\s]+$/gu, '') || '工作表';
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? '' : ' (' + i + ')';
    // ExcelJS counts UTF-16 units. Do not leave half an emoji at the cut.
    const candidate = base.slice(0, 31 - suffix.length).replace(/['\s\uD800-\uDBFF]+$/u, '') + suffix;
    const key = candidate.toLowerCase();
    if (key === 'history' || used.has(key)) continue;
    used.add(key);
    return candidate;
  }
}

function csvField(value) {
  let text = String(value ?? '');
  // CSV has no cell types. Escape formula prefixes even after invisible characters.
  if (typeof value === 'string' && !/^-\d+(?:\.\d+)?$/u.test(text) &&
      /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function lineWidths(value) {
  return String(value ?? '').split(/\r\n?|\n/u).map(line => line.replace(/[^\x20-\x7e]/gu, 'xx').length);
}

function fittedHeight(text, available, size = 11) {
  const lines = lineWidths(text).reduce((sum, n) => sum + Math.max(1, Math.ceil(n * size / (11 * available))), 0);
  return Math.min(409, lines * (size + 6) + 6);
}

function style(row, count, fill, color, bold, size = 11) {
  for (let i = 1; i <= count; i++) {
    const cell = row.getCell(i);
    cell.font = { name: 'Microsoft YaHei', size, bold, color: { argb: 'FF' + color } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + fill } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  }
}

function writeSheet(sheet, title, subtitle, { heading, headers, rows, totals = [] }) {
  const count = headers.length;
  const formats = headers.map((header, index) => {
    const column = sheet.getColumn(index + 1);
    const widest = rows.reduce((n, row) => Math.max(n, ...lineWidths(row[index])), Math.max(...lineWidths(header)) + 3);
    column.width = Math.max(count === 1 ? 38 : 16, Math.min(48, widest + 5));
    const decimals = rows.some(row => typeof row[index] === 'number' && !Number.isInteger(row[index]));
    return decimals ? '#,##0.00######;[Red]-#,##0.00######' : '#,##0;[Red]-#,##0';
  });
  function banner(text, size, fill, color) {
    const row = sheet.addRow([text]);
    if (count > 1) sheet.mergeCells(row.number, 1, row.number, count);
    row.height = Math.max(size + 18, fittedHeight(text, sheet.columns.reduce((n, col) => n + col.width, 0) - 3, size));
    style(row, 1, fill, color, size > 11, size);
  }
  banner(heading && heading !== title ? title + ' · ' + heading : title, 16, '183449', 'FFFFFF');
  if (subtitle) banner(subtitle, 11, 'E8F3F1', '365765');
  const header = sheet.addRow(headers);
  header.height = Math.max(28, ...headers.map((name, i) => fittedHeight(name, sheet.getColumn(i + 1).width - 6)));
  style(header, count, '096C62', 'FFFFFF', true);
  sheet.views = [{ state: 'frozen', ySplit: header.number, showGridLines: false }];
  sheet.autoFilter = {
    from: { row: header.number, column: 1 },
    to: { row: header.number + rows.length, column: count },
  };
  sheet.pageSetup.printTitlesRow = '1:' + header.number;
  for (const [index, values] of rows.entries()) {
    // ExcelJS treats strings as literal text. Only the generated totals below may be formulas.
    const row = sheet.addRow(values);
    style(row, count, index % 2 ? 'EDF5F4' : 'FAFCFC', '183449', false);
    row.height = 23;
    values.forEach((value, i) => {
      if (typeof value === 'number') row.getCell(i + 1).numFmt = formats[i];
      if (typeof value !== 'string') return;
      row.height = Math.max(row.height, fittedHeight(value, sheet.getColumn(i + 1).width - 3));
    });
  }
  if (!totals.length) return;
  const total = sheet.addRow([]);
  total.height = 27;
  style(total, count, 'CDECE6', '07584E', true);
  const label = headers.findIndex(name => !totals.includes(name));
  if (label >= 0) total.getCell(label + 1).value = '合计';
  headers.forEach((name, i) => {
    if (!totals.includes(name)) return;
    const col = sheet.getColumn(i + 1).letter;
    const range = col + (header.number + 1) + ':' + col + (total.number - 1);
    const sum = rows.reduce((n, row) => n + (row[i] ?? 0), 0);
    const cell = total.getCell(i + 1);
    cell.value = { formula: rows.length ? 'SUM(' + range + ')' : 'SUM(0)', result: Number(sum.toPrecision(15)) };
    cell.numFmt = formats[i];
  });
}

export async function spreadsheet({ format, title, subtitle, sections }, require) {
  if (format === 'csv') {
    if (sections.length !== 1 || sections[0].totals?.length) throw new Error('CSV 只支持单张表，含合计公式请使用 Excel。');
    const [{ headers, rows }] = sections;
    return Buffer.from('\uFEFF' + [headers, ...rows].map(row => row.map(csvField).join(',')).join('\r\n') + '\r\n');
  }
  if (format !== 'xlsx') throw new Error('表格格式无效');
  const { Workbook } = require('exceljs');
  const workbook = new Workbook();
  workbook.creator = 'Mask';
  workbook.title = title;
  const names = new Set();
  for (const section of sections) {
    const sheet = workbook.addWorksheet(sheetName(section.heading || title, names), {
      pageSetup: { orientation: section.headers.length > 5 ? 'landscape' : 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    writeSheet(sheet, title, subtitle, section);
  }
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
