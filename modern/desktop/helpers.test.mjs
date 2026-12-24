import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ATTACHMENT_BYTES, sanitizeFilename, validateAttachmentBytes } from './helpers.mjs';

test('sanitizeFilename removes control chars, illegal Windows chars, trailing dots/spaces, and prefixes reserved names', () => {
  assert.equal(sanitizeFilename('  第一委员会\u0000\r\n  '), '第一委员会');
  assert.equal(sanitizeFilename('议题: A/B*C?"<D>|E'), '议题- A-B-C---D--E');
  assert.equal(sanitizeFilename('会议记录...   '), '会议记录');
  assert.equal(sanitizeFilename('...   '), '未命名会议');
  assert.equal(sanitizeFilename(''), '未命名会议');
  assert.equal(sanitizeFilename(null), '未命名会议');
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('con'), '_con');
  assert.equal(sanitizeFilename('NUL.clmeeting'), '_NUL.clmeeting');
  assert.equal(sanitizeFilename('PRN'), '_PRN');
  assert.equal(sanitizeFilename('AUX'), '_AUX');
  assert.equal(sanitizeFilename('COM1'), '_COM1');
  assert.equal(sanitizeFilename('lpt9.txt'), '_lpt9.txt');
  assert.equal(sanitizeFilename('CON1'), 'CON1');
  assert.equal(sanitizeFilename('𠮷野😀\ud800.txt'), '𠮷野😀.txt');
  assert.equal(sanitizeFilename('𠮷'.repeat(121) + '.pdf'), '𠮷'.repeat(116) + '.pdf');
});

test('validateAttachmentBytes accepts valid Uint8Array slices and rejects invalid views or oversized buffers', () => {
  const backing = new Uint8Array([0xff, 0x25, 0x50, 0x44, 0x46, 0xee]).buffer;
  const slice = new Uint8Array(backing, 1, 4);
  const buffer = validateAttachmentBytes(slice);
  assert.equal(buffer.toString('ascii'), '%PDF');

  assert.throws(() => validateAttachmentBytes(new DataView(backing, 0, 4)));
  assert.throws(() => validateAttachmentBytes(new Uint16Array([1, 2])));
  assert.throws(() => validateAttachmentBytes(new Uint8Array(0)));
  const oversized = new Uint8Array(0);
  Object.defineProperty(oversized, 'byteLength', { value: MAX_ATTACHMENT_BYTES + 1 });
  assert.throws(() => validateAttachmentBytes(oversized));
  assert.throws(() => validateAttachmentBytes(null));
});
