import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { document } from './document.mjs';
import { slides } from './slides.mjs';
import { spreadsheet } from './spreadsheet.mjs';

function plainText({ format, title, subtitle, sections }) {
  const md = format === 'md';
  const parts = [(md ? '# ' : '') + title];
  if (subtitle) parts.push(subtitle);
  for (const { heading, text, bullets, headers, rows } of sections) {
    parts.push((md ? '## ' : '') + heading);
    if (text) parts.push(text);
    if (bullets) parts.push(bullets.map(value => '- ' + value).join('\n'));
    if (headers) {
      const table = [headers, ...rows];
      if (md) table.splice(1, 0, headers.map(() => '---'));
      parts.push(table.map(row => md
        ? '| ' + row.map(v => String(v ?? '').replaceAll('|', '\\|').replace(/\r\n?|\n/g, '<br>')).join(' | ') + ' |'
        : row.join('\t')).join('\n'));
    }
  }
  return Buffer.from(parts.join('\n\n') + '\n');
}

// OpenClaw can snapshot the plugin separately. Resolve dependencies from the installed release.
const { input, pluginDir } = workerData;
const require = createRequire(pluginDir ? join(pluginDir, 'package.json') : import.meta.url);
const render = { pptx: slides, docx: document, pdf: document, xlsx: spreadsheet, csv: spreadsheet, md: plainText, txt: plainText };
let loadingImage = false;
try {
  if (workerData.attachment) {
    const { readInboundAttachment, readLimited } = await import('../personal-data.mjs');
    const { extract, textPage } = await import('./extract.mjs');
    const { stateDirectory, owner, attachment, offset } = workerData;
    // Only the verified reader supplies a workspace root. A model never specifies a path.
    const data = attachment.workspace ? readLimited(attachment.workspace, attachment.path) :
      readInboundAttachment(stateDirectory, owner, attachment);
    const body = ['docx', 'xlsx', 'pptx'].includes(attachment.format) ?
      await extract(data, attachment.format, require) : new TextDecoder('utf-8', { fatal: true }).decode(data);
    parentPort.postMessage(textPage(body, offset));
  } else {
    if (workerData.sources) {
      const { imageSize } = require('image-size');
      const { readPreparedImage } = await import('./inbox.mjs');
      loadingImage = true;
      const images = new Map();
      for (const [id, source] of workerData.sources) {
        const data = readPreparedImage(source);
        const { width, height, type } = imageSize(data);
        if (!['jpg', 'png'].includes(type) || !width || !height) throw Error('Invalid office image');
        images.set(id, { data, width, height, mime: type === 'jpg' ? 'image/jpeg' : 'image/png' });
      }
      for (const part of input.sections) if (part.imageId) part.image = images.get(part.imageId);
      loadingImage = false;
    }
    const data = await render[input.format](input, require);
    parentPort.postMessage({ data });
  }
} catch (error) {
  const errorCode = error.code === 'MODULE_NOT_FOUND' ? 'missing_dependency' : loadingImage ? 'image' :
    error instanceof RangeError ? 'layout' : 'render';
  parentPort.postMessage({ errorCode });
}
