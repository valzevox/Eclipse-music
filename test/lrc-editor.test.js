const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLrc, shiftLyrics, setLineTimestamp, serializeLrc } = require('../src/shared/lrc-editor');

test('P1-5: parseLrc, shiftLyrics, setLineTimestamp, and serializeLrc round-trip accurately', () => {
  const raw = '[00:12.50]First line\n[00:20.00]Second line\n';
  const parsed = parseLrc(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].timeMs, 12500);
  assert.equal(parsed[0].text, 'First line');

  const shifted = shiftLyrics(parsed, 1500);
  assert.equal(shifted[0].timeMs, 14000);
  assert.equal(shifted[1].timeMs, 21500);

  const reordered = setLineTimestamp(shifted, 1, 5000);
  assert.equal(reordered[0].text, 'Second line');
  assert.equal(reordered[0].timeMs, 5000);

  const out = serializeLrc(reordered);
  assert.ok(out.includes('[00:05.00]Second line'));
  assert.ok(out.includes('[00:14.00]First line'));
});
