// JavaScript / peq-core.js / Node & Browser / Parametric EQ Core & Equalizer APO Parser
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipsePeqCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const VALID_TYPES = new Set(['PK', 'LSC', 'HSC', 'HP', 'LP']);
  const TYPE_ALIASES = {
    PK: 'PK',
    PEQ: 'PK',
    PEAKING: 'PK',
    LSC: 'LSC',
    LS: 'LSC',
    LOWSHELF: 'LSC',
    HSC: 'HSC',
    HS: 'HSC',
    HIGHSHELF: 'HSC',
    HP: 'HP',
    HPQ: 'HP',
    HIGHPASS: 'HP',
    LP: 'LP',
    LPQ: 'LP',
    LOWPASS: 'LP'
  };

  const VALID_CHANNELS = new Set(['LR', 'L', 'R']);
  const LEGACY_10_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const LEGACY_3_FREQS = [100, 1000, 10000];

  function clamp(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function bwOctToQ(bw) {
    const b = Number(bw);
    if (!Number.isFinite(b) || b <= 0) return 1.41;
    const pow = Math.pow(2, b);
    const denom = pow - 1;
    if (denom <= 0) return 1.41;
    return Math.sqrt(pow) / denom;
  }

  function normalizeType(type) {
    if (!type) return 'PK';
    const key = String(type).trim().toUpperCase().replace(/[^A-Z]/g, '');
    return TYPE_ALIASES[key] || 'PK';
  }

  function normalizeChannel(channel) {
    if (!channel) return 'LR';
    const c = String(channel).trim().toUpperCase();
    if (c === 'ALL' || c === 'STEREO' || c === 'L R' || c === 'LR') return 'LR';
    if (c === 'L' || c === 'LEFT') return 'L';
    if (c === 'R' || c === 'RIGHT') return 'R';
    return 'LR';
  }

  function normalizeBand(band, index) {
    const b = band && typeof band === 'object' ? band : {};
    const type = normalizeType(b.type);
    const isPass = type === 'HP' || type === 'LP';
    const id = b.id != null && String(b.id).trim() !== ''
      ? String(b.id).trim()
      : `band_${index + 1}`;
    return {
      id,
      type,
      frequency: clamp(b.frequency != null ? b.frequency : b.fc, 10, 24000, 1000),
      gain: isPass ? 0 : clamp(b.gain, -24, 24, 0),
      q: clamp(b.q, 0.05, 30, isPass ? 0.707 : 1.41),
      order: Math.max(1, Math.min(8, Math.round(clamp(b.order, 1, 8, 2)))),
      channel: normalizeChannel(b.channel),
      enabled: b.enabled !== false
    };
  }

  function normalizeConfig(config) {
    const cfg = config && typeof config === 'object' ? config : {};
    const rawBands = Array.isArray(cfg.bands) ? cfg.bands : [];
    const bands = rawBands.map((b, i) => normalizeBand(b, i));
    const autoPreamp = Boolean(cfg.autoPreamp);
    const preamp = autoPreamp
      ? computeAutoPreamp(bands)
      : clamp(cfg.preamp, -24, 24, 0);
    return {
      preamp,
      autoPreamp,
      bands
    };
  }

  function computeBandMagnitudeDb(band, freq, sampleRate) {
    if (!band || !band.enabled) return 0;
    const f0 = band.frequency;
    const fs = sampleRate || 48000;
    if (f0 <= 0 || f0 >= fs / 2) return 0;

    const w0 = (2 * Math.PI * f0) / fs;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const q = Math.max(0.05, band.q || 1.41);
    const alpha = sinW0 / (2 * q);
    const A = Math.pow(10, (band.gain || 0) / 40);

    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;

    if (band.type === 'PK') {
      b0 = 1 + alpha * A;
      b1 = -2 * cosW0;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cosW0;
      a2 = 1 - alpha / A;
    } else if (band.type === 'LSC') {
      const sqrtA2Alpha = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) - (A - 1) * cosW0 + sqrtA2Alpha);
      b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
      b2 = A * ((A + 1) - (A - 1) * cosW0 - sqrtA2Alpha);
      a0 = (A + 1) + (A - 1) * cosW0 + sqrtA2Alpha;
      a1 = -2 * ((A - 1) + (A + 1) * cosW0);
      a2 = (A + 1) + (A - 1) * cosW0 - sqrtA2Alpha;
    } else if (band.type === 'HSC') {
      const sqrtA2Alpha = 2 * Math.sqrt(A) * alpha;
      b0 = A * ((A + 1) + (A - 1) * cosW0 + sqrtA2Alpha);
      b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
      b2 = A * ((A + 1) + (A - 1) * cosW0 - sqrtA2Alpha);
      a0 = (A + 1) - (A - 1) * cosW0 + sqrtA2Alpha;
      a1 = 2 * ((A - 1) - (A + 1) * cosW0);
      a2 = (A + 1) - (A - 1) * cosW0 - sqrtA2Alpha;
    } else {
      return 0;
    }

    const w = (2 * Math.PI * freq) / fs;
    const cosW = Math.cos(w);
    const sinW = Math.sin(w);
    const cos2W = Math.cos(2 * w);
    const sin2W = Math.sin(2 * w);

    const numRe = b0 + b1 * cosW + b2 * cos2W;
    const numIm = -(b1 * sinW + b2 * sin2W);
    const denRe = a0 + a1 * cosW + a2 * cos2W;
    const denIm = -(a1 * sinW + a2 * sin2W);

    const numMag2 = numRe * numRe + numIm * numIm;
    const denMag2 = denRe * denRe + denIm * denIm;
    if (denMag2 <= 0 || numMag2 <= 0) return 0;
    return 10 * Math.log10(numMag2 / denMag2);
  }

  function computeAutoPreamp(bands) {
    if (!Array.isArray(bands) || bands.length === 0) return 0;
    const enabled = bands.filter((b) => b && b.enabled && b.type !== 'HP' && b.type !== 'LP');
    if (enabled.length === 0) return 0;

    let maxBoostDb = 0;
    const steps = 96;
    const minLog = Math.log10(20);
    const maxLog = Math.log10(20000);
    for (let i = 0; i <= steps; i++) {
      const freq = Math.pow(10, minLog + ((maxLog - minLog) * i) / steps);
      let totalDb = 0;
      for (let j = 0; j < enabled.length; j++) {
        totalDb += computeBandMagnitudeDb(enabled[j], freq, 48000);
      }
      if (totalDb > maxBoostDb) {
        maxBoostDb = totalDb;
      }
    }
    if (maxBoostDb <= 0) return 0;
    return -Math.min(24, Math.round(maxBoostDb * 10) / 10);
  }

  function parseApoText(text) {
    const errors = [];
    const warnings = [];
    const bands = [];
    let preamp = 0;
    let currentChannel = 'LR';

    if (typeof text !== 'string') {
      return {
        preamp: 0,
        bands: [],
        errors: [{ line: 1, text: String(text || ''), message: 'Input must be a string' }],
        warnings
      };
    }

    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      // Preamp: -4.5 dB
      const preampMatch = trimmed.match(/^Preamp:\s*([+-]?\d+(?:\.\d+)?)\s*(?:dB)?\s*$/i);
      if (preampMatch) {
        const val = Number(preampMatch[1]);
        if (!Number.isFinite(val) || val < -24 || val > 24) {
          errors.push({ line: lineNum, text: raw, message: 'Preamp out of range (-24 to +24 dB)' });
        } else {
          preamp = val;
        }
        continue;
      }
      if (/^Preamp:/i.test(trimmed)) {
        errors.push({ line: lineNum, text: raw, message: 'Invalid Preamp syntax' });
        continue;
      }

      // Channel: L | R | LR | all
      const chanMatch = trimmed.match(/^Channel:\s*(.+)$/i);
      if (chanMatch) {
        const tok = chanMatch[1].trim().toUpperCase();
        if (tok === 'L' || tok === 'LEFT') {
          currentChannel = 'L';
        } else if (tok === 'R' || tok === 'RIGHT') {
          currentChannel = 'R';
        } else if (tok === 'LR' || tok === 'L R' || tok === 'ALL' || tok === 'STEREO') {
          currentChannel = 'LR';
        } else {
          errors.push({ line: lineNum, text: raw, message: `Unsupported Channel: ${chanMatch[1].trim()}` });
        }
        continue;
      }

      // Filter <n>: ON|OFF <TYPE> Fc <freq> Hz [Gain <g> dB] [Q <q> | BW Oct <bw>]
      const filterMatch = trimmed.match(/^Filter(?:\s+(\d+))?:\s*(ON|OFF)\s+([A-Za-z0-9]+)\s+(.+)$/i);
      if (filterMatch) {
        const enabled = filterMatch[2].toUpperCase() === 'ON';
        const rawType = filterMatch[3].toUpperCase();
        const normType = TYPE_ALIASES[rawType];
        if (!normType || !VALID_TYPES.has(normType)) {
          errors.push({ line: lineNum, text: raw, message: `Unsupported filter type: ${rawType}` });
          continue;
        }

        const rest = filterMatch[4];
        const fcMatch = rest.match(/\bFc\s+([+-]?\d+(?:\.\d+)?)\s*(?:Hz)?/i);
        if (!fcMatch) {
          errors.push({ line: lineNum, text: raw, message: 'Missing or invalid Fc frequency' });
          continue;
        }
        const frequency = Number(fcMatch[1]);
        if (!Number.isFinite(frequency) || frequency < 10 || frequency > 24000) {
          errors.push({ line: lineNum, text: raw, message: `Frequency out of range (10-24000 Hz): ${fcMatch[1]}` });
          continue;
        }

        let gain = 0;
        const gainMatch = rest.match(/\bGain\s+([+-]?\d+(?:\.\d+)?)\s*(?:dB)?/i);
        if (gainMatch) {
          gain = Number(gainMatch[1]);
          if (!Number.isFinite(gain) || gain < -24 || gain > 24) {
            errors.push({ line: lineNum, text: raw, message: `Gain out of range (-24 to +24 dB): ${gainMatch[1]}` });
            continue;
          }
        } else if (normType === 'PK' || normType === 'LSC' || normType === 'HSC') {
          warnings.push({ line: lineNum, text: raw, message: 'Missing Gain; defaulting to 0 dB' });
        }

        let q = normType === 'HP' || normType === 'LP' ? 0.707 : 1.41;
        const qMatch = rest.match(/\bQ\s+([+-]?\d+(?:\.\d+)?)/i);
        const bwMatch = rest.match(/\bBW\s+Oct\s+([+-]?\d+(?:\.\d+)?)/i);
        if (qMatch) {
          q = Number(qMatch[1]);
          if (!Number.isFinite(q) || q < 0.05 || q > 30) {
            errors.push({ line: lineNum, text: raw, message: `Q out of range (0.05-30): ${qMatch[1]}` });
            continue;
          }
        } else if (bwMatch) {
          const bw = Number(bwMatch[1]);
          if (!Number.isFinite(bw) || bw <= 0 || bw > 10) {
            errors.push({ line: lineNum, text: raw, message: `BW Oct out of range: ${bwMatch[1]}` });
            continue;
          }
          q = Math.round(bwOctToQ(bw) * 1000) / 1000;
        }

        bands.push(normalizeBand({
          id: `apo_${bands.length + 1}`,
          type: normType,
          frequency,
          gain,
          q,
          order: 2,
          channel: currentChannel,
          enabled
        }, bands.length));
        continue;
      }

      errors.push({ line: lineNum, text: raw, message: 'Unrecognized Equalizer APO directive' });
    }

    return { preamp, bands, errors, warnings };
  }

  function exportApoText(config) {
    const norm = normalizeConfig(config);
    const lines = [`Preamp: ${norm.preamp} dB`];
    let activeChannel = 'LR';

    for (let i = 0; i < norm.bands.length; i++) {
      const b = norm.bands[i];
      if (b.channel !== activeChannel) {
        activeChannel = b.channel;
        lines.push(`Channel: ${activeChannel}`);
      }
      const stateStr = b.enabled ? 'ON' : 'OFF';
      const freqStr = Number.isInteger(b.frequency) ? String(b.frequency) : b.frequency.toFixed(1);
      const qStr = Number(b.q.toFixed(3)).toString();
      if (b.type === 'HP' || b.type === 'LP') {
        lines.push(`Filter ${i + 1}: ${stateStr} ${b.type} Fc ${freqStr} Hz Q ${qStr}`);
      } else {
        const gainStr = Number(b.gain.toFixed(2)).toString();
        lines.push(`Filter ${i + 1}: ${stateStr} ${b.type} Fc ${freqStr} Hz Gain ${gainStr} dB Q ${qStr}`);
      }
    }

    return lines.join('\n');
  }

  function fromLegacy10Band(bands10, preamp) {
    const arr = Array.isArray(bands10) ? bands10 : [];
    const bands = LEGACY_10_FREQS.map((freq, idx) => normalizeBand({
      id: `legacy10_${freq}`,
      type: 'PK',
      frequency: freq,
      gain: Number(arr[idx] || 0),
      q: 1.41,
      channel: 'LR',
      enabled: true
    }, idx));
    return {
      preamp: clamp(preamp, -24, 24, 0),
      autoPreamp: false,
      bands
    };
  }

  function fromLegacy3Band(bassOrObj, mid, treble) {
    let b = 0, m = 0, t = 0;
    if (Array.isArray(bassOrObj)) {
      b = Number(bassOrObj[0] || 0);
      m = Number(bassOrObj[1] || 0);
      t = Number(bassOrObj[2] || 0);
    } else if (bassOrObj && typeof bassOrObj === 'object') {
      b = Number(bassOrObj.bass || 0);
      m = Number(bassOrObj.mid || 0);
      t = Number(bassOrObj.treble || 0);
    } else {
      b = Number(bassOrObj || 0);
      m = Number(mid || 0);
      t = Number(treble || 0);
    }
    return {
      preamp: 0,
      autoPreamp: false,
      bands: [
        normalizeBand({ id: 'legacy3_bass', type: 'LSC', frequency: LEGACY_3_FREQS[0], gain: b, q: 0.707, enabled: true }, 0),
        normalizeBand({ id: 'legacy3_mid', type: 'PK', frequency: LEGACY_3_FREQS[1], gain: m, q: 1.0, enabled: true }, 1),
        normalizeBand({ id: 'legacy3_treble', type: 'HSC', frequency: LEGACY_3_FREQS[2], gain: t, q: 0.707, enabled: true }, 2)
      ]
    };
  }

  function fromAutoEqProfile(profile) {
    if (!profile || typeof profile !== 'object') {
      return normalizeConfig({ preamp: 0, bands: [] });
    }
    if (Array.isArray(profile.bands) && profile.bands.length > 0 && typeof profile.bands[0] === 'object') {
      return normalizeConfig({
        preamp: profile.preamp || 0,
        autoPreamp: false,
        bands: profile.bands
      });
    }
    return fromLegacy10Band(profile.bands || [], profile.preamp || 0);
  }

  return {
    VALID_TYPES: Array.from(VALID_TYPES),
    VALID_CHANNELS: Array.from(VALID_CHANNELS),
    LEGACY_10_FREQS: LEGACY_10_FREQS.slice(),
    LEGACY_3_FREQS: LEGACY_3_FREQS.slice(),
    bwOctToQ,
    normalizeBand,
    normalizeConfig,
    computeAutoPreamp,
    parseApoText,
    exportApoText,
    fromLegacy10Band,
    fromLegacy3Band,
    fromAutoEqProfile
  };
}));
