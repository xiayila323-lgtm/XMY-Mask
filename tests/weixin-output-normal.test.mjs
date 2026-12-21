import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardReplyPayload, guardText, guardWechatItems, redactDiagnostic } from '../plugins/xmy-mask-native/weixin/output.mjs';

test('WeChat keeps public links, Markdown headings, course titles and quotes intact', () => {
  const examples = [
    '周末亲子游报名 https://example.com/travel?from=wechat&day=6#details',
    '看这里 http://example.org/周末游',
    '# 周末亲子游\n[报名入口](https://example.com/travel)\n人均 5000 元，电话 13800000000',
    '欢迎参加\r\n# 长沙周末活动\r\n周六上午出发',
    '> # Summer in Changsha',
    '# Bali $499',
    '# ID photo',
    'Git 入门课程\nPython 基础课',
    '# Git 入门课程',
    '$ 499 / 人',
  ];
  const reports = [];
  for (const text of examples) {
    const report = row => reports.push(row);
    assert.deepEqual(guardText(text, report), { content: text, replaced: false }, text);
    const payload = { text, mediaUrl: 'poster.png' };
    assert.deepEqual(guardReplyPayload(payload, {}, { report }), payload);
    const items = [{ type: 1, text_item: { text } }, { type: 2 }];
    assert.deepEqual(guardWechatItems(items, report), items);
  }
  assert.equal(reports.length, 0);
});

test('a public link or heading cannot hide a local path, terminal command or diagnostic', () => {
  for (const raw of [
    String.raw`文件在C:\Users\owner\report.xlsx`,
    '报告 D:/work/report.pdf',
    'file:///tmp/report.pdf',
    'file://fileserver/internal/report.docx',
    '请查看 /var/private/report',
    'git status', 'npm run build', 'python -m pip list',
    '# whoami', '# ls -l', '# sudo systemctl status', '# git status', '# wget https://example.org',
    '# uname -a', 'python 行程.py', 'PS C:\\Tools> git status',
    '> # openclaw gateway status', '# echo hello', '$ pwd',
    'TypeError: example', 'at Object.writeFileSync (node:fs:2436:35)',
  ]) {
    const text = '# 活动资料\nhttps://example.com/info\n' + raw;
    assert.equal(guardText(text).replaced, true, raw);
  }
});

test('credentials in links and runtime secrets are still withheld and redacted', () => {
  const value = 'private-fixture-value';
  for (const link of [
    'https://example.com/?access_token=' + value,
    'https://example.com/?from=wx&token=' + value,
    'https://example.com/?X-Amz-Signature=' + value,
    ...['sign', 'sig', 'q-signature', 'x-cos-signature', 'auth_key'].map(k => 'https://example.com/?' + k + '=' + value),
    'https://name:' + value + '@example.com/list',
  ]) {
    assert.equal(guardText(link).replaced, true);
    assert.ok(!redactDiagnostic(link).includes(value));
  }
  assert.equal(guardText('https://example.com/' + value, undefined, 'weixin', [value]).replaced, true);
});
