// Whole-playlist share-link codec (UMD, zero DOM dependencies).
// Wire format (payload carried in URL fragment #p=... or eclipse://playlist?p=...):
//   "y" + base64url([nameByteLen<=255, ...nameBytes, ...8-byte video IDs])
//   "z" + base64url(deflate-raw(JSON))
//   "j" + base64url(JSON)  -- fallback when CompressionStream is unavailable
// JSON schema: { v: 1, n: name, t: [[kind, ref, title, artist, seconds], ...] }
// Track kinds: "y" = video ID, "s" = compatible streaming URL, "u" = safe https:// URL.
// Local tracks are excluded.
(function (root) {
  const WEB = 'https://eclipse-player.vercel.app/play/';
  const MAX_TRACKS = 500;
  const MAX_PAYLOAD_LEN = 400000;
  const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
  const MAX_NAME_LEN = 100;
  const MAX_TITLE_LEN = 140;
  const MAX_ARTIST_LEN = 80;
  const YT_ID = /^[A-Za-z0-9_-]{11}$/;
  const SC_URL_RE = /^https:\/\/(?:www\.|m\.)?soundcloud\.com\/[^\s]+$/;
  const SC_PLATFORM = 'soundcloud';
  const B64URL_RE = /^[A-Za-z0-9_-]*$/;
  const PAYLOAD_PARAM_RE = /(?:^|[#?&])p=([yzj][A-Za-z0-9_-]+)/;
  const BARE_PAYLOAD_RE = /^[yzj][A-Za-z0-9_-]+$/;

  const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

  const encodeUtf8 = (str) => new TextEncoder().encode(str);
  const decodeUtf8 = (bytes) => new TextDecoder().decode(bytes);

  const b64url = {
    enc(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    dec(str) {
      const raw = String(str || '');
      if (!B64URL_RE.test(raw) || raw.length % 4 === 1) {
        throw new Error('not a playlist link');
      }
      const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((raw.length + 3) % 4);
      const s = atob(padded);
      const out = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return out;
    },
  };

  const canZip = typeof CompressionStream === 'function'
    && typeof DecompressionStream === 'function'
    && typeof Blob === 'function'
    && typeof Response === 'function';

  async function deflateRaw(bytes) {
    const res = new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw')));
    return new Uint8Array(await res.arrayBuffer());
  }

  async function inflateRawWithLimit(bytes, maxBytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch (_) {}
          throw new Error('playlist link payload is too large');
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  function isSafeHttpsUrl(raw) {
    if (typeof raw !== 'string' || !/^https:\/\/[^\s]+$/.test(raw)) return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' && Boolean(parsed.hostname);
    } catch (_) {
      return false;
    }
  }

  function ytId(track) {
    if (track && YT_ID.test(String(track.id || ''))) return String(track.id);
    const urlStr = String((track && track.url) || '');
    const match = /(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/.exec(urlStr);
    return match ? match[1] : '';
  }

  function packTrack(track) {
    if (!track || track.platform === 'local' || track.isLocal) return null;
    const meta = [
      clip(track.title, MAX_TITLE_LEN),
      clip(track.artist, MAX_ARTIST_LEN),
      Math.max(0, Math.round(Number(track.duration) || 0)),
    ];
    const id = ytId(track);
    if (id && (!track.platform || track.platform === 'youtube' || track.platform === 'ytmusic')) {
      return ['y', id, ...meta];
    }
    const url = String(track.url || '');
    if (track.platform === SC_PLATFORM && SC_URL_RE.test(url)) {
      return ['s', url, ...meta];
    }
    if (id) return ['y', id, ...meta];
    if (isSafeHttpsUrl(url)) return ['u', url, ...meta];
    return null;
  }

  function unpackTrack(row) {
    if (!Array.isArray(row) || typeof row[1] !== 'string') return null;
    const [kind, ref, title, artist, duration] = row;
    const base = {
      title: clip(title, MAX_TITLE_LEN) || 'Unknown',
      artist: clip(artist, MAX_ARTIST_LEN),
      duration: Math.max(0, Number(duration) || 0),
    };
    if (kind === 'y' && YT_ID.test(ref)) {
      return {
        ...base,
        id: ref,
        platform: 'youtube',
        url: `https://www.youtube.com/watch?v=${ref}`,
        thumbnail: `https://i.ytimg.com/vi/${ref}/hqdefault.jpg`,
      };
    }
    if (kind === 's' && SC_URL_RE.test(ref) && isSafeHttpsUrl(ref)) {
      return {
        ...base,
        id: ref,
        platform: SC_PLATFORM,
        url: ref,
        thumbnail: '',
      };
    }
    if (kind === 'u' && isSafeHttpsUrl(ref)) {
      return {
        ...base,
        id: ref,
        platform: 'external',
        url: ref,
        thumbnail: '',
      };
    }
    return null;
  }

  // Canonical 11-char base64url video ID packs into 8 bytes (2 trailing unused bits zeroed).
  function idBytes(id) {
    try {
      const b = b64url.dec(id);
      return b.length === 8 && b64url.enc(b) === id ? b : null;
    } catch (_) {
      return null;
    }
  }

  function packIds(name, rows) {
    if (!rows.length || rows.some((r) => r[0] !== 'y')) return null;
    const ids = rows.map((r) => idBytes(r[1]));
    if (ids.some((b) => !b)) return null;
    let nameBytes = encodeUtf8(name);
    for (let n = name.length; nameBytes.length > 255; n--) {
      nameBytes = encodeUtf8(name.slice(0, n));
    }
    const out = new Uint8Array(1 + nameBytes.length + ids.length * 8);
    out[0] = nameBytes.length;
    out.set(nameBytes, 1);
    ids.forEach((b, i) => out.set(b, 1 + nameBytes.length + i * 8));
    return 'y' + b64url.enc(out);
  }

  async function encode(playlist, opts = {}) {
    const rawTracks = playlist && Array.isArray(playlist.tracks) ? playlist.tracks : [];
    const packedRows = [];
    let skippedLocal = 0;
    let skippedInvalid = 0;

    for (const track of rawTracks) {
      if (track && (track.platform === 'local' || track.isLocal)) {
        skippedLocal++;
        continue;
      }
      const row = packTrack(track);
      if (row) packedRows.push(row);
      else skippedInvalid++;
    }

    const capped = packedRows.length > MAX_TRACKS;
    const rows = packedRows.slice(0, MAX_TRACKS);
    const name = clip((playlist && playlist.name) || 'Playlist', MAX_NAME_LEN);
    const allowZip = opts.forceJson ? false : canZip;

    const short = opts.forceJson ? null : packIds(name, rows);
    if (short) {
      if (short.length > MAX_PAYLOAD_LEN) throw new Error('playlist link is too large');
      return { payload: short, count: rows.length, skippedLocal, skippedInvalid, capped, format: 'y' };
    }

    const json = JSON.stringify({ v: 1, n: name, t: rows });
    const bytes = encodeUtf8(json);
    const payload = allowZip
      ? 'z' + b64url.enc(await deflateRaw(bytes))
      : 'j' + b64url.enc(bytes);
    if (payload.length > MAX_PAYLOAD_LEN) throw new Error('playlist link is too large');
    return { payload, count: rows.length, skippedLocal, skippedInvalid, capped, format: payload[0] };
  }

  async function decode(payload, opts = {}) {
    const p = String(payload || '').trim();
    if (p.length < 2 || p.length > MAX_PAYLOAD_LEN) {
      throw new Error('not a playlist link');
    }
    const format = p[0];
    if (format !== 'y' && format !== 'z' && format !== 'j') {
      throw new Error('not a playlist link');
    }
    const maxDecompressed = Number.isFinite(opts.maxDecompressedBytes) && opts.maxDecompressedBytes > 0
      ? opts.maxDecompressedBytes
      : MAX_DECOMPRESSED_BYTES;

    let bytes = b64url.dec(p.slice(1));
    if (format === 'y') {
      const len = bytes[0];
      const rest = bytes.length - 1 - len;
      if (!(bytes.length > 1 + len) || rest % 8 !== 0) {
        throw new Error('not a playlist link');
      }
      const name = clip(decodeUtf8(bytes.subarray(1, 1 + len)), MAX_NAME_LEN) || 'Shared playlist';
      const totalPacked = rest / 8;
      const tracks = [];
      for (let o = 1 + len; o < bytes.length && tracks.length < MAX_TRACKS; o += 8) {
        const unpacked = unpackTrack(['y', b64url.enc(bytes.subarray(o, o + 8)), 'YouTube video', '', 0]);
        if (unpacked) tracks.push({ ...unpacked, needsInfo: true });
      }
      return {
        name,
        tracks,
        skippedInvalid: 0,
        capped: totalPacked > MAX_TRACKS,
        format: 'y',
      };
    }

    if (format === 'z') {
      if (!canZip) throw new Error('this runtime cannot decompress the playlist link');
      bytes = await inflateRawWithLimit(bytes, maxDecompressed);
    } else if (bytes.byteLength > maxDecompressed) {
      throw new Error('playlist link payload is too large');
    }

    let data;
    try {
      data = JSON.parse(decodeUtf8(bytes));
    } catch (_) {
      throw new Error('not a playlist link');
    }
    if (!data || typeof data !== 'object' || data.v !== 1 || !Array.isArray(data.t)) {
      throw new Error('not a playlist link');
    }
    const capped = data.t.length > MAX_TRACKS;
    const slice = data.t.slice(0, MAX_TRACKS);
    const tracks = [];
    let skippedInvalid = 0;
    for (const row of slice) {
      const track = unpackTrack(row);
      if (track) tracks.push(track);
      else skippedInvalid++;
    }
    return {
      name: clip(data.n, MAX_NAME_LEN) || 'Shared playlist',
      tracks,
      skippedInvalid,
      capped,
      format,
    };
  }

  function payloadFrom(text) {
    const m = PAYLOAD_PARAM_RE.exec(String(text || '').trim());
    if (!m) return '';
    return m[1].length >= 2 && m[1].length <= MAX_PAYLOAD_LEN ? m[1] : '';
  }

  function parseDeepLink(rawUrl) {
    const text = String(rawUrl || '').trim();
    if (!text) return null;
    let parsed;
    try {
      parsed = new URL(text);
    } catch (_) {
      return null;
    }
    if (parsed.protocol !== 'eclipse:') return null;
    const hostAction = String(parsed.hostname || '').toLowerCase();
    const pathAction = String(parsed.pathname || '').replace(/^\/+/, '').split('/')[0].toLowerCase();
    const action = hostAction || pathAction;
    if (action !== 'playlist') return null;
    const param = parsed.searchParams.get('p');
    let payload = '';
    if (param && BARE_PAYLOAD_RE.test(param) && param.length >= 2 && param.length <= MAX_PAYLOAD_LEN) {
      payload = param;
    } else if (parsed.hash) {
      payload = payloadFrom(parsed.hash);
    }
    if (!payload) return null;
    return { type: 'playlist', payload };
  }

  function extractDeepLinkFromArgv(argv) {
    if (!Array.isArray(argv)) return null;
    for (const arg of argv) {
      if (typeof arg !== 'string') continue;
      const trimmed = arg.trim();
      if (!trimmed.toLowerCase().startsWith('eclipse://')) continue;
      const parsed = parseDeepLink(trimmed);
      if (parsed) return trimmed;
    }
    return null;
  }

  function resolveUniquePlaylistName(baseName, existingNames) {
    const cleanBase = clip(String(baseName || '').trim() || 'Shared playlist', MAX_NAME_LEN);
    const taken = new Set(
      (Array.isArray(existingNames) ? existingNames : [])
        .map((n) => String(n || '').trim().toLowerCase())
        .filter(Boolean)
    );
    if (!taken.has(cleanBase.toLowerCase())) {
      return { name: cleanBase, renamed: false };
    }
    for (let i = 2; i < 10000; i++) {
      const suffix = ` (${i})`;
      const candidate = clip(cleanBase, MAX_NAME_LEN - suffix.length).trimEnd() + suffix;
      if (!taken.has(candidate.toLowerCase())) {
        return { name: candidate, renamed: true };
      }
    }
    const fallbackSuffix = ` (${Date.now()})`;
    return { name: clip(cleanBase, MAX_NAME_LEN - fallbackSuffix.length) + fallbackSuffix, renamed: true };
  }

  function summarizeDecodedPlaylist(decoded) {
    const tracks = decoded && Array.isArray(decoded.tracks) ? decoded.tracks : [];
    let videoCount = 0;
    let streamCount = 0;
    let webLinkCount = 0;
    for (const t of tracks) {
      if (!t) continue;
      if (t.platform === 'youtube' || t.platform === 'ytmusic') videoCount++;
      else if (t.platform === SC_PLATFORM) streamCount++;
      else webLinkCount++;
    }
    return {
      name: clip((decoded && decoded.name) || 'Shared playlist', MAX_NAME_LEN),
      total: tracks.length,
      videoCount,
      streamCount,
      webLinkCount,
      skippedInvalid: Math.max(0, Number(decoded && decoded.skippedInvalid) || 0),
      capped: Boolean(decoded && decoded.capped),
      format: decoded && decoded.format ? decoded.format : '',
    };
  }

  function tidy(title, author) {
    const junk = /\s*[([](?:[^)\]]*\b(?:official|lyrics?|audio|video|visuali[sz]er|hd|4k|remaster(?:ed)?|m\/?v)\b[^)\]]*)[)\]]/gi;
    let t = String(title || '').replace(junk, '').replace(/\s{2,}/g, ' ').trim();
    let a = String(author || '').trim();
    if (/\s-\sTopic$/i.test(a)) {
      a = a.replace(/\s-\sTopic$/i, '');
    } else {
      const m = /^(.+?)\s[-–—]\s(.+)$/.exec(t);
      if (m) {
        a = m[1];
        t = m[2];
      } else {
        a = a.replace(/VEVO$/, '').replace(/\s*official$/i, '');
      }
    }
    return { title: clip(t || title, MAX_TITLE_LEN), artist: clip(a, MAX_ARTIST_LEN) };
  }

  async function fillInfo(tracks, opts = {}) {
    const get = opts.fetch || ((u, o) => fetch(u, o));
    const todo = (Array.isArray(tracks) ? tracks : []).filter((t) => t && t.needsInfo);
    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const t = todo[next++];
        try {
          const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(8000)
            : undefined;
          const endpoint = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${t.id}`)}`;
          const res = await get(endpoint, { signal });
          if (res && res.ok) {
            const data = await res.json();
            if (data && data.title) Object.assign(t, tidy(data.title, data.author_name));
          }
        } catch (_) {
          // Keep placeholder title when lookup fails.
        }
        delete t.needsInfo;
        if (typeof opts.onUpdate === 'function') opts.onUpdate(t);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, todo.length) }, worker));
    return tracks;
  }

  const webLink = (payload) => `${WEB}#p=${payload}`;
  const appLink = (payload) => `eclipse://playlist?p=${payload}`;

  const api = {
    WEB,
    MAX_TRACKS,
    MAX_PAYLOAD_LEN,
    MAX_DECOMPRESSED_BYTES,
    YT_ID,
    encode,
    decode,
    payloadFrom,
    parseDeepLink,
    extractDeepLinkFromArgv,
    resolveUniquePlaylistName,
    summarizeDecodedPlaylist,
    fillInfo,
    tidy,
    webLink,
    appLink,
    packTrack,
    unpackTrack,
    isSafeHttpsUrl,
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EclipseShare = api;
})(typeof window !== 'undefined' ? window : globalThis);
