const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loudnessDbToGainDb,
  parseR128GainDb,
  computePeakLimitedGainDb,
  composeNormalizationGain,
} = require('../src/shared/replaygain-core.js');

test('loudnessDbToGainDb negates loudness and clamps to [-15, maxBoostDb]', () => {
  assert.equal(loudnessDbToGainDb(-14), 12);
  assert.equal(loudnessDbToGainDb(3), -3);
  assert.equal(loudnessDbToGainDb(-30), 12);
  assert.equal(loudnessDbToGainDb(20), -15);
  assert.equal(loudnessDbToGainDb(-14, 15), 14);
  assert.equal(loudnessDbToGainDb(NaN), 0);
});

test('parseR128GainDb decodes Q7.8 fixed-point and dB strings', () => {
  assert.equal(parseR128GainDb('-512'), -2);
  assert.equal(parseR128GainDb(256), 1);
  assert.equal(parseR128GainDb('-3.5 dB'), -3.5);
  assert.equal(parseR128GainDb(null), null);
});

test('composeNormalizationGain handles Track/Album modes and fallbacks', () => {
  const track = {
    REPLAYGAIN_TRACK_GAIN: '-4.2 dB',
    REPLAYGAIN_ALBUM_GAIN: '-6.5 dB',
    loudnessDb: -10,
  };
  const trackRes = composeNormalizationGain(track, { mode: 'track' });
  assert.equal(trackRes.gainDb, -4.2);
  assert.equal(trackRes.source, 'replaygain_track');

  const albumRes = composeNormalizationGain(track, { mode: 'album' });
  assert.equal(albumRes.gainDb, -6.5);
  assert.equal(albumRes.source, 'replaygain_album');

  const fallbackRes = composeNormalizationGain({ loudnessDb: -8 }, { mode: 'album' });
  assert.equal(fallbackRes.gainDb, 8);
  assert.equal(fallbackRes.source, 'loudnessDb');

  const r128Res = composeNormalizationGain({ R128_ALBUM_GAIN: '-768' }, { mode: 'album' });
  assert.equal(r128Res.gainDb, -3);
  assert.equal(r128Res.source, 'r128_album');
});

test('computePeakLimitedGainDb and composeNormalizationGain prevent clipping', () => {
  const peakRes = computePeakLimitedGainDb(10, 0.5, 12);
  assert.equal(peakRes.peakLimited, true);
  assert.ok(Math.abs(peakRes.gainDb - (-20 * Math.log10(0.5))) < 1e-6);

  const track = {
    REPLAYGAIN_TRACK_GAIN: '+8.0 dB',
    REPLAYGAIN_TRACK_PEAK: '0.8',
  };
  const composed = composeNormalizationGain(track, { mode: 'track' });
  assert.equal(composed.peakLimited, true);
  assert.ok(composed.gainDb < 2.0);
});

test('composeNormalizationGain prevents double normalization with RMS Normalize', () => {
  const withRg = composeNormalizationGain(
    { REPLAYGAIN_TRACK_GAIN: '-3.0 dB' },
    { mode: 'track', rmsNormalizeEnabled: true, rmsGainDb: 5 }
  );
  assert.equal(withRg.gainDb, -3.0);
  assert.equal(withRg.source, 'replaygain_track');

  const withoutRg = composeNormalizationGain(
    {},
    { mode: 'track', rmsNormalizeEnabled: true, rmsGainDb: 5 }
  );
  assert.equal(withoutRg.gainDb, 5);
  assert.equal(withoutRg.source, 'rms');

  const offMode = composeNormalizationGain(
    { REPLAYGAIN_TRACK_GAIN: '-3.0 dB' },
    { mode: 'off', rmsNormalizeEnabled: true, rmsGainDb: 4 }
  );
  assert.equal(offMode.gainDb, 4);
  assert.equal(offMode.source, 'rms');
});

test('applyReplayGain routes to setReplayGainDb(db, deckId) and not setNormalizeGainDb', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'modules', 'port-features.js'), 'utf8');

  const rgCalls = [];
  const normCalls = [];
  const listeners = {};
  const origWindow = global.window;
  const origDocument = global.document;
  const origLocalStorage = global.localStorage;

  try {
    global.localStorage = {
      getItem: (k) => (k === 'eclipse_replaygain_mode' ? 'track' : null),
      setItem: () => {},
    };
    global.document = {
      getElementById: () => null,
      addEventListener: () => {},
    };
    global.window = {
      EclipseReplayGainCore: require('../src/shared/replaygain-core.js'),
      audioEngine: {
        setReplayGainDb: (db, deckId) => rgCalls.push({ db, deckId }),
        setNormalizeGainDb: (db) => normCalls.push(db),
      },
      addEventListener: (ev, fn) => { listeners[ev] = fn; },
    };

    new Function(src)();

    const res = global.window.EclipseReplayGain.apply(
      { REPLAYGAIN_TRACK_GAIN: '-4.5 dB' },
      'deckB'
    );
    assert.equal(res.gainDb, -4.5);
    assert.deepEqual(rgCalls, [{ db: -4.5, deckId: 'deckB' }]);
    assert.deepEqual(normCalls, []);
  } finally {
    global.window = origWindow;
    global.document = origDocument;
    global.localStorage = origLocalStorage;
  }
});
