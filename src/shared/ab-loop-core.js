// JavaScript / ab-loop-core.js / Node & Browser / A-B Loop & Bookmarks Core
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseABLoopCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function shouldLoopBack(opts) {
    if (!opts || !opts.enabled) return null;
    const a = Number(opts.a);
    const b = Number(opts.b);
    const t = Number(opts.currentTime);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(t)) return null;
    if (a < 0 || b <= a) return null;
    return t >= b ? a : null;
  }

  function addBookmark(list, time, label) {
    const t = Number(time);
    if (!Number.isFinite(t) || t < 0) return Array.isArray(list) ? list.slice() : [];
    const base = Array.isArray(list) ? list.slice() : [];
    if (base.some((item) => item && Math.abs(Number(item.time) - t) < 0.5)) {
      return base.sort((x, y) => Number(x.time) - Number(y.time));
    }
    const cleanLabel = label != null ? String(label).trim() : '';
    base.push({ time: t, label: cleanLabel });
    return base.sort((x, y) => Number(x.time) - Number(y.time));
  }

  return { shouldLoopBack, addBookmark };
}));
