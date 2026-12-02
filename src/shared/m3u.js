// JavaScript / m3u.js / Node & Browser / M3U & M3U8 Playlist Parser & Serializer
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('path'));
  } else {
    root.EclipseM3U = factory(null);
  }
}(typeof self !== 'undefined' ? self : this, function (nodePath) {
  function stripExt(name) {
    return String(name || '').replace(/\.[^/.]+$/, '');
  }

  function basenameOf(p) {
    const s = String(p || '').replace(/\\/g, '/');
    const idx = s.lastIndexOf('/');
    return idx >= 0 ? s.slice(idx + 1) : s;
  }

  function fileUriToPath(uri) {
    try {
      const u = new URL(uri);
      let p = decodeURIComponent(u.pathname || '');
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      return nodePath && nodePath.sep === '\\' ? p.replace(/\//g, '\\') : p;
    } catch (_) {
      return uri.replace(/^file:\/\//i, '');
    }
  }

  function resolveEntryPath(entry, baseDir) {
    const trimmed = String(entry || '').trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) {
      return trimmed;
    }
    if (/^file:\/\//i.test(trimmed)) {
      return fileUriToPath(trimmed);
    }
    if (nodePath && baseDir) {
      return nodePath.isAbsolute(trimmed) ? trimmed : nodePath.resolve(baseDir, trimmed);
    }
    if (baseDir && !/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.startsWith('/')) {
      const cleanBase = String(baseDir).replace(/[\\/]+$/, '');
      const sep = cleanBase.includes('\\') ? '\\' : '/';
      return `${cleanBase}${sep}${trimmed.replace(/^[\\/]+/, '')}`;
    }
    return trimmed;
  }

  function parseExtInf(line) {
    const body = line.slice(8).trim();
    const commaIdx = body.indexOf(',');
    if (commaIdx < 0) return { duration: 0, artist: '', title: '' };
    const durRaw = Number(body.slice(0, commaIdx).trim());
    const duration = Number.isFinite(durRaw) && durRaw > 0 ? Math.floor(durRaw) : 0;
    const label = body.slice(commaIdx + 1).trim();
    const dashIdx = label.indexOf(' - ');
    if (dashIdx > 0) {
      return {
        duration,
        artist: label.slice(0, dashIdx).trim(),
        title: label.slice(dashIdx + 3).trim()
      };
    }
    return { duration, artist: '', title: label };
  }

  function parseM3U(content, baseDir = '') {
    const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const tracks = [];
    let pendingMeta = null;
    let playlistName = '';

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#EXTM3U')) continue;
      if (line.startsWith('#PLAYLIST:')) {
        playlistName = line.slice(10).trim();
        continue;
      }
      if (line.startsWith('#EXTINF:')) {
        pendingMeta = parseExtInf(line);
        continue;
      }
      if (line.startsWith('#')) continue;

      const resolved = resolveEntryPath(line, baseDir);
      const fallbackTitle = stripExt(basenameOf(resolved)) || 'Untitled';
      tracks.push({
        title: pendingMeta?.title || fallbackTitle,
        artist: pendingMeta?.artist || 'Unknown Artist',
        duration: pendingMeta?.duration || 0,
        path: resolved
      });
      pendingMeta = null;
    }
    return { playlistName, tracks };
  }

  function serializeM3U(tracks = [], playlistName = '') {
    const out = ['#EXTM3U'];
    if (playlistName) {
      out.push(`#PLAYLIST:${String(playlistName).replace(/[\r\n]+/g, ' ').trim()}`);
    }
    for (const t of tracks) {
      if (!t) continue;
      const loc = t.path || t.url || t.filePath || '';
      if (!loc) continue;
      const dur = Number.isFinite(Number(t.duration)) && Number(t.duration) > 0 ? Math.floor(Number(t.duration)) : -1;
      const title = String(t.title || 'Untitled').replace(/[\r\n]+/g, ' ').trim();
      const artist = String(t.artist || '').replace(/[\r\n]+/g, ' ').trim();
      const label = artist && artist !== 'Unknown Artist' ? `${artist} - ${title}` : title;
      out.push(`#EXTINF:${dur},${label}`);
      out.push(String(loc));
    }
    return out.join('\n') + '\n';
  }

  return {
    parseM3U,
    serializeM3U
  };
}));
