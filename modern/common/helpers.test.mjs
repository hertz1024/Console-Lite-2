import assert from 'node:assert/strict';
import test from 'node:test';
import { detectFileSignature, isValidBmpHeader } from './file-signature.js';
import { createPinyinTrie, resolvePinyinAC, sortSeatNamesByPinyin } from './pinyin.js';
import { decodeMarkdownBytes, isValidMarkdownBytes, renderSafeMarkdown } from './markdown.js';

test('file signatures compare raw bytes and respect a sliced view', () => {
  for (const [header, mime] of [
    ['%PDF-1.7', 'application/pdf'], ['GIF89a', 'image/gif'], ['RIFF1234WEBP', 'image/webp'],
    ['\x89PNG\r\n\x1a\n', 'image/png'], ['\xff\xd8\xff', 'image/jpeg'],
  ]) {
    const view = Buffer.from('X' + header, 'latin1').subarray(1);
    assert.equal(detectFileSignature(view), mime);
    assert.equal(detectFileSignature(view.subarray(0, -1)), null);
    view[0] ^= 0x80;
    assert.equal(detectFileSignature(view), null);
  }
  const bmp = Buffer.alloc(20).subarray(2);
  bmp.write('BM');
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  assert.equal(isValidBmpHeader(bmp, 60), true);
  assert.equal(isValidBmpHeader(bmp), false);
});

test('sortSeatNamesByPinyin sorts ASCII before Chinese and orders Chinese by pinyin', () => {
  const input = ['中国', '法国', 'USA', '德国', '俄罗斯', 'UK', '阿根廷'];
  assert.deepEqual(
    sortSeatNamesByPinyin(input),
    ['UK', 'USA', '阿根廷', '德国', '俄罗斯', '法国', '中国'],
  );
  // 保持原数组不被修改
  assert.equal(input[0], '中国');
});

test('pinyin trie resolves full pinyin, initials, heteronyms, and Chinese prefix', () => {
  const trie = createPinyinTrie(['中国', '中非共和国', '重庆', '美国', '法国', 'UK']);
  assert.deepEqual(resolvePinyinAC(trie, 'zg'), ['中国']);
  assert.deepEqual(resolvePinyinAC(trie, 'zhongg'), ['中国']);
  assert.deepEqual(resolvePinyinAC(trie, 'zfg'), ['中非共和国']);
  assert.deepEqual(resolvePinyinAC(trie, 'cq'), ['重庆']);
  assert.deepEqual(resolvePinyinAC(trie, 'chongq'), ['重庆']);
  assert.deepEqual(resolvePinyinAC(trie, '中'), ['中国', '中非共和国']);
  assert.deepEqual(resolvePinyinAC(trie, 'uk'), ['UK']);
  assert.deepEqual(resolvePinyinAC(trie, ''), []);
  assert.deepEqual(resolvePinyinAC(trie, 'zg', 0), []);
  assert.deepEqual(resolvePinyinAC(trie, 'zg', -2), []);

  // 非 BMP 代理对与长多音词规范读音
  const extTrie = createPinyinTrie(['😀测试', '重庆长乐银行']);
  assert.deepEqual(resolvePinyinAC(extTrie, '😀cs'), ['😀测试']);
  assert.deepEqual(resolvePinyinAC(extTrie, 'cq'), ['重庆长乐银行']);
});

test('renderSafeMarkdown strips raw HTML and blocks unsafe links or external images', () => {
  const html = renderSafeMarkdown([
    '# 决议草案 1.1',
    '',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(2)>',
    '[安全链接](https://example.org/doc)',
    '[危险链接](javascript:alert(3))',
    '[异常协议](https:foo)',
    '[锚点链接](#section)',
    '![外链图片](https://evil.test/track.png)',
    '',
    '- 条款 **一**',
  ].join('\n'));
  assert.match(html, /<h1>决议草案 1\.1<\/h1>/);
  assert.doesNotMatch(html, /<script>/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img\b/i);
  assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.match(html, /href="https:\/\/example\.org\/doc"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /href="https:foo"/i);
  assert.doesNotMatch(html, /href="#/i);
  assert.match(html, /\[外链图片\]/);
  assert.match(html, /<strong>一<\/strong>/);
});

test('isValidMarkdownBytes validates UTF-8 text and rejects NUL or invalid UTF-8', () => {
  const valid = new TextEncoder().encode('\uFEFF# 标题\n正文');
  assert.equal(isValidMarkdownBytes(valid), true);
  assert.equal(decodeMarkdownBytes(valid), '# 标题\n正文');
  assert.equal(isValidMarkdownBytes(new Uint8Array([0x23, 0x00, 0x41])), false);
  assert.equal(isValidMarkdownBytes(new Uint8Array([0xff, 0xfe, 0x00])), false);
  assert.equal(isValidMarkdownBytes(new Uint8Array([])), false);
});
