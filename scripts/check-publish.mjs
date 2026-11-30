import { execFileSync } from 'node:child_process';

const forbiddenPaths = [
  /(^|\/)(?:\.openclaw(?:-[^/]+)?|node_modules|data|logs?|sessions|transcripts|knowledge|memory|credentials|openclaw-weixin|workshop-skills)(\/|$)/iu,
  /(^|\/)(?:\.env(?:\..*)?|user\.md|memory\.md|dreams\.md|openclaw\.json(?:\..*)?|accounts\.json)$/iu,
  /\.(?:log|sqlite(?:-.*)?|db(?:-.*)?|zst|jsonl|pem|pfx|key)$/iu,
];
const credentialPatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/u,
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{22,}/u,
  /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{24,}|AKIA[A-Z0-9]{16})\b/u,
  /(?:api[_-]?key|access[_-]?token|client[_-]?secret|authorization|password)["'\s]*[:=]\s*["'](?:Bearer\s+)?[A-Za-z0-9_+\/=-]{24,}/iu,
];

const listing = execFileSync('git', ['ls-files', '--stage', '-z'], { encoding: 'utf8' });
const entries = listing.split('\0').filter(Boolean);
if (entries.length === 0) throw new Error('Stage the release files before checking.');

const violations = [];
for (const entry of entries) {
  const separator = entry.indexOf('\t');
  const [mode, hash, stage] = entry.slice(0, separator).split(' ');
  const file = entry.slice(separator + 1);
  if (mode !== '100644' && mode !== '100755' || stage !== '0' || forbiddenPaths.some((pattern) => pattern.test(file))) {
    violations.push(file);
    continue;
  }

  const blob = execFileSync('git', ['cat-file', 'blob', hash], { maxBuffer: 4 * 1024 * 1024 });
  if (blob.includes(0) || credentialPatterns.some((pattern) => pattern.test(blob.toString('utf8')))) {
    violations.push(file);
  }
}

if (violations.length > 0) {
  console.error('Review or remove restricted paths and credential-like values:', violations.join(', '));
  process.exitCode = 1;
} else {
  console.log('Checked staged text files:', entries.length);
}
