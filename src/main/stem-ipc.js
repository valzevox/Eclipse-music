// src/main/stem-ipc.js
'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { parseWav } = require('../server/stem-worker');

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
const ALLOWED_START_OPTIONS = new Set(['preferCpu']);

function validateTrackId(trackId) {
    if (typeof trackId !== 'string' || !TRACK_ID_RE.test(trackId)) {
        throw new Error('Invalid trackId: must match ^[a-zA-Z0-9_-]{1,128}$');
    }
    return trackId;
}

function validateModelId(modelId) {
    if (modelId === undefined || modelId === null) return 'uvr-mdx-net-voc-ft';
    if (typeof modelId !== 'string' || !MODEL_ID_RE.test(modelId)) {
        throw new Error('Invalid modelId');
    }
    return modelId;
}

function validateStartOptions(options) {
    if (options === undefined || options === null) return { preferCpu: false };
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
    return { preferCpu: Boolean(options.preferCpu) };
}

function makeTextResponse(status, body = '', headers = {}) {
    return {
        status,
        headers: { 'Cache-Control': 'no-store', ...headers },
        body: Readable.from(body ? [Buffer.from(body)] : []),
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

/**
 * Handle an `eclipse-stem://<cacheKey>/<stem>.<ext>` request with full security & Range guards.
 * @param {{ url: string, headers?: Record<string, string> }} request
 * @param {{ cacheRoot: string }} options
 * @returns {{ status: number, headers: Record<string, string>, body: Readable }}
 */
function handleStemProtocolRequest(request, { cacheRoot }) {
    if (!request || typeof request.url !== 'string') {
        return makeTextResponse(400, 'Bad Request');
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

    const realRoot = fs.realpathSync(cacheRoot);
    const entryDir = path.join(realRoot, cacheKey);
    const targetFile = path.join(entryDir, filename);
    const manifestPath = path.join(entryDir, 'manifest.json');

    if (!fs.existsSync(manifestPath) || !fs.existsSync(targetFile)) {
        return makeTextResponse(404, 'Stem or manifest not found');
    }

    // Symlink escape guard
    let realTarget;
    let realManifest;
    try {
        realTarget = fs.realpathSync(targetFile);
        realManifest = fs.realpathSync(manifestPath);
    } catch (_) {
        return makeTextResponse(404, 'Not found');
    }

    const relTarget = path.relative(realRoot, realTarget);
    const relManifest = path.relative(realRoot, realManifest);
    if (
        relTarget.startsWith('..') ||
        path.isAbsolute(relTarget) ||
        relManifest.startsWith('..') ||
        path.isAbsolute(relManifest)
    ) {
        return makeTextResponse(403, 'Symlink escape forbidden');
    }

    // Manifest integrity guard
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

    if (expectedExt === 'wav') {
        try {
            parseWav(fs.readFileSync(realTarget));
        } catch (_) {
            return makeTextResponse(500, 'Corrupt WAV');
        }
    }

    const stat = fs.statSync(realTarget);
    const totalSize = stat.size;
    const contentType = expectedExt === 'flac' ? 'audio/flac' : 'audio/wav';
    const baseHeaders = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
    };

    const reqHeaders = request.headers || {};
    const rangeHeader = reqHeaders.range || reqHeaders.Range;
    const range = parseByteRange(rangeHeader, totalSize);

    if (range === 'invalid') {
        return makeTextResponse(416, '', {
            ...baseHeaders,
            'Content-Range': `bytes */${totalSize}`,
        });
    }

    if (range) {
        const chunkLength = range.end - range.start + 1;
        return {
            status: 206,
            headers: {
                ...baseHeaders,
                'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
                'Content-Length': String(chunkLength),
            },
            body: fs.createReadStream(realTarget, { start: range.start, end: range.end }),
        };
    }

    return {
        status: 200,
        headers: {
            ...baseHeaders,
            'Content-Length': String(totalSize),
        },
        body: fs.createReadStream(realTarget),
    };
}

/**
 * Register separation IPC handlers and `eclipse-stem://` protocol handler.
 */
function registerStemIpc({
    ipcMain,
    protocol,
    modelManager,
    cacheManager,
    resolveTrackSource,
    startJob,
    cancelJob,
    getJobStatus,
    onSetActiveStemMode,
}) {
    if (protocol && typeof protocol.handle === 'function') {
        protocol.handle('eclipse-stem', (req) => {
            const res = handleStemProtocolRequest(req, { cacheRoot: cacheManager.cacheRoot });
            return new Response(Readable.toWeb(res.body), {
                status: res.status,
                headers: res.headers,
            });
        });
    }

    if (!ipcMain || typeof ipcMain.handle !== 'function') return;

    ipcMain.handle('separation:get-capabilities', () => modelManager.getCapabilities());

    ipcMain.handle('separation:get-status', (_event, trackId) => {
        const validId = validateTrackId(trackId);
        return getJobStatus ? getJobStatus(validId) : { trackId: validId, state: 'idle', progress: 0, activeMode: 'original', cached: false };
    });

    ipcMain.handle('separation:start', async (_event, trackId, modelId, options) => {
        const validTrackId = validateTrackId(trackId);
        const validModelId = validateModelId(modelId);
        const validOptions = validateStartOptions(options);

        const gate = modelManager.checkDownloadGate(validModelId);
        if (!gate.allowed && !modelManager.isModelInstalled(modelManager.getModel(validModelId))) {
            return { jobId: '', accepted: false, state: 'error', error: gate.reason };
        }

        // Main-process resolution only; never pass cookies/tokens/headers to worker
        const resolved = await resolveTrackSource(validTrackId);
        if (!resolved || typeof resolved.stagedInputPath !== 'string') {
            return { jobId: '', accepted: false, state: 'error', error: 'Unable to resolve canonical track source' };
        }

        return startJob({
            trackId: validTrackId,
            modelId: validModelId,
            options: validOptions,
            inputPath: resolved.stagedInputPath,
            sourceFingerprint: resolved.sourceFingerprint,
        });
    });

    ipcMain.handle('separation:cancel', (_event, payload = {}) => {
        if (payload.trackId !== undefined) validateTrackId(payload.trackId);
        return cancelJob ? cancelJob(payload) : { cancelled: false };
    });

    ipcMain.handle('separation:get-stem-files', (_event, trackId) => {
        const validId = validateTrackId(trackId);
        const index = cacheManager.readIndex();
        const match = Object.entries(index).find(([, meta]) => meta.canonicalTrackId === validId);
        if (!match) return null;
        const [cacheKey, meta] = match;
        const ext = meta.format === 'flac' ? 'flac' : 'wav';
        return {
            trackId: validId,
            available: true,
            stems: {
                vocals: `eclipse-stem://${cacheKey}/vocals.${ext}`,
                instrumental: `eclipse-stem://${cacheKey}/instrumental.${ext}`,
            },
            format: ext,
            sampleRate: 44100,
            durationSec: meta.durationSec || 0,
        };
    });

    ipcMain.handle('separation:delete-cache', (_event, payload = {}) => {
        if (payload.all) return cacheManager.deleteAll();
        if (payload.trackId) {
            return cacheManager.deleteByTrackId(validateTrackId(payload.trackId));
        }
        return { deletedCount: 0, freedBytes: 0 };
    });

    ipcMain.handle('separation:set-active-mode', (_event, payload = {}) => {
        const validId = validateTrackId(payload.trackId);
        if (!ALLOWED_STEM_MODES.has(payload.mode)) {
            throw new Error('Invalid stem mode');
        }
        if (onSetActiveStemMode) {
            onSetActiveStemMode({ trackId: validId, mode: payload.mode, gains: payload.gains });
        }
        return { ok: true, mode: payload.mode };
    });
}

module.exports = {
    validateTrackId,
    validateModelId,
    validateStartOptions,
    parseByteRange,
    handleStemProtocolRequest,
    registerStemIpc,
};
