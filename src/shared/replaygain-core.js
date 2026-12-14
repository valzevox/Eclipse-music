// JavaScript / replaygain-core.js / Node & Browser / Track Loudness Gain Calculator
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseReplayGainCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function loudnessDbToGainDb(loudnessDb, maxBoostDb) {
    const l = Number(loudnessDb);
    if (!Number.isFinite(l)) return 0;
    const maxB = Number.isFinite(Number(maxBoostDb)) ? Number(maxBoostDb) : 12;
    const gain = -l;
    return Math.max(-15, Math.min(maxB, gain));
  }

  return { loudnessDbToGainDb };
}));
