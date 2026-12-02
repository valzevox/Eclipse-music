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

test('P1-5: stable line IDs survive sort, multi-timestamp lines, metadata tags, and negative clamp', () => {
  const raw = '[ti:Test Song]\n[ar:Artist]\n[00:10.00][00:30.00]Chorus\n[00:20.00]Verse\n';
  const parsed = parseLrc(raw);
  assert.equal(parsed.length, 3);
  const chorus2Id = parsed[2].id;
  assert.ok(chorus2Id);

  const updated = setLineTimestamp(parsed, chorus2Id, -500);
  assert.equal(updated[0].id, chorus2Id);
  assert.equal(updated[0].timeMs, 0);
});
