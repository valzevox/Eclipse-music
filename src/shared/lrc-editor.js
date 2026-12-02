// JavaScript / lrc-editor.js / Node & Browser / LRC Parser, Time-Sync Editor & Serializer
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseLrcEditor = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  const TIME_TAG_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  let _lineSeq = 0;
  function nextLineId() {
    return `lrc_${++_lineSeq}`;
  }

  function parseTimestampMs(minStr, secStr, fracStr = '') {
    const mins = parseInt(minStr, 10) || 0;
    const secs = parseInt(secStr, 10) || 0;
    let ms = 0;
    if (fracStr) {
      ms = fracStr.length === 1
        ? parseInt(fracStr, 10) * 100
        : fracStr.length === 2
          ? parseInt(fracStr, 10) * 10
          : parseInt(fracStr.slice(0, 3), 10);
    }
    return (mins * 60 + secs) * 1000 + ms;
  }

  function formatTimestamp(ms) {
    const clamped = Math.max(0, Math.floor(Number(ms) || 0));
    const totalSec = Math.floor(clamped / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const cs = Math.floor((clamped % 1000) / 10);
    return `[${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`;
  }

  function parseLrc(lrcText) {
    const lines = String(lrcText || '').split(/\r?\n/);
    const entries = [];
    for (const raw of lines) {
      const matches = [...raw.matchAll(TIME_TAG_RE)];
      if (matches.length === 0) continue;
      const text = raw.replace(TIME_TAG_RE, '').trim();
      for (const m of matches) {
        entries.push({
          id: nextLineId(),
          timeMs: parseTimestampMs(m[1], m[2], m[3]),
          text
        });
      }
    }
    entries.sort((a, b) => a.timeMs - b.timeMs);
    return entries;
  }

  function shiftLyrics(entries = [], offsetMs = 0) {
    const delta = Number(offsetMs) || 0;
    return entries.map((e) => ({
      id: e.id || nextLineId(),
      timeMs: Math.max(0, Math.round((Number(e.timeMs) || 0) + delta)),
      text: String(e.text || '')
    }));
  }

  function setLineTimestamp(entries = [], indexOrId, newTimeMs) {
    return entries
      .map((e, i) => {
        const match = typeof indexOrId === 'string' ? e.id === indexOrId : i === indexOrId;
        return match
          ? { ...e, id: e.id || nextLineId(), timeMs: Math.max(0, Math.round(Number(newTimeMs) || 0)) }
          : { ...e, id: e.id || nextLineId() };
      })
      .sort((a, b) => a.timeMs - b.timeMs);
  }

  function serializeLrc(entries = []) {
    const sorted = [...entries].sort((a, b) => (a.timeMs || 0) - (b.timeMs || 0));
    return sorted.map((e) => `${formatTimestamp(e.timeMs)}${e.text || ''}`).join('\n') + (sorted.length ? '\n' : '');
  }

  return {
    formatTimestamp,
    parseLrc,
    shiftLyrics,
    setLineTimestamp,
    serializeLrc
  };
}));
