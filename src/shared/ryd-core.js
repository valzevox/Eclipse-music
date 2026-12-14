// JavaScript / ryd-core.js / Node & Browser / Votes Count Formatter & Parser
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseRydCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function formatCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0';
    if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(Math.floor(v));
  }

  function parseVotes(json) {
    if (!json || typeof json !== 'object') return null;
    const rawLikes = Number(json.likes);
    const rawDislikes = Number(json.dislikes);
    if (!Number.isFinite(rawLikes) || !Number.isFinite(rawDislikes)) return null;
    return {
      likes: Math.max(0, Math.floor(rawLikes)),
      dislikes: Math.max(0, Math.floor(rawDislikes)),
    };
  }

  return { formatCount, parseVotes };
}));
