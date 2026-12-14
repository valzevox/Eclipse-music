const test = require('node:test');
const assert = require('node:assert/strict');
const { formatCount, parseVotes } = require('../src/shared/ryd-core.js');

test('formatCount formats 0, negative, NaN, hundreds, thousands, millions', () => {
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(-5), '0');
  assert.equal(formatCount(NaN), '0');
  assert.equal(formatCount(999), '999');
  assert.equal(formatCount(1500), '1.5K');
  assert.equal(formatCount(2500000), '2.5M');
});

test('parseVotes handles valid, negative, missing, and null inputs', () => {
  assert.deepEqual(parseVotes({ likes: 1234.9, dislikes: 56.2 }), { likes: 1234, dislikes: 56 });
  assert.deepEqual(parseVotes({ likes: -10, dislikes: -1 }), { likes: 0, dislikes: 0 });
  assert.equal(parseVotes({ likes: 10 }), null);
  assert.equal(parseVotes(null), null);
});
