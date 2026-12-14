// JavaScript / audio-match-client.js / Node & Browser / Audio Match Cache & Target Resolution
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseAudioMatchClient = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const AUDIO_MATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const CACHE_KEY = 'eclipse_audio_match';

  function readMap(storage) {
    if (!storage || typeof storage.getItem !== 'function') return {};
    try {
      const raw = storage.getItem(CACHE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function readAudioMatchCache(storage, resolvedId, now) {
    if (!storage || !resolvedId) return { hit: false };
    const tsNow = typeof now === 'number' ? now : Date.now();
    const map = readMap(storage);
    const entry = map[resolvedId];
    if (!entry || typeof entry !== 'object' || typeof entry.ts !== 'number') {
      return { hit: false };
    }
    if (tsNow - entry.ts >= AUDIO_MATCH_TTL_MS) {
      return { hit: false };
    }
    return { hit: true, match: entry.match === undefined ? null : entry.match };
  }

  function writeAudioMatchCache(storage, resolvedId, match, now) {
    if (!storage || typeof storage.setItem !== 'function' || !resolvedId) return false;
    const tsNow = typeof now === 'number' ? now : Date.now();
    const map = readMap(storage);
    map[resolvedId] = { match: match === undefined ? null : match, ts: tsNow };
    try {
      storage.setItem(CACHE_KEY, JSON.stringify(map));
      return true;
    } catch (_) {
      return false;
    }
  }

  function invalidateAudioMatchCache(storage, resolvedId, now) {
    return writeAudioMatchCache(storage, resolvedId, null, now);
  }

  function getEffectiveTrackTarget(track) {
    if (!track || typeof track !== 'object') {
      return { id: '', url: '', duration: 0, isMatchedAudio: false };
    }
    if (track._audio && typeof track._audio === 'object') {
      return {
        id: track._audio.id || '',
        url: track._audio.url || '',
        duration: track._audio.duration !== undefined ? track._audio.duration : (track.duration || 0),
        isMatchedAudio: true
      };
    }
    return {
      id: track.id || '',
      url: track.url || '',
      duration: track.duration || 0,
      isMatchedAudio: false
    };
  }

  return {
    AUDIO_MATCH_TTL_MS,
    readAudioMatchCache,
    writeAudioMatchCache,
    invalidateAudioMatchCache,
    getEffectiveTrackTarget
  };
}));
