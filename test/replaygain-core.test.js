const test = require('node:test');
const assert = require('node:assert/strict');
const { loudnessDbToGainDb } = require('../src/shared/replaygain-core.js');

test('loudnessDbToGainDb negates loudness and clamps to [-15, maxBoostDb]', () => {
  assert.equal(loudnessDbToGainDb(-14), 12);
  assert.equal(loudnessDbToGainDb(3), -3);
  assert.equal(loudnessDbToGainDb(-30), 12);
  assert.equal(loudnessDbToGainDb(20), -15);
  assert.equal(loudnessDbToGainDb(-14, 15), 14);
  assert.equal(loudnessDbToGainDb(NaN), 0);
});
