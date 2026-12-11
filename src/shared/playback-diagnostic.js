// JavaScript / playback-diagnostic.js / Browser & Node / Allowlist-only PlaybackDiagnostic Builder (P0-E)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./track-identity'));
  } else {
    root.EclipsePlaybackDiagnostic = factory(root.EclipseTrackIdentity);
  }
}(typeof self !== 'undefined' ? self : this, function (trackIdentity) {
  const ALLOWLIST_FIELDS = [
    'timestamp',
    'originalId',
    'idType',
    'source',
    'resolvedId',
    'resolvedTitle',
    'resolvedArtist',
    'resolvedDuration',
    'matchScore',
    'matchReason',
    'resolverPath',
    'requestedPlatform',
    'resolvedPlatform',
    'cacheHit',
    'timeoutSec',
    'skipReason',
    'mvFallbackReason'
  ];

  function buildPlaybackDiagnostic(input = {}) {
    const classified = input.track && trackIdentity && typeof trackIdentity.classifyTrackIdProvenance === 'function'
      ? trackIdentity.classifyTrackIdProvenance(input.track)
      : { idType: input.idType || 'unknown', source: input.source || 'none' };

    const sourceObj = {
      ...input,
      timestamp: input.timestamp || new Date().toISOString(),
      originalId: input.originalId ?? input.track?.id ?? null,
      idType: input.idType || classified.idType,
      source: input.source || classified.source
    };

    const out = {};
    for (const key of ALLOWLIST_FIELDS) {
      if (sourceObj[key] !== undefined) {
        out[key] = sourceObj[key];
      }
    }
    return out;
  }

  return {
    ALLOWLIST_FIELDS,
    buildPlaybackDiagnostic
  };
}));
