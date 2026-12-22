// src/main/stem-ipc.js
// JavaScript / src/main/stem-ipc.js / Node.js / Electron Main Process
'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const TRACK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MODEL_ID_RE = /^[a-z0-9-]{1,64}$/;
const CACHE_KEY_RE = /^[a-f0-9]{64}$/;
const ALLOWED_STEM_FILES = new Set([
    'vocals.wav',
    'instrumental.wav',
    'vocals.flac',
    'instrumental.flac',
]);
const ALLOWED_STEM_MODES = new Set(['original', 'vocals', 'instrumental', 'custom']);
const ALLOWED_START_OPTIONS = new Set(['preferCpu', 'force']);
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
const MAX_HEADER_CHUNKS = 64;
const MAX_HEADER_CACHE_ENTRIES = 64;
const STEM_CORS_HEADERS = Object.freeze({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    'Vary': 'Origin',
    'Cache-Control': 'no-store',
});

const STEM_IPC_CHANNELS = Object.freeze([
    'separation:get-capabilities',
    'separation:get-models',
    'separation:get-cache-stats',
    'separation:get-init-status',
    'separation:get-status',
    'separation:start',
    'separation:cancel',
    'separation:get-stem-files',
    'separation:delete-cache',
    'separation:set-active-mode',
    'separation:import-model',
    'separation:download-model',
]);

// Bounded metadata cache avoiding synchronous full-file WAV reads on Range requests.
const wavHeaderCache = new Map();

function invalidateWavHeaderCache(cacheKey) {
    if (!cacheKey) {
        wavHeaderCache.clear();
        return;
    }
    const prefix = `${cacheKey}:`;
    for (const key of wavHeaderCache.keys()) {
        if (key.startsWith(prefix)) {
            wavHeaderCache.delete(key);
        }
    }
}

function validateTrackId(trackId) {
    if (typeof trackId !== 'string' || !TRACK_ID_RE.test(trackId)) {
        throw new Error('Invalid trackId: must match ^[a-zA-Z0-9_-]{1,128}$');
    }
    return trackId;
}

function validateModelId(modelId) {
    if (modelId === undefined || modelId === null || modelId === '') return 'uvr-mdx-net-voc-ft';
    if (typeof modelId !== 'string' || !MODEL_ID_RE.test(modelId)) {
        throw new Error('Invalid modelId');
    }
    return modelId;
}

function validateStartOptions(options) {
    if (options === undefined || options === null) return { preferCpu: false, force: false };
    if (typeof options !== 'object' || Array.isArray(options)) {
        throw new Error('Invalid options: must be a plain object');
    }
    for (const key of Object.keys(options)) {
        if (!ALLOWED_START_OPTIONS.has(key)) {
            throw new Error(`Disallowed option key: ${key}`);
        }
    }
    if (options.preferCpu !== undefined && typeof options.preferCpu !== 'boolean') {
        throw new Error('Invalid options.preferCpu: must be boolean');
    }
    if (options.force !== undefined && typeof options.force !== 'boolean') {
        throw new Error('Invalid options.force: must be boolean');
    }
    return {
        preferCpu: Boolean(options.preferCpu),
        force: Boolean(options.force),
    };
}

function validateGains(gains) {
    if (gains === undefined || gains === null) return undefined;
    if (typeof gains !== 'object' || Array.isArray(gains)) {
        throw new Error('Invalid gains: must be a plain object');
    }
    const out = {};
    for (const key of ['original', 'vocals', 'instrumental']) {
        if (gains[key] !== undefined) {
            const val = Number(gains[key]);
            if (!Number.isFinite(val) || val < 0 || val > 2) {
                throw new Error(`Invalid gains.${key}: must be a finite number in [0, 2]`);
            }
            out[key] = val;
        }
    }
    for (const key of ['vocalsMuted', 'instrumentalMuted']) {
        if (gains[key] !== undefined) {
            if (typeof gains[key] !== 'boolean') {
                throw new Error(`Invalid gains.${key}: must be boolean`);
            }
            out[key] = gains[key];
        }
    }
    return out;
}

function getHeaderValue(headers, name) {
    if (!headers || typeof headers !== 'object') return undefined;
    if (typeof headers.get === 'function') {
        const value = headers.get(name);
        return value === null ? undefined : value;
    }
    const lower = name.toLowerCase();
    if (headers[lower] !== undefined) return headers[lower];
    if (headers[name] !== undefined) return headers[name];
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === lower) return headers[key];
    }
    return undefined;
}

function makeTextResponse(status, body = '', headers = {}) {
    return {
        status,
        headers: { ...STEM_CORS_HEADERS, ...headers },
        body: body ? Readable.from([Buffer.from(body)]) : null,
    };
}

/**
 * Parse HTTP Range header (`bytes=start-end` or `bytes=start-`).
 * Returns null if no Range header, `'invalid'` if malformed/unsatisfiable, or `{ start, end }`.
 */
function parseByteRange(rangeHeader, totalSize) {
    if (!rangeHeader) return null;
    if (typeof rangeHeader !== 'string') return 'invalid';
    const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) return 'invalid';

    const start = Number.parseInt(match[1], 10);
    const end = match[2] !== '' ? Number.parseInt(match[2], 10) : totalSize - 1;

    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid';
    if (start >= totalSize || end < start || start < 0) return 'invalid';

    return { start, end: Math.min(end, totalSize - 1) };
}

function readExactSync(fd, buffer, offset, length, position) {
    let total = 0;
    while (total < length) {
        const read = fs.readSync(fd, buffer, offset + total, length - total, position + total);
        if (read === 0) break;
        total += read;
    }
    return total;
}

function validateWavHeaderFromFd(filePath, fileSize) {
    if (!Number.isFinite(fileSize) || fileSize < 12) {
        throw new Error('WAV truncated: shorter than 12-byte RIFF header');
    }
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        const riff = Buffer.alloc(12);
        if (readExactSync(fd, riff, 0, 12, 0) < 12) {
            throw new Error('WAV truncated header');
        }
        if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') {
            throw new Error('Invalid RIFF/WAVE signature');
        }
        const riffSize = riff.readUInt32LE(4);
        if (riffSize < 4 || 8 + riffSize > fileSize) {
            throw new Error('WAV RIFF size exceeds file size');
        }

        const riffEnd = 8 + riffSize;
        let offset = 12;
        let chunks = 0;
        let fmt = null;
        let data = null;
        const chunkHdr = Buffer.alloc(8);

        while (offset + 8 <= riffEnd && offset <= MAX_HEADER_SCAN_BYTES && chunks < MAX_HEADER_CHUNKS) {
            chunks += 1;
            if (readExactSync(fd, chunkHdr, 0, 8, offset) < 8) break;
            const id = chunkHdr.toString('ascii', 0, 4);
            const size = chunkHdr.readUInt32LE(4);
            const dataStart = offset + 8;
            const dataEnd = dataStart + size;
            if (dataEnd > riffEnd) {
                throw new Error(`WAV truncated chunk "${id}"`);
            }
            if (id === 'fmt ') {
                if (size < 16) throw new Error('WAV invalid fmt chunk size');
                const fmtBuf = Buffer.alloc(16);
                if (readExactSync(fd, fmtBuf, 0, 16, dataStart) < 16) {
                    throw new Error('WAV truncated fmt chunk');
                }
                const channels = fmtBuf.readUInt16LE(2);
                const sampleRate = fmtBuf.readUInt32LE(4);
                const bitsPerSample = fmtBuf.readUInt16LE(14);
                if (channels < 1 || sampleRate < 1 || bitsPerSample < 8) {
                    throw new Error('WAV invalid fmt parameters');
                }
                fmt = { channels, sampleRate, bitsPerSample };
            } else if (id === 'data') {
                data = { dataOffset: dataStart, dataSize: size };
                if (fmt) break;
            }
            offset = dataEnd + (size % 2);
        }

        if (!fmt || !data) {
            throw new Error('WAV missing fmt or data chunk');
        }
        return { valid: true, ...fmt, ...data };
    } finally {
        if (fd !== null) {
            try { fs.closeSync(fd); } catch (_) {}
        }
    }
}

function getCachedWavHeader(cacheKey, filename, realTarget, stat) {
    const mapKey = `${cacheKey}:${filename}:${stat.size}:${stat.mtimeMs}`;
    const existing = wavHeaderCache.get(mapKey);
    if (existing) {
        // Refresh insertion order for simple LRU behavior
        wavHeaderCache.delete(mapKey);
        wavHeaderCache.set(mapKey, existing);
        return existing;
    }
    const header = validateWavHeaderFromFd(realTarget, stat.size);
    wavHeaderCache.set(mapKey, header);
    while (wavHeaderCache.size > MAX_HEADER_CACHE_ENTRIES) {
        const oldestKey = wavHeaderCache.keys().next().value;
        if (oldestKey === undefined) break;
        wavHeaderCache.delete(oldestKey);
    }
    return header;
}

function isContainedInRoot(realRoot, targetReal) {
    const rel = path.relative(realRoot, targetReal);
    return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Handle an `eclipse-stem://<cacheKey>/<stem>.<ext>` request with full security, CORS & Range streaming.
 * @param {{ url: string, method?: string, headers?: Headers|Record<string, string>, signal?: AbortSignal }} request
 * @param {{ cacheRoot: string }} options
 * @returns {{ status: number, headers: Record<string, string>, body: Readable|null }}
 */
function handleStemProtocolRequest(request, { cacheRoot }) {
    if (!request || typeof request.url !== 'string') {
        return makeTextResponse(400, 'Bad Request');
    }

    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET';
    if (method === 'OPTIONS') {
        return makeTextResponse(204, '');
    }
    if (method !== 'GET' && method !== 'HEAD') {
        return makeTextResponse(405, 'Method Not Allowed', { Allow: 'GET, HEAD, OPTIONS' });
    }

    const rawUrl = request.url;
    if (!rawUrl.startsWith('eclipse-stem://')) {
        return makeTextResponse(403, 'Forbidden scheme');
    }

    // Reject traversal, backslashes, null bytes, encoded dots before URL parsing normalizes them
    if (
        rawUrl.includes('..') ||
        /%2e%2e/i.test(rawUrl) ||
        rawUrl.includes('\\') ||
        rawUrl.includes('\0') ||
        rawUrl.includes('%00')
    ) {
        return makeTextResponse(403, 'Forbidden path');
    }

    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (_) {
        return makeTextResponse(400, 'Malformed URL');
    }

    if (parsed.protocol !== 'eclipse-stem:') {
        return makeTextResponse(403, 'Forbidden scheme');
    }

    const cacheKey = parsed.hostname;
    if (!CACHE_KEY_RE.test(cacheKey)) {
        return makeTextResponse(403, 'Invalid cacheKey');
    }

    const filename = parsed.pathname.replace(/^\/+/, '');
    if (!ALLOWED_STEM_FILES.has(filename) || filename.endsWith('.part')) {
        return makeTextResponse(403, 'Disallowed filename');
    }

    if (!cacheRoot || !fs.existsSync(cacheRoot)) {
        return makeTextResponse(404, 'Cache root not found');
    }

    let realRoot;
    try {
        realRoot = fs.realpathSync(cacheRoot);
    } catch (_) {
        return makeTextResponse(404, 'Cache root not found');
    }

    const entryDir = path.join(realRoot, cacheKey);
    const targetFile = path.join(entryDir, filename);
    const manifestPath = path.join(entryDir, 'manifest.json');

    let entryLst;
    let targetLst;
    let manifestLst;
    try {
        entryLst = fs.lstatSync(entryDir);
        targetLst = fs.lstatSync(targetFile);
        manifestLst = fs.lstatSync(manifestPath);
    } catch (_) {
        return makeTextResponse(404, 'Stem or manifest not found');
    }

    if (
        entryLst.isSymbolicLink() || !entryLst.isDirectory() ||
        targetLst.isSymbolicLink() || !targetLst.isFile() ||
        manifestLst.isSymbolicLink() || !manifestLst.isFile()
    ) {
        return makeTextResponse(403, 'Symlink or non-regular file forbidden');
    }

    let realTarget;
    let realManifest;
    try {
        realTarget = fs.realpathSync(targetFile);
        realManifest = fs.realpathSync(manifestPath);
    } catch (_) {
        return makeTextResponse(404, 'Not found');
    }

    if (!isContainedInRoot(realRoot, realTarget) || !isContainedInRoot(realRoot, realManifest)) {
        return makeTextResponse(403, 'Symlink escape forbidden');
    }

    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(realManifest, 'utf8'));
    } catch (_) {
        return makeTextResponse(500, 'Corrupt manifest');
    }

    if (!manifest || manifest.cacheKey !== cacheKey) {
        return makeTextResponse(403, 'Manifest cacheKey mismatch');
    }
    const expectedExt = manifest.format === 'flac' ? 'flac' : 'wav';
    if (!filename.endsWith(`.${expectedExt}`)) {
        return makeTextResponse(403, 'Manifest format mismatch');
    }

    let stat;
    try {
        stat = fs.statSync(realTarget);
    } catch (_) {
        return makeTextResponse(404, 'Stem not found');
    }

    if (expectedExt === 'wav') {
        try {
            getCachedWavHeader(cacheKey, filename, realTarget, stat);
        } catch (_) {
            return makeTextResponse(500, 'Corrupt WAV');
        }
    }

    const totalSize = stat.size;
    const contentType = expectedExt === 'flac' ? 'audio/flac' : 'audio/wav';
    const baseHeaders = {
        ...STEM_CORS_HEADERS,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
    };

    const rangeHeader = getHeaderValue(request.headers, 'range');
    const range = parseByteRange(rangeHeader, totalSize);

    if (range === 'invalid') {
        return makeTextResponse(416, '', {
            ...baseHeaders,
            'Content-Range': `bytes */${totalSize}`,
        });
    }

    const attachStreamGuards = (stream) => {
        if (!stream) return null;
        const onAbort = () => {
            try { stream.destroy(); } catch (_) {}
        };
        const signal = request.signal;
        if (signal && typeof signal.addEventListener === 'function') {
            if (signal.aborted) {
                stream.destroy();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
                const detach = () => {
                    try { signal.removeEventListener('abort', onAbort); } catch (_) {}
                };
                stream.once('close', detach);
                stream.once('end', detach);
            }
        }
        stream.on('error', () => {
            try { stream.destroy(); } catch (_) {}
        });
        return stream;
    };

    if (range) {
        const chunkLength = range.end - range.start + 1;
        return {
            status: 206,
            headers: {
                ...baseHeaders,
                'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
                'Content-Length': String(chunkLength),
            },
            body: method === 'HEAD'
                ? null
                : attachStreamGuards(fs.createReadStream(realTarget, { start: range.start, end: range.end })),
        };
    }

    return {
        status: 200,
        headers: {
            ...baseHeaders,
            'Content-Length': String(totalSize),
        },
        body: method === 'HEAD'
            ? null
            : attachStreamGuards(fs.createReadStream(realTarget)),
    };
}

function buildStemEntryResponse(validTrackId, cacheKey, meta, manifest) {
    const src = manifest || meta || {};
    const ext = src.format === 'flac' ? 'flac' : 'wav';
    const sampleRate = Number.isFinite(src.sampleRate) && src.sampleRate > 0 ? src.sampleRate : null;
    const channels = Number.isFinite(src.channels) && src.channels > 0 ? src.channels : null;
    const durationSec = Number.isFinite(src.durationSec) && src.durationSec >= 0 ? src.durationSec : 0;
    const modelId = src.modelId || src.modelArtifactId || (meta && (meta.modelId || meta.modelArtifactId)) || null;
    const activeProvider = src.executionProvider || src.activeProvider || null;

    return {
        trackId: validTrackId,
        modelId,
        cacheKey,
        available: true,
        stems: {
            vocals: `eclipse-stem://${cacheKey}/vocals.${ext}`,
            instrumental: `eclipse-stem://${cacheKey}/instrumental.${ext}`,
        },
        format: ext,
        sampleRate,
        channels,
        durationSec,
        activeProvider,
    };
}

function normalizeDeleteResult(result) {
    if (!result || typeof result !== 'object') {
        return { deletedCount: 0, freedBytes: 0, skippedActiveCount: 0 };
    }
    return {
        deletedCount: Number(result.deletedCount) || 0,
        freedBytes: Number(result.freedBytes) || 0,
        skippedActiveCount: Number(result.skippedActiveCount) || 0,
    };
}

/**
 * Register separation IPC handlers and `eclipse-stem://` protocol handler.
 * Safe to call repeatedly (removes prior handlers before re-registering).
 */
function registerStemIpc({
    ipcMain,
    protocol,
    dialog,
    modelManager,
    cacheManager,
    jobManager,
    resolveTrackSource,
    startJob,
    cancelJob,
    getJobStatus,
    getInitStatus,
    getTargetWindow,
    onSetActiveStemMode,
} = {}) {
    let stemProtocolRegistered = false;
    if (protocol && typeof protocol.handle === 'function') {
        if (typeof protocol.unhandle === 'function') {
            try { protocol.unhandle('eclipse-stem'); } catch (_) {}
        }
        protocol.handle('eclipse-stem', (req) => {
            try {
                const res = handleStemProtocolRequest(req, { cacheRoot: cacheManager.cacheRoot });
                const body = res.body ? Readable.toWeb(res.body) : null;
                return new Response(body, {
                    status: res.status,
                    headers: res.headers,
                });
            } catch (_) {
                return new Response('Internal Server Error', {
                    status: 500,
                    headers: { ...STEM_CORS_HEADERS },
                });
            }
        });
        stemProtocolRegistered = true;
    }

    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        return {
            channels: [],
            stemProtocolRegistered,
            emitProgress: () => {},
            clearAllActivePins: () => {},
            dispose: () => {
                if (protocol && typeof protocol.unhandle === 'function' && stemProtocolRegistered) {
                    try { protocol.unhandle('eclipse-stem'); } catch (_) {}
                }
            },
        };
    }

    for (const channel of STEM_IPC_CHANNELS) {
        if (typeof ipcMain.removeHandler === 'function') {
            try { ipcMain.removeHandler(channel); } catch (_) {}
        }
    }

    const activeKeyByTrack = new Map();

    const clearAllActivePins = () => {
        for (const key of activeKeyByTrack.values()) {
            if (cacheManager && typeof cacheManager.unmarkActive === 'function') {
                try { cacheManager.unmarkActive(key); } catch (_) {}
            }
        }
        activeKeyByTrack.clear();
    };

    const releaseTrackPin = (trackId) => {
        const prevKey = activeKeyByTrack.get(trackId);
        if (!prevKey) return;
        activeKeyByTrack.delete(trackId);
        let stillPinned = false;
        for (const key of activeKeyByTrack.values()) {
            if (key === prevKey) {
                stillPinned = true;
                break;
            }
        }
        if (!stillPinned && cacheManager && typeof cacheManager.unmarkActive === 'function') {
            try { cacheManager.unmarkActive(prevKey); } catch (_) {}
        }
    };

    const resolveLatestVerifiedEntry = async (trackId, modelId) => {
        if (!cacheManager) return null;
        let candidates = [];
        if (typeof cacheManager.findEntry === 'function' && modelId) {
            const direct = cacheManager.findEntry({ canonicalTrackId: trackId, modelArtifactId: modelId });
            if (direct && direct.cacheKey) {
                candidates.push([direct.cacheKey, direct]);
            }
        }
        if (candidates.length === 0 && typeof cacheManager.readIndex === 'function') {
            const index = cacheManager.readIndex() || {};
            candidates = Object.entries(index)
                .filter(([, meta]) => {
                    if (!meta || meta.canonicalTrackId !== trackId) return false;
                    if (modelId) {
                        const metaModel = meta.modelId || meta.modelArtifactId;
                        return metaModel === modelId;
                    }
                    return true;
                })
                .sort((a, b) => ((b[1] && b[1].lastAccessedAt) || 0) - ((a[1] && a[1].lastAccessedAt) || 0));
        }

        for (const [cacheKey, meta] of candidates) {
            if (!CACHE_KEY_RE.test(cacheKey)) continue;
            if (typeof cacheManager.verifyEntry === 'function') {
                const verification = await cacheManager.verifyEntry(cacheKey);
                if (!verification || !verification.valid) continue;
                return { cacheKey, meta, manifest: verification.manifest || null };
            }
            const ext = meta && meta.format === 'flac' ? 'flac' : 'wav';
            const entryDir = path.join(cacheManager.cacheRoot, cacheKey);
            const manifestPath = path.join(entryDir, 'manifest.json');
            const vocalsPath = path.join(entryDir, `vocals.${ext}`);
            const instPath = path.join(entryDir, `instrumental.${ext}`);
            if (fs.existsSync(manifestPath) && fs.existsSync(vocalsPath) && fs.existsSync(instPath)) {
                let manifest = null;
                try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (_) { continue; }
                return { cacheKey, meta, manifest };
            }
        }
        return null;
    };

    const emitProgress = (payload) => {
        try {
            const win = typeof getTargetWindow === 'function' ? getTargetWindow() : null;
            if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
                win.webContents.send('separation:progress', payload);
            }
        } catch (_) {}
    };

    ipcMain.handle('separation:get-capabilities', () => modelManager.getCapabilities());

    ipcMain.handle('separation:get-models', () => {
        if (typeof modelManager.listModels === 'function') {
            return modelManager.listModels();
        }
        const caps = modelManager.getCapabilities();
        return Array.isArray(caps && caps.models) ? caps.models : [];
    });

    ipcMain.handle('separation:get-cache-stats', () => {
        if (cacheManager && typeof cacheManager.getStats === 'function') {
            return cacheManager.getStats();
        }
        const index = cacheManager && typeof cacheManager.readIndex === 'function' ? cacheManager.readIndex() : {};
        const entries = Object.values(index || {});
        const totalBytes = entries.reduce((sum, meta) => sum + ((meta && meta.sizeBytes) || 0), 0);
        return {
            totalBytes,
            entryCount: entries.length,
            activeCount: cacheManager && cacheManager.activeCacheKeys ? cacheManager.activeCacheKeys.size : 0,
            maxBytes: (cacheManager && cacheManager.maxCacheBytes) || 0,
        };
    });

    ipcMain.handle('separation:get-init-status', () => {
        const base = typeof getInitStatus === 'function' ? (getInitStatus() || {}) : {};
        return {
            initialized: Boolean(base.initialized !== undefined ? base.initialized : true),
            error: base.error || null,
            workerReady: jobManager && typeof jobManager.isWorkerReady === 'function'
                ? jobManager.isWorkerReady()
                : Boolean(base.workerReady),
            stemProtocolRegistered: base.stemProtocolRegistered !== undefined
                ? Boolean(base.stemProtocolRegistered)
                : stemProtocolRegistered,
        };
    });

    ipcMain.handle('separation:get-status', (_event, trackIdOrJobId) => {
        const validId = validateTrackId(trackIdOrJobId);
        if (jobManager && typeof jobManager.getJobStatus === 'function') {
            return jobManager.getJobStatus(validId);
        }
        return getJobStatus
            ? getJobStatus(validId)
            : { trackId: validId, state: 'idle', stage: 'idle', progress: 0, activeMode: 'original', cached: false };
    });

    ipcMain.handle('separation:start', async (_event, trackId, modelId, options) => {
        const validTrackId = validateTrackId(trackId);
        const validModelId = validateModelId(modelId);
        const validOptions = validateStartOptions(options);

        // Fail-closed gate: NEVER bypass BLOCKED / unverified / tampered model checks.
        const gate = await modelManager.verifyAndCheckInference(validModelId);
        if (!gate || !gate.allowed) {
            return {
                jobId: '',
                trackId: validTrackId,
                modelId: validModelId,
                accepted: false,
                state: 'error',
                code: (gate && gate.code) || 'MODEL_BLOCKED',
                error: (gate && gate.reason) || `Model ${validModelId} is blocked or unverified`,
            };
        }

        if (jobManager && typeof jobManager.startJob === 'function') {
            return jobManager.startJob({
                trackId: validTrackId,
                modelId: validModelId,
                options: validOptions,
                force: validOptions.force,
            });
        }

        if (typeof resolveTrackSource !== 'function' || typeof startJob !== 'function') {
            return {
                jobId: '',
                trackId: validTrackId,
                modelId: validModelId,
                accepted: false,
                state: 'error',
                code: 'STEM_BACKEND_UNAVAILABLE',
                error: 'Stem job runner is unavailable',
            };
        }

        const resolved = await resolveTrackSource(validTrackId);
        if (!resolved || typeof (resolved.stagedPath || resolved.stagedInputPath) !== 'string') {
            return {
                jobId: '',
                trackId: validTrackId,
                modelId: validModelId,
                accepted: false,
                state: 'error',
                code: 'SOURCE_NOT_FOUND',
                error: 'Unable to resolve canonical track source',
            };
        }

        return startJob({
            trackId: validTrackId,
            modelId: validModelId,
            options: validOptions,
            inputPath: resolved.stagedPath || resolved.stagedInputPath,
            sourceFingerprint: resolved.sourceFingerprint,
        });
    });

    ipcMain.handle('separation:cancel', (_event, payloadOrJobId) => {
        let payload = {};
        if (typeof payloadOrJobId === 'string') {
            payload = { jobId: validateTrackId(payloadOrJobId) };
        } else if (payloadOrJobId && typeof payloadOrJobId === 'object' && !Array.isArray(payloadOrJobId)) {
            if (payloadOrJobId.jobId !== undefined && payloadOrJobId.jobId !== '') {
                payload.jobId = validateTrackId(payloadOrJobId.jobId);
            }
            if (payloadOrJobId.trackId !== undefined && payloadOrJobId.trackId !== '') {
                payload.trackId = validateTrackId(payloadOrJobId.trackId);
            }
        }
        if (jobManager && typeof jobManager.cancelJob === 'function') {
            return jobManager.cancelJob(payload);
        }
        return cancelJob ? cancelJob(payload) : { cancelled: false, jobId: payload.jobId || '' };
    });

    ipcMain.handle('separation:get-stem-files', async (_event, trackIdOrPayload) => {
        let trackId;
        let modelId = null;
        if (typeof trackIdOrPayload === 'string') {
            trackId = validateTrackId(trackIdOrPayload);
        } else if (trackIdOrPayload && typeof trackIdOrPayload === 'object' && !Array.isArray(trackIdOrPayload)) {
            trackId = validateTrackId(trackIdOrPayload.trackId);
            if (trackIdOrPayload.modelId !== undefined && trackIdOrPayload.modelId !== null && trackIdOrPayload.modelId !== '') {
                modelId = validateModelId(trackIdOrPayload.modelId);
            }
        } else {
            throw new Error('Invalid get-stem-files argument');
        }

        const entry = await resolveLatestVerifiedEntry(trackId, modelId);
        if (!entry) return null;
        return buildStemEntryResponse(trackId, entry.cacheKey, entry.meta, entry.manifest);
    });

    ipcMain.handle('separation:delete-cache', (_event, trackIdOrPayload) => {
        const collectTrackKeys = (validId) => {
            if (!cacheManager || typeof cacheManager.readIndex !== 'function') return [];
            const index = cacheManager.readIndex() || {};
            return Object.entries(index)
                .filter(([, meta]) => meta && meta.canonicalTrackId === validId)
                .map(([key]) => key);
        };
        const deleteTrackWithInvalidate = (validId) => {
            const candidateKeys = collectTrackKeys(validId);
            const result = normalizeDeleteResult(cacheManager.deleteByTrackId(validId));
            if (result.deletedCount > 0) {
                for (const key of candidateKeys) {
                    if (!(cacheManager.activeCacheKeys && cacheManager.activeCacheKeys.has(key))) {
                        invalidateWavHeaderCache(key);
                    }
                }
            }
            return result;
        };
        if (typeof trackIdOrPayload === 'string') {
            return deleteTrackWithInvalidate(validateTrackId(trackIdOrPayload));
        }
        const payload = (trackIdOrPayload && typeof trackIdOrPayload === 'object' && !Array.isArray(trackIdOrPayload))
            ? trackIdOrPayload
            : {};
        if (payload.all) {
            const result = normalizeDeleteResult(cacheManager.deleteAll());
            invalidateWavHeaderCache();
            return result;
        }
        if (payload.trackId) {
            return deleteTrackWithInvalidate(validateTrackId(payload.trackId));
        }
        return { deletedCount: 0, freedBytes: 0, skippedActiveCount: 0 };
    });

    ipcMain.handle('separation:set-active-mode', async (_event, payload) => {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('Invalid set-active-mode payload: must be an object');
        }
        const validId = validateTrackId(payload.trackId);
        if (!ALLOWED_STEM_MODES.has(payload.mode)) {
            throw new Error('Invalid stem mode');
        }
        const validGains = validateGains(payload.gains);
        let pinnedCacheKey = null;

        if (payload.mode === 'original') {
            releaseTrackPin(validId);
        } else {
            if (typeof payload.cacheKey === 'string' && CACHE_KEY_RE.test(payload.cacheKey)) {
                const candidateKey = payload.cacheKey;
                let meta = null;
                if (cacheManager && typeof cacheManager.readIndex === 'function') {
                    const index = cacheManager.readIndex() || {};
                    meta = index[candidateKey] || null;
                }
                if (!meta || meta.canonicalTrackId !== validId) {
                    throw new Error('Cache key not found or does not belong to track');
                }
                pinnedCacheKey = candidateKey;
            } else {
                const entry = await resolveLatestVerifiedEntry(validId, payload.modelId ? validateModelId(payload.modelId) : null);
                if (entry) pinnedCacheKey = entry.cacheKey;
            }
            if (pinnedCacheKey) {
                const prevKey = activeKeyByTrack.get(validId);
                if (prevKey && prevKey !== pinnedCacheKey) {
                    releaseTrackPin(validId);
                }
                activeKeyByTrack.set(validId, pinnedCacheKey);
                if (cacheManager && typeof cacheManager.markActive === 'function') {
                    try { cacheManager.markActive(pinnedCacheKey); } catch (_) {}
                }
                if (cacheManager && typeof cacheManager.touchEntry === 'function') {
                    try { cacheManager.touchEntry(pinnedCacheKey); } catch (_) {}
                }
            }
        }

        if (onSetActiveStemMode) {
            onSetActiveStemMode({
                trackId: validId,
                mode: payload.mode,
                gains: validGains,
                cacheKey: pinnedCacheKey,
            });
        }
        return { ok: true, mode: payload.mode, cacheKey: pinnedCacheKey };
    });

    ipcMain.handle('separation:import-model', async (_event, payload) => {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return { ok: false, error: 'Invalid import payload' };
        }
        // Explicitly reject renderer-supplied filesystem paths.
        if (payload.path !== undefined || payload.filePath !== undefined || payload.sourcePath !== undefined) {
            return { ok: false, code: 'PATH_NOT_ALLOWED', error: 'Renderer may not supply model file paths' };
        }
        if (payload.acknowledgedLicense !== true) {
            return { ok: false, code: 'LICENSE_NOT_ACKNOWLEDGED', error: 'License acknowledgment is required before importing a local model' };
        }
        if (!dialog || typeof dialog.showOpenDialog !== 'function') {
            return { ok: false, code: 'DIALOG_UNAVAILABLE', error: 'Native file dialog is unavailable' };
        }
        if (typeof modelManager.inspectAndImportUserModel !== 'function') {
            return { ok: false, code: 'IMPORT_UNSUPPORTED', error: 'Local model import is unavailable' };
        }

        const win = typeof getTargetWindow === 'function' ? getTargetWindow() : null;
        const dialogOpts = {
            title: 'Import ONNX Stem Separation Model',
            properties: ['openFile'],
            filters: [{ name: 'ONNX Models', extensions: ['onnx'] }],
        };
        const result = win && !win.isDestroyed()
            ? await dialog.showOpenDialog(win, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);

        if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
            return { cancelled: true };
        }

        const pickedPath = result.filePaths[0];
        const label = typeof payload.label === 'string' ? payload.label.trim().slice(0, 120) : undefined;
        return modelManager.inspectAndImportUserModel(pickedPath, {
            acknowledgedLicense: true,
            spec: payload.spec,
            label,
        });
    });

    ipcMain.handle('separation:download-model', async (_event, modelId) => {
        const validModelId = validateModelId(modelId);
        const gate = modelManager.checkDownloadGate(validModelId);
        if (!gate || !gate.allowed) {
            return {
                allowed: false,
                ok: false,
                code: (gate && gate.code) || 'MODEL_BLOCKED',
                error: (gate && gate.reason) || `Model ${validModelId} download is blocked`,
            };
        }
        return {
            allowed: false,
            ok: false,
            code: 'DOWNLOAD_NOT_IMPLEMENTED',
            error: 'No verified remote model download provider is configured',
        };
    });

    const dispose = () => {
        clearAllActivePins();
        for (const channel of STEM_IPC_CHANNELS) {
            if (typeof ipcMain.removeHandler === 'function') {
                try { ipcMain.removeHandler(channel); } catch (_) {}
            }
        }
        if (protocol && typeof protocol.unhandle === 'function' && stemProtocolRegistered) {
            try { protocol.unhandle('eclipse-stem'); } catch (_) {}
        }
    };

    return {
        channels: STEM_IPC_CHANNELS,
        stemProtocolRegistered,
        emitProgress,
        clearAllActivePins,
        dispose,
    };
}

module.exports = {
    STEM_IPC_CHANNELS,
    validateTrackId,
    validateModelId,
    validateStartOptions,
    validateGains,
    parseByteRange,
    invalidateWavHeaderCache,
    handleStemProtocolRequest,
    registerStemIpc,
};
