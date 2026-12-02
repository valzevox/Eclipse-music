// JavaScript / library-filter.js / Node & Browser / Separator & Local Library Filter
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseLibraryFilter = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_SEPARATORS = ['&', ',', ';', 'feat.', 'ft.'];

  function splitSeparators(value, separators = DEFAULT_SEPARATORS) {
    const raw = String(value || '').trim();
    if (!raw) return [];
    const escaped = separators
      .filter(Boolean)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (escaped.length === 0) return [raw];
    const re = new RegExp(`\\s*(?:${escaped.join('|')})\\s*`, 'i');
    const seen = new Set();
    const out = [];
    for (const part of raw.split(re)) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
    return out;
  }

  function isExcludedPath(filePath, excludePaths = []) {
    if (!filePath || !Array.isArray(excludePaths) || excludePaths.length === 0) return false;
    const norm = String(filePath).replace(/\\/g, '/').toLowerCase();
    return excludePaths.some((ex) => {
      const normEx = String(ex || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return normEx && (norm === normEx || norm.startsWith(normEx + '/'));
    });
  }

  function filterTracks(tracks = [], opts = {}) {
    const minDurationSec = Math.max(0, Number(opts.minDurationSec) || 0);
    const minFileSizeBytes = Math.max(0, Number(opts.minFileSizeBytes) || 0);
    const excludePaths = Array.isArray(opts.excludePaths) ? opts.excludePaths : [];
    const dedupe = Boolean(opts.dedupe);

    const seen = new Set();
    const out = [];
    for (const t of tracks) {
      if (!t) continue;
      const loc = t.path || t.filePath || '';
      if (isExcludedPath(loc, excludePaths)) continue;
      if (minDurationSec > 0 && Number.isFinite(Number(t.duration)) && Number(t.duration) < minDurationSec) {
        continue;
      }
      if (minFileSizeBytes > 0 && Number.isFinite(Number(t.fileSize)) && Number(t.fileSize) < minFileSizeBytes) {
        continue;
      }
      if (dedupe) {
        const canonPath = String(loc || '').replace(/\\/g, '/').toLowerCase();
        const key = canonPath || `${String(t.title || '').trim().toLowerCase()}|${String(t.artist || '').trim().toLowerCase()}|${Math.round(Number(t.duration) || 0)}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(t);
    }
    return out;
  }

  return {
    DEFAULT_SEPARATORS,
    splitSeparators,
    isExcludedPath,
    filterTracks
  };
}));
