// JavaScript / smart-playlist-core.js / Node & Browser / Smart Playlist Rule Evaluator
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseSmartPlaylistCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const DAY_MS = 86400000;

  function matchesRule(track, rule, nowMs) {
    if (!track || !rule || !rule.field) return false;
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const { field, op, value } = rule;

    if (field === 'playCount') {
      const count = Number(track.playCount || 0);
      const target = Number(value);
      if (!Number.isFinite(target)) return false;
      if (op === '>') return count > target;
      if (op === '>=') return count >= target;
      if (op === '<') return count < target;
      if (op === '==') return count === target;
      return false;
    }

    if (field === 'lastPlayedAt') {
      const days = Number(value);
      if (!Number.isFinite(days) || days < 0) return false;
      const last = Number(track.lastPlayedAt);
      const cutoff = now - days * DAY_MS;
      if (op === 'withinDays') {
        return Number.isFinite(last) && last >= cutoff && last <= now;
      }
      if (op === 'notWithinDays') {
        return !Number.isFinite(last) || last < cutoff;
      }
      return false;
    }

    if (field === 'artist') {
      const a = String(track.artist || '').toLowerCase();
      const v = String(value || '').toLowerCase();
      if (!v) return false;
      if (op === 'includes') return a.includes(v);
      if (op === 'equals') return a === v;
      return false;
    }

    if (field === 'liked') {
      if (op !== 'equals') return false;
      return Boolean(track.liked) === Boolean(value);
    }

    return false;
  }

  function evaluateSmartPlaylist(tracks, rules, nowMs) {
    if (!Array.isArray(tracks) || !Array.isArray(rules) || rules.length === 0) return [];
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    return tracks.filter((t) => rules.every((r) => matchesRule(t, r, now)));
  }

  return { matchesRule, evaluateSmartPlaylist };
}));
