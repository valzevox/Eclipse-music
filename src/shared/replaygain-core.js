// JavaScript / replaygain-core.js / Node & Browser / ReplayGain, R128 & Gain Composition Service
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseReplayGainCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_MAX_BOOST_DB = 12;
  const DEFAULT_MIN_GAIN_DB = -15;

  function clampGainDb(gainDb, maxBoostDb, minGainDb) {
    const g = Number(gainDb);
    if (!Number.isFinite(g)) return 0;
    const maxB = Number.isFinite(Number(maxBoostDb)) ? Number(maxBoostDb) : DEFAULT_MAX_BOOST_DB;
    const minG = Number.isFinite(Number(minGainDb)) ? Number(minGainDb) : DEFAULT_MIN_GAIN_DB;
    return Math.max(minG, Math.min(maxB, g));
  }

  function loudnessDbToGainDb(loudnessDb, maxBoostDb) {
    const l = Number(loudnessDb);
    if (!Number.isFinite(l)) return 0;
    return clampGainDb(-l, maxBoostDb, DEFAULT_MIN_GAIN_DB);
  }

  function parseDecimalNumber(val) {
    if (val == null || val === '') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    let str = String(val).trim();
    if (!str) return null;
    if (/^[+-]?\d+,\d+$/.test(str)) {
      str = str.replace(',', '.');
    }
    const num = Number(str);
    return Number.isFinite(num) ? num : null;
  }

  function parseGainDb(val) {
    if (val == null || val === '') return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    const str = String(val).trim().replace(/\s*dB$/i, '').trim();
    return parseDecimalNumber(str);
  }

  function parseR128GainDb(val) {
    if (val == null || val === '') return null;
    if (typeof val === 'string' && /dB$/i.test(val.trim())) {
      return parseGainDb(val);
    }
    const num = parseDecimalNumber(val);
    if (num == null) return null;
    return num / 256;
  }

  function parsePeak(val) {
    const num = parseDecimalNumber(val);
    if (num == null || num <= 0) return null;
    return num;
  }

  function readTag(sources, keys) {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const key of keys) {
        if (src[key] != null && src[key] !== '') return src[key];
      }
    }
    return null;
  }

  function extractReplayGainMetadata(track) {
    if (!track || typeof track !== 'object') {
      return {
        trackGainDb: null,
        albumGainDb: null,
        trackPeak: null,
        albumPeak: null,
        r128TrackGainDb: null,
        r128AlbumGainDb: null,
        loudnessDb: null,
      };
    }
    const sources = [track, track.tags, track.metadata, track.replaygain];
    const trackGainDb = parseGainDb(readTag(sources, ['REPLAYGAIN_TRACK_GAIN', 'replaygain_track_gain', 'trackGainDb']));
    const albumGainDb = parseGainDb(readTag(sources, ['REPLAYGAIN_ALBUM_GAIN', 'replaygain_album_gain', 'albumGainDb']));
    const trackPeak = parsePeak(readTag(sources, ['REPLAYGAIN_TRACK_PEAK', 'replaygain_track_peak', 'trackPeak']));
    const albumPeak = parsePeak(readTag(sources, ['REPLAYGAIN_ALBUM_PEAK', 'replaygain_album_peak', 'albumPeak']));
    const r128TrackGainDb = parseR128GainDb(readTag(sources, ['R128_TRACK_GAIN', 'r128_track_gain', 'r128TrackGainDb']));
    const r128AlbumGainDb = parseR128GainDb(readTag(sources, ['R128_ALBUM_GAIN', 'r128_album_gain', 'r128AlbumGainDb']));
    const rawLoudness = readTag(sources, ['loudnessDb']);
    const loudnessDb = rawLoudness != null && Number.isFinite(Number(rawLoudness)) ? Number(rawLoudness) : null;

    return {
      trackGainDb,
      albumGainDb,
      trackPeak,
      albumPeak,
      r128TrackGainDb,
      r128AlbumGainDb,
      loudnessDb,
    };
  }

  function computePeakLimitedGainDb(gainDb, peak, maxBoostDb, minGainDb) {
    const clamped = clampGainDb(gainDb, maxBoostDb, minGainDb);
    const p = parsePeak(peak);
    if (p == null) return { gainDb: clamped, peakLimited: false };
    const maxSafeDb = -20 * Math.log10(p);
    if (clamped > maxSafeDb) {
      const minG = Number.isFinite(Number(minGainDb)) ? Number(minGainDb) : DEFAULT_MIN_GAIN_DB;
      return { gainDb: Math.max(minG, maxSafeDb), peakLimited: true };
    }
    return { gainDb: clamped, peakLimited: false };
  }

  function normalizeMode(mode) {
    const m = String(mode || 'track').trim().toLowerCase();
    if (m === 'off' || m === '0' || m === 'false' || m === 'none') return 'off';
    if (m === 'album') return 'album';
    if (m === 'track-fallback') return 'track-fallback';
    return 'track';
  }

  function composeNormalizationGain(track, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const mode = normalizeMode(opts.mode);
    const preampDb = Number.isFinite(Number(opts.preampDb)) ? Number(opts.preampDb) : 0;
    const maxBoostDb = Number.isFinite(Number(opts.maxBoostDb)) ? Number(opts.maxBoostDb) : DEFAULT_MAX_BOOST_DB;
    const minGainDb = Number.isFinite(Number(opts.minGainDb)) ? Number(opts.minGainDb) : DEFAULT_MIN_GAIN_DB;
    const rmsNormalizeEnabled = Boolean(opts.rmsNormalizeEnabled);
    const rmsGainDb = Number.isFinite(Number(opts.rmsGainDb)) ? Number(opts.rmsGainDb) : 0;

    if (mode === 'off') {
      if (rmsNormalizeEnabled) {
        return {
          gainDb: clampGainDb(rmsGainDb, maxBoostDb, minGainDb),
          source: 'rms',
          mode: 'off',
          peakLimited: false,
        };
      }
      return { gainDb: 0, source: 'off', mode: 'off', peakLimited: false };
    }

    const meta = extractReplayGainMetadata(track);
    let rawGain = null;
    let source = null;
    let peak = null;

    if (mode === 'album' || mode === 'track-fallback') {
      if (meta.albumGainDb != null) {
        rawGain = meta.albumGainDb;
        source = 'replaygain_album';
      } else if (meta.r128AlbumGainDb != null) {
        rawGain = meta.r128AlbumGainDb;
        source = 'r128_album';
      } else if (meta.trackGainDb != null) {
        rawGain = meta.trackGainDb;
        source = 'replaygain_track';
      } else if (meta.r128TrackGainDb != null) {
        rawGain = meta.r128TrackGainDb;
        source = 'r128_track';
      } else if (meta.loudnessDb != null) {
        rawGain = -meta.loudnessDb;
        source = 'loudnessDb';
      }
      peak = meta.albumPeak != null ? meta.albumPeak : meta.trackPeak;
    } else {
      if (meta.trackGainDb != null) {
        rawGain = meta.trackGainDb;
        source = 'replaygain_track';
      } else if (meta.r128TrackGainDb != null) {
        rawGain = meta.r128TrackGainDb;
        source = 'r128_track';
      } else if (meta.albumGainDb != null) {
        rawGain = meta.albumGainDb;
        source = 'replaygain_album';
      } else if (meta.r128AlbumGainDb != null) {
        rawGain = meta.r128AlbumGainDb;
        source = 'r128_album';
      } else if (meta.loudnessDb != null) {
        rawGain = -meta.loudnessDb;
        source = 'loudnessDb';
      }
      peak = meta.trackPeak != null ? meta.trackPeak : meta.albumPeak;
    }

    if (rawGain != null) {
      const limited = computePeakLimitedGainDb(rawGain + preampDb, peak, maxBoostDb, minGainDb);
      return {
        gainDb: limited.gainDb,
        source,
        mode,
        peakLimited: limited.peakLimited,
      };
    }

    if (rmsNormalizeEnabled) {
      return {
        gainDb: clampGainDb(rmsGainDb, maxBoostDb, minGainDb),
        source: 'rms',
        mode,
        peakLimited: false,
      };
    }

    return { gainDb: 0, source: 'none', mode, peakLimited: false };
  }

  return {
    loudnessDbToGainDb,
    parseGainDb,
    parseR128GainDb,
    parsePeak,
    extractReplayGainMetadata,
    computePeakLimitedGainDb,
    composeNormalizationGain,
  };
}));
