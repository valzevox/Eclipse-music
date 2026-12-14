// JavaScript / listenbrainz-core.js / Node & Browser / ListenBrainz Payload Builder
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.EclipseListenBrainzCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  function buildListenPayload(type, track, listenedAtSec) {
    if (!track || typeof track !== 'object') return null;
    const title = String(track.title || track.name || '').trim();
    const artist = String(track.artist || track.author || '').trim();
    if (!title || !artist) return null;

    const listenType = type === 'playing_now' ? 'playing_now' : 'single';
    const item = {
      track_metadata: {
        artist_name: artist,
        track_name: title,
      },
    };
    if (listenType === 'single') {
      const ts = Number.isFinite(Number(listenedAtSec))
        ? Math.floor(Number(listenedAtSec))
        : Math.floor(Date.now() / 1000);
      item.listened_at = ts;
    }
    return {
      listen_type: listenType,
      payload: [item],
    };
  }

  return { buildListenPayload };
}));
