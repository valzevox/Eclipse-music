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

  return {
    YT_ID_RE,
    classifyTrackIdProvenance
  };
}));
