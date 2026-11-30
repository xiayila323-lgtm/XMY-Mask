import { readFile } from 'node:fs/promises';
import { createCompanyClient } from '../plugins/xmy-mask-native/company.mjs';
import { openJournal } from '../plugins/xmy-mask-native/journal.mjs';

if (!process.argv[2]) throw Error('Pass the OpenClaw Mask instance config file');
const config = JSON.parse((await readFile(process.argv[2], 'utf8')).replace(/^\uFEFF/, ''));
const settings = config.plugins?.entries?.['xmy-mask-native']?.config;
if (!settings?.capture?.authorized) throw Error('Capture is disabled for this instance');
const company = createCompanyClient({
  endpoint: settings.companyOrigin,
  credential: process.env.XMY_MASK_COMPANY_SERVICE_KEY,
  binding: settings.binding,
});
if (!company.configured) throw Error('The company adapter has no authorized service credential');
const journal = openJournal(settings.capture.directory, settings.binding.principalId);
try {
  const result = await journal.flush(company.sendEvent);
  console.log(JSON.stringify(result));
  if (result.status === 'retry') process.exitCode = 1;
} finally {
  journal.close();
}
