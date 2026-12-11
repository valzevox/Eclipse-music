// JavaScript / track-identity.js / Browser & Node / Shared Track ID Provenance Classifier
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseTrackIdentity = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

  function classifyTrackIdProvenance(track) {
    if (!track || typeof track !== 'object') {
      return { idType: 'unknown', source: 'none' };
    }
    const rawId = String(track.id || track.songId || '').trim();
    const prov = String(track.provenance || track.sourceProvider || track.platform || '').trim().toLowerCase();

    if (prov === 'local' || track.path || track.filePath) {
      return { idType: 'local', source: prov || 'local' };
    }
    if (prov === 'youtube' || prov === 'ytmusic' || prov === 'ytm_library' || prov === 'ytm_search') {
      if (YT_ID_RE.test(rawId)) {
        return { idType: 'real_yt', source: prov };
      }
      return { idType: 'pseudo', source: prov };
    }
    if (prov === 'soundcloud' || (track.url && String(track.url).includes('soundcloud.com'))) {
      return { idType: 'real_sc', source: 'soundcloud' };
    }
    // Fallback when no explicit provenance is available
    if (YT_ID_RE.test(rawId)) {
      return { idType: 'real_yt', source: 'regex_fallback' };
    }
    return { idType: 'pseudo', source: prov || 'unverified' };
  }

  const VERSION_TAG_RE = /\b(live|remix|cover|karaoke|instrumental|sped\s*up|slowed|reverb)\b/i;

  function selectPlaybackCandidate(candidates = [], target = {}, opts = {}) {
    if (!Array.isArray(candidates) || candidates.length === 0) {
      return { ok: false, reason: 'NO_MATCH', candidate: null, candidates: [] };
    }
    const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 55;
    const minMargin = Number.isFinite(opts.minMargin) ? opts.minMargin : 8;
    const maxDurDiffSec = Number.isFinite(opts.maxDurDiffSec) ? opts.maxDurDiffSec : 25;
    const targetTitle = String(target.title || '').toLowerCase();
    const targetDur = Number(target.duration) || 0;

    const scored = candidates.map((c) => {
      let score = Number(c.score) || 0;
      const candTitle = String(c.title || '').toLowerCase();
      if (VERSION_TAG_RE.test(candTitle) && !VERSION_TAG_RE.test(targetTitle)) {
        score -= 35;
      }
      const candDur = Number(c.duration) || 0;
      if (targetDur > 0 && candDur > 0 && Math.abs(candDur - targetDur) > maxDurDiffSec) {
        score -= 30;
      }
      return { candidate: c, score };
    }).sort((a, b) => b.score - a.score);

    const top1 = scored[0];
    const top2 = scored[1];
    if (!top1 || top1.score < minScore) {
      return { ok: false, reason: 'LOW_CONFIDENCE', candidate: null, candidates: scored.map((s) => s.candidate) };
    }
    if (top2 && (top1.score - top2.score) < minMargin && top1.score < 85) {
      return { ok: false, reason: 'LOW_CONFIDENCE', candidate: null, candidates: scored.map((s) => s.candidate) };
    }
    return { ok: true, reason: 'MATCHED', candidate: top1.candidate, score: top1.score };
  }

  function validateResolvedTrackIdentity(requested = {}, resolved = {}) {
    const reqTitle = String(requested.title || '').trim().toLowerCase();
    const resTitle = String(resolved.resolvedTitle || resolved.title || '').trim().toLowerCase();
    if (!reqTitle || !resTitle) return { ok: true };
    const reqWords = reqTitle.split(/\s+/).filter((w) => w.length > 2);
    if (reqWords.length === 0) return { ok: true };
    const overlap = reqWords.filter((w) => resTitle.includes(w)).length;
    if (overlap === 0 && !resTitle.includes(reqTitle) && !reqTitle.includes(resTitle)) {
      return { ok: false, reason: 'TRACK_IDENTITY_MISMATCH' };
    }
    return { ok: true };
  }

  return {
    YT_ID_RE,
    classifyTrackIdProvenance,
    selectPlaybackCandidate,
    validateResolvedTrackIdentity
  };
}));
