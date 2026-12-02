// JavaScript / fuzzy-search.js / Node & Browser / Typo-tolerant Fuzzy Search across Track Metadata & Lyrics
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseFuzzySearch = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function normalize(str) {
    return String(str || '')
      .replace(/[đĐ]/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    const al = a.length;
    const bl = b.length;
    if (al === 0) return bl;
    if (bl === 0) return al;
    const dp = new Array(bl + 1);
    for (let j = 0; j <= bl; j++) dp[j] = j;
    for (let i = 1; i <= al; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= bl; j++) {
        const tmp = dp[j];
        dp[j] = a[i - 1] === b[j - 1]
          ? prev
          : 1 + Math.min(prev, dp[j], dp[j - 1]);
        prev = tmp;
      }
    }
    return dp[bl];
  }

  function scoreField(query, text) {
    if (!query || !text) return 0;
    if (text === query) return 1.0;
    if (text.startsWith(query)) return 0.92;
    if (text.includes(query)) return 0.85;

    const qTokens = query.split(/\s+/).filter(Boolean);
    const tTokens = text.split(/\s+/).filter(Boolean);
    if (qTokens.length === 0 || tTokens.length === 0) return 0;

    let matched = 0;
    for (const qt of qTokens) {
      let bestTokenScore = 0;
      for (const tt of tTokens) {
        if (tt === qt) {
          bestTokenScore = 1;
          break;
        }
        if (tt.includes(qt)) {
          bestTokenScore = Math.max(bestTokenScore, 0.85);
          continue;
        }
        const maxDist = qt.length <= 4 ? 1 : 2;
        const dist = levenshtein(qt, tt);
        if (dist <= maxDist) {
          bestTokenScore = Math.max(bestTokenScore, 1 - dist / Math.max(qt.length, tt.length));
        }
      }
      matched += bestTokenScore;
    }
    return matched / qTokens.length;
  }

  function fuzzySearchTracks(tracks = [], query = '', opts = {}) {
    const q = normalize(query);
    if (!q) return tracks.slice();
    const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0.45;
    const scored = [];
    for (const t of tracks) {
      if (!t) continue;
      const sTitle = scoreField(q, normalize(t.title)) * 1.0;
      const sArtist = scoreField(q, normalize(t.artist)) * 0.9;
      const sAlbum = scoreField(q, normalize(t.album)) * 0.75;
      let sLyrics = 0;
      if (t.lyrics) {
        const normLyrics = normalize(String(t.lyrics).slice(0, 4000));
        if (normLyrics.includes(q)) sLyrics = 0.65;
      }
      const best = Math.max(sTitle, sArtist, sAlbum, sLyrics);
      if (best >= minScore) {
        scored.push({ track: t, score: best });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map((s) => s.track);
  }

  return {
    normalize,
    levenshtein,
    scoreField,
    fuzzySearchTracks
  };
}));
