// src/server/stem-worker.js
// Language: JavaScript (CommonJS) | Runtime: Node.js / Electron UtilityProcess | Target: Hardened stem cache manager, ONNX MDX-Net inference adapter, and worker protocol
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
    parseWavHeader,
    readWavPcm,
    encodeWavPcm16,
    validateMdxSpec,
    runMdxChunkedInference,
} = require('./mdx-stft');

const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const SEPARATION_CONFIG_VERSION = '1.0.0';
const CACHE_KEY_SCHEMA_VERSION = 'v2';
const CACHE_KEY_RE = /^[a-f0-9]{64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const UNSUPPORTED_PLATFORM_REASON = 'Requires 64-bit Windows (x64/ARM64), Apple Silicon, or Linux x64';
const ALLOWED_FORMATS = new Set(['wav']);
const TMP_PREFIX = '.tmp-';

/**
 * Unambiguous length-prefixed canonical encoding: `${byteLen}:${utf8Value}|...`
 * @param {string[]} parts
 * @returns {string}
 */
function encodeCanonicalParts(parts) {
    return parts.map((part) => `${Buffer.byteLength(part, 'utf8')}:${part}`).join('|');
}

/**
 * Compute v2 composite cache key using length-prefixed canonical encoding hashed with SHA-256.
 * Prevents delimiter collisions between inputs such as ('ab', 'c') and ('a', 'bc').
 * @param {{ canonicalTrackId: string, sourceFingerprint: string, modelArtifactId: string, modelVersion: string, separationConfigVersion?: string }} params
 * @returns {string} 64-char lowercase hex SHA-256
 */
function computeCompositeCacheKey({
    canonicalTrackId,
    sourceFingerprint,
    modelArtifactId,
    modelVersion,
    separationConfigVersion = SEPARATION_CONFIG_VERSION,
}) {
    const parts = [
        canonicalTrackId,
        sourceFingerprint,
        modelArtifactId,
        modelVersion,
        separationConfigVersion,
    ];
    for (const part of parts) {
        if (typeof part !== 'string' || !part.length) {
            throw new Error('All composite cache key components must be non-empty strings');
        }
    }
    const encoded = encodeCanonicalParts([CACHE_KEY_SCHEMA_VERSION, ...parts]);
    return crypto.createHash('sha256').update(encoded, 'utf8').digest('hex');
}

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function computeFileSha256Stream(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        let sizeBytes = 0;
        const stream = fs.createReadStream(filePath);
        stream.on('data', (chunk) => {
            sizeBytes += chunk.length;
            hash.update(chunk);
        });
        stream.on('error', reject);
        stream.on('end', () => resolve({ sha256: hash.digest('hex'), sizeBytes }));
    });
}

function isValidCacheKey(cacheKey) {
    return typeof cacheKey === 'string' && CACHE_KEY_RE.test(cacheKey);
}

function isPathContained(rootReal, candidateReal) {
    const rel = path.relative(rootReal, candidateReal);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function safeRmContained(rootReal, targetPath) {
    if (!fs.existsSync(targetPath)) return false;
    let stat;
    try {
        stat = fs.lstatSync(targetPath);
    } catch (_) {
        return false;
    }
    if (stat.isSymbolicLink()) return false;
    let targetReal;
    try {
        targetReal = fs.realpathSync(targetPath);
    } catch (_) {
        return false;
    }
    if (!isPathContained(rootReal, targetReal)) return false;
    fs.rmSync(targetReal, { recursive: true, force: true });
    return true;
}

/**
 * Atomically write a file via a `.part` staging file and rename.
 * @param {string} targetPath
 * @param {Buffer|string} data
 */
function atomicWriteFileSync(targetPath, data) {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const partPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.part`;
    try {
        fs.writeFileSync(partPath, data);
        fs.renameSync(partPath, targetPath);
    } catch (err) {
        try {
            if (fs.existsSync(partPath)) fs.rmSync(partPath, { force: true });
        } catch (_) { /* ignore cleanup failure */ }
        throw err;
    }
}

/**
 * Purge incomplete `.part` files and `.tmp-*` staging directories in stem-cache on startup.
 * Explicitly skips symbolic links and checks realpath containment.
 * @param {string} cacheRoot
 * @returns {number} count of removed incomplete entries
 */
function purgeIncompletePartFiles(cacheRoot) {
    if (!fs.existsSync(cacheRoot)) return 0;
    let rootReal;
    try {
        rootReal = fs.realpathSync(cacheRoot);
    } catch (_) {
        return 0;
    }

    let removed = 0;
    let entries;
    try {
        entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    } catch (_) {
        return 0;
    }
    for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const fullPath = path.join(cacheRoot, entry.name);
        if (entry.name.endsWith('.part') || entry.name.startsWith(TMP_PREFIX)) {
            if (safeRmContained(rootReal, fullPath)) {
                removed += 1;
            }
            continue;
        }
        if (entry.isDirectory()) {
            let dirReal;
            try {
                dirReal = fs.realpathSync(fullPath);
            } catch (_) {
                continue;
            }
            if (!isPathContained(rootReal, dirReal)) continue;
            let subEntries;
            try {
                subEntries = fs.readdirSync(dirReal, { withFileTypes: true });
            } catch (_) {
                continue;
            }
            for (const sub of subEntries) {
                if (sub.isSymbolicLink()) continue;
                if (sub.name.endsWith('.part') || sub.name.startsWith(TMP_PREFIX)) {
                    if (safeRmContained(rootReal, path.join(dirReal, sub.name))) {
                        removed += 1;
                    }
                }
            }
        }
    }
    return removed;
}

/**
 * Strictly parse and validate a RIFF/WAVE buffer via mdx-stft's single-source validator.
 * @param {Buffer} buffer
 */
function parseWav(buffer) {
    return parseWavHeader(buffer);
}

function validateWavBuffer(buffer) {
    return parseWav(buffer);
}

function inspectEntryOnDisk(rootReal, cacheKey) {
    if (!isValidCacheKey(cacheKey)) return null;
    const entryDir = path.join(rootReal, cacheKey);
    let dirStat;
    try {
        dirStat = fs.lstatSync(entryDir);
    } catch (_) {
        return null;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    let entryReal;
    try {
        entryReal = fs.realpathSync(entryDir);
    } catch (_) {
        return null;
    }
    if (!isPathContained(rootReal, entryReal)) return null;

    const manifestPath = path.join(entryReal, 'manifest.json');
    let manifestStat;
    try {
        manifestStat = fs.lstatSync(manifestPath);
    } catch (_) {
        return null;
    }
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) return null;
    const manifestReal = fs.realpathSync(manifestPath);
    if (!isPathContained(entryReal, manifestReal)) return null;

    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestReal, 'utf8'));
    } catch (_) {
        return null;
    }
    if (!manifest || typeof manifest !== 'object' || manifest.cacheKey !== cacheKey) return null;
    if (manifest.schemaVersion !== 2) return null;
    const format = manifest.format;
    if (!ALLOWED_FORMATS.has(format)) return null;
    const sepCfgVersion = manifest.separationConfigVersion === undefined
        ? SEPARATION_CONFIG_VERSION
        : manifest.separationConfigVersion;
    if (
        typeof manifest.canonicalTrackId !== 'string' || !manifest.canonicalTrackId.length
        || typeof manifest.sourceFingerprint !== 'string' || !manifest.sourceFingerprint.length
        || typeof manifest.modelArtifactId !== 'string' || !manifest.modelArtifactId.length
        || typeof manifest.modelVersion !== 'string' || !manifest.modelVersion.length
        || typeof sepCfgVersion !== 'string' || !sepCfgVersion.length
    ) {
        return null;
    }
    let expectedCacheKey;
    try {
        expectedCacheKey = computeCompositeCacheKey({
            canonicalTrackId: manifest.canonicalTrackId,
            sourceFingerprint: manifest.sourceFingerprint,
            modelArtifactId: manifest.modelArtifactId,
            modelVersion: manifest.modelVersion,
            separationConfigVersion: sepCfgVersion,
        });
    } catch (_) {
        return null;
    }
    if (expectedCacheKey !== cacheKey) return null;
    if (
        !manifest.sha256 || typeof manifest.sha256 !== 'object'
        || typeof manifest.sha256.vocals !== 'string' || !SHA256_HEX_RE.test(manifest.sha256.vocals)
        || typeof manifest.sha256.instrumental !== 'string' || !SHA256_HEX_RE.test(manifest.sha256.instrumental)
    ) {
        return null;
    }

    const vocalsPath = path.join(entryReal, `vocals.${format}`);
    const instrumentalPath = path.join(entryReal, `instrumental.${format}`);
    let vocalsStat;
    let instStat;
    try {
        vocalsStat = fs.lstatSync(vocalsPath);
        instStat = fs.lstatSync(instrumentalPath);
    } catch (_) {
        return null;
    }
    if (vocalsStat.isSymbolicLink() || !vocalsStat.isFile()) return null;
    if (instStat.isSymbolicLink() || !instStat.isFile()) return null;

    const vocalsReal = fs.realpathSync(vocalsPath);
    const instReal = fs.realpathSync(instrumentalPath);
    if (!isPathContained(entryReal, vocalsReal) || !isPathContained(entryReal, instReal)) return null;

    const totalSize = vocalsStat.size + instStat.size + manifestStat.size;
    if (!manifest.sizeBytes || typeof manifest.sizeBytes !== 'object') return null;
    if (
        !Number.isInteger(manifest.sizeBytes.vocals) || manifest.sizeBytes.vocals !== vocalsStat.size
        || !Number.isInteger(manifest.sizeBytes.instrumental) || manifest.sizeBytes.instrumental !== instStat.size
        || !Number.isInteger(manifest.sizeBytes.manifest) || manifest.sizeBytes.manifest !== manifestStat.size
        || !Number.isInteger(manifest.sizeBytes.total) || manifest.sizeBytes.total !== totalSize
    ) {
        return null;
    }
    return {
        entryDir: entryReal,
        manifestPath: manifestReal,
        manifest,
        vocalsPath: vocalsReal,
        instrumentalPath: instReal,
        vocalsSize: vocalsStat.size,
        instrumentalSize: instStat.size,
        manifestSize: manifestStat.size,
        sizeBytes: totalSize,
    };
}

class StemCacheManager {
    /**
     * @param {{ cacheRoot: string, maxCacheBytes?: number }} options
     */
    constructor({ cacheRoot, maxCacheBytes = DEFAULT_MAX_CACHE_BYTES }) {
        if (!cacheRoot) throw new Error('cacheRoot is required');
        if (typeof maxCacheBytes !== 'number' || !Number.isFinite(maxCacheBytes) || maxCacheBytes < 0) {
            throw new RangeError('maxCacheBytes must be a finite non-negative number');
        }
        this.cacheRoot = cacheRoot;
        this.maxCacheBytes = maxCacheBytes;
        this.indexPath = path.join(cacheRoot, 'index.json');
        this.activeCacheKeys = new Set();
        fs.mkdirSync(this.cacheRoot, { recursive: true });
    }

    _rootReal() {
        fs.mkdirSync(this.cacheRoot, { recursive: true });
        return fs.realpathSync(this.cacheRoot);
    }

    /**
     * Startup recovery: purge incomplete staging files/dirs and reconcile index.json against disk.
     */
    initialize() {
        const purged = purgeIncompletePartFiles(this.cacheRoot);
        const reconciled = this.reconcileIndex();
        return { purged, reconciled };
    }

    setActiveCacheKeys(keys) {
        this.activeCacheKeys = new Set(Array.isArray(keys) ? keys.filter(isValidCacheKey) : []);
    }

    markActive(cacheKey) {
        if (isValidCacheKey(cacheKey)) this.activeCacheKeys.add(cacheKey);
    }

    unmarkActive(cacheKey) {
        this.activeCacheKeys.delete(cacheKey);
    }

    readIndex() {
        if (!fs.existsSync(this.indexPath)) return {};
        try {
            const stat = fs.lstatSync(this.indexPath);
            if (stat.isSymbolicLink() || !stat.isFile()) return {};
            const raw = fs.readFileSync(this.indexPath, 'utf8');
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_) {
            return {};
        }
    }

    writeIndex(index) {
        atomicWriteFileSync(this.indexPath, JSON.stringify(index, null, 2));
    }

    touchEntry(cacheKey) {
        if (!isValidCacheKey(cacheKey)) return false;
        const index = this.readIndex();
        if (index[cacheKey]) {
            index[cacheKey].lastAccessedAt = Date.now();
            this.writeIndex(index);
            return true;
        }
        return false;
    }

    reconcileIndex() {
        const rootReal = this._rootReal();
        const oldIndex = this.readIndex();
        const newIndex = {};
        const droppedKeys = [];
        const addedKeys = [];
        let changed = false;
        let totalBytes = 0;

        for (const key of Object.keys(oldIndex)) {
            if (!isValidCacheKey(key)) {
                droppedKeys.push(key);
                changed = true;
            }
        }

        const dirEntries = fs.readdirSync(rootReal, { withFileTypes: true });
        const diskKeys = new Set();
        for (const entry of dirEntries) {
            if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
            if (!isValidCacheKey(entry.name)) continue;
            diskKeys.add(entry.name);
        }

        for (const key of Object.keys(oldIndex)) {
            if (!isValidCacheKey(key)) continue;
            if (!diskKeys.has(key)) {
                droppedKeys.push(key);
                changed = true;
            }
        }

        for (const key of diskKeys) {
            const info = inspectEntryOnDisk(rootReal, key);
            if (!info) {
                if (oldIndex[key]) {
                    droppedKeys.push(key);
                    changed = true;
                }
                continue;
            }
            const prev = oldIndex[key];
            if (!prev) {
                addedKeys.push(key);
                changed = true;
            } else if (prev.sizeBytes !== info.sizeBytes) {
                changed = true;
            }
            const m = info.manifest;
            newIndex[key] = {
                canonicalTrackId: m.canonicalTrackId,
                sourceFingerprint: m.sourceFingerprint,
                modelArtifactId: m.modelArtifactId,
                modelVersion: m.modelVersion,
                separationConfigVersion: m.separationConfigVersion || SEPARATION_CONFIG_VERSION,
                executionProvider: m.executionProvider || 'cpu',
                sizeBytes: info.sizeBytes,
                lastAccessedAt: prev && Number.isFinite(prev.lastAccessedAt)
                    ? prev.lastAccessedAt
                    : (Date.parse(m.createdAt) || Date.now()),
                format: m.format,
                sampleRate: m.sampleRate || 44100,
                channels: m.channels || 2,
                durationSec: m.durationSec || 0,
            };
            totalBytes += info.sizeBytes;
        }

        if (changed) {
            this.writeIndex(newIndex);
        }
        return {
            entryCount: Object.keys(newIndex).length,
            totalBytes,
            droppedKeys,
            addedKeys,
        };
    }

    findEntry({
        canonicalTrackId,
        modelArtifactId,
        sourceFingerprint,
        separationConfigVersion,
    } = {}) {
        const index = this.readIndex();
        const matches = [];
        for (const [cacheKey, meta] of Object.entries(index)) {
            if (!isValidCacheKey(cacheKey) || !meta || typeof meta !== 'object') continue;
            if (canonicalTrackId != null && meta.canonicalTrackId !== canonicalTrackId) continue;
            if (modelArtifactId != null && meta.modelArtifactId !== modelArtifactId) continue;
            if (sourceFingerprint != null && meta.sourceFingerprint !== sourceFingerprint) continue;
            if (
                separationConfigVersion != null
                && (meta.separationConfigVersion || SEPARATION_CONFIG_VERSION) !== separationConfigVersion
            ) {
                continue;
            }
            matches.push({ cacheKey, ...meta });
        }
        if (matches.length === 0) return null;
        matches.sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0));
        return matches[0];
    }

    findEntryByTrackId(canonicalTrackId, modelArtifactId = undefined) {
        if (!canonicalTrackId) return null;
        return this.findEntry({ canonicalTrackId, modelArtifactId });
    }

    async verifyEntry(cacheKey, { validateHashes = true } = {}) {
        if (!isValidCacheKey(cacheKey)) {
            return { valid: false, reason: 'Invalid cacheKey' };
        }
        const rootReal = this._rootReal();
        const info = inspectEntryOnDisk(rootReal, cacheKey);
        if (!info) {
            return { valid: false, reason: 'Cache entry missing, corrupt, or failed containment check' };
        }

        const expectedSizes = info.manifest.sizeBytes;
        if (expectedSizes && typeof expectedSizes === 'object') {
            if (Number.isInteger(expectedSizes.vocals) && info.vocalsSize !== expectedSizes.vocals) {
                return { valid: false, reason: 'vocals size mismatch' };
            }
            if (Number.isInteger(expectedSizes.instrumental) && info.instrumentalSize !== expectedSizes.instrumental) {
                return { valid: false, reason: 'instrumental size mismatch' };
            }
        }

        if (validateHashes) {
            const expectedSha = info.manifest.sha256;
            if (!expectedSha || typeof expectedSha.vocals !== 'string' || typeof expectedSha.instrumental !== 'string') {
                return { valid: false, reason: 'Missing manifest SHA-256 digests' };
            }
            const [vocalsHash, instHash] = await Promise.all([
                computeFileSha256Stream(info.vocalsPath),
                computeFileSha256Stream(info.instrumentalPath),
            ]);
            if (vocalsHash.sha256.toLowerCase() !== expectedSha.vocals.toLowerCase()) {
                return { valid: false, reason: 'vocals SHA-256 verification failed' };
            }
            if (instHash.sha256.toLowerCase() !== expectedSha.instrumental.toLowerCase()) {
                return { valid: false, reason: 'instrumental SHA-256 verification failed' };
            }
        }

        return {
            valid: true,
            cacheKey,
            entryDir: info.entryDir,
            manifest: info.manifest,
            vocalsPath: info.vocalsPath,
            instrumentalPath: info.instrumentalPath,
            sizeBytes: info.sizeBytes,
        };
    }

    getStats() {
        const rootReal = this._rootReal();
        const index = this.readIndex();
        const entries = [];
        let totalBytes = 0;

        for (const [cacheKey, meta] of Object.entries(index)) {
            if (!isValidCacheKey(cacheKey)) continue;
            const info = inspectEntryOnDisk(rootReal, cacheKey);
            const sizeBytes = info ? info.sizeBytes : (meta && meta.sizeBytes ? meta.sizeBytes : 0);
            totalBytes += sizeBytes;
            entries.push({
                cacheKey,
                canonicalTrackId: meta.canonicalTrackId,
                modelArtifactId: meta.modelArtifactId,
                modelVersion: meta.modelVersion,
                format: meta.format,
                sampleRate: meta.sampleRate,
                durationSec: meta.durationSec,
                lastAccessedAt: meta.lastAccessedAt,
                sizeBytes,
                active: this.activeCacheKeys.has(cacheKey),
                presentOnDisk: Boolean(info),
            });
        }

        return {
            totalBytes,
            entryCount: entries.length,
            activeCount: entries.filter((e) => e.active).length,
            maxBytes: this.maxCacheBytes,
            entries,
        };
    }

    getCacheSize() {
        return this.getStats();
    }

    /**
     * Atomically commit separated stem buffers and manifest into `<cacheRoot>/<cacheKey>/`
     * via a staging directory and atomic directory rename.
     * @param {object} params
     */
    commitStems({
        cacheKey,
        canonicalTrackId,
        sourceFingerprint,
        modelArtifactId,
        modelVersion,
        separationConfigVersion = SEPARATION_CONFIG_VERSION,
        executionProvider = 'cpu',
        format = 'wav',
        sampleRate = 44100,
        channels = 2,
        durationSec = 0,
        vocalsBuffer,
        instrumentalBuffer,
        updateIndex = true,
    }) {
        if (!isValidCacheKey(cacheKey)) {
            throw new Error('Invalid cacheKey');
        }
        if (this.activeCacheKeys.has(cacheKey)) {
            const err = new Error(`Cannot overwrite active cache entry ${cacheKey}`);
            err.code = 'CACHE_ENTRY_ACTIVE';
            throw err;
        }
        if (!ALLOWED_FORMATS.has(format)) {
            throw new Error(`Unsupported stem format "${format}"; only "wav" is allowed`);
        }

        const expectedKey = computeCompositeCacheKey({
            canonicalTrackId,
            sourceFingerprint,
            modelArtifactId,
            modelVersion,
            separationConfigVersion,
        });
        if (cacheKey !== expectedKey) {
            const err = new Error('cacheKey does not match composite key derived from identity fields');
            err.code = 'CACHE_KEY_MISMATCH';
            throw err;
        }

        const vocalsWav = validateWavBuffer(vocalsBuffer);
        const instWav = validateWavBuffer(instrumentalBuffer);
        const actualSampleRate = vocalsWav.sampleRate || sampleRate;
        const actualChannels = vocalsWav.channels || channels;
        if (instWav.sampleRate !== actualSampleRate || instWav.channels !== actualChannels) {
            throw new Error('Stem WAV sampleRate/channels mismatch between vocals and instrumental');
        }

        const rootReal = this._rootReal();
        const entryDir = path.join(rootReal, cacheKey);
        if (fs.existsSync(entryDir)) {
            const existingStat = fs.lstatSync(entryDir);
            if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
                throw new Error('Existing cache entry target is not a regular directory');
            }
            const existingReal = fs.realpathSync(entryDir);
            if (!isPathContained(rootReal, existingReal)) {
                throw new Error('Existing cache entry escapes cacheRoot');
            }
        }

        const stagingDir = path.join(rootReal, `${TMP_PREFIX}${cacheKey}-${crypto.randomBytes(6).toString('hex')}`);
        const vocalsName = `vocals.${format}`;
        const instrumentalName = `instrumental.${format}`;

        const manifestBase = {
            schemaVersion: 2,
            cacheKey,
            canonicalTrackId,
            sourceFingerprint,
            modelArtifactId,
            modelVersion,
            separationConfigVersion,
            executionProvider,
            format,
            sampleRate: actualSampleRate,
            channels: actualChannels,
            durationSec,
            createdAt: new Date().toISOString(),
            sha256: {
                vocals: sha256Buffer(vocalsBuffer),
                instrumental: sha256Buffer(instrumentalBuffer),
            },
        };
        const manifestDraft = JSON.stringify({
            ...manifestBase,
            sizeBytes: {
                vocals: vocalsBuffer.length,
                instrumental: instrumentalBuffer.length,
                manifest: 0,
                total: 0,
            },
        }, null, 2);
        let manifestJson = manifestDraft;
        // Stabilize exact manifest byte length (converges in 1-2 iterations)
        for (let i = 0; i < 3; i += 1) {
            const mLen = Buffer.byteLength(manifestJson, 'utf8');
            const total = vocalsBuffer.length + instrumentalBuffer.length + mLen;
            const nextJson = JSON.stringify({
                ...manifestBase,
                sizeBytes: {
                    vocals: vocalsBuffer.length,
                    instrumental: instrumentalBuffer.length,
                    manifest: mLen,
                    total,
                },
            }, null, 2);
            if (nextJson === manifestJson) break;
            manifestJson = nextJson;
        }
        const manifestBuf = Buffer.from(manifestJson, 'utf8');
        const manifest = JSON.parse(manifestJson);
        const totalSizeBytes = vocalsBuffer.length + instrumentalBuffer.length + manifestBuf.length;

        fs.mkdirSync(stagingDir, { recursive: false });
        let backupDir = null;
        try {
            fs.writeFileSync(path.join(stagingDir, vocalsName), vocalsBuffer);
            fs.writeFileSync(path.join(stagingDir, instrumentalName), instrumentalBuffer);
            fs.writeFileSync(path.join(stagingDir, 'manifest.json'), manifestBuf);

            if (fs.existsSync(entryDir)) {
                backupDir = path.join(rootReal, `${TMP_PREFIX}old-${cacheKey}-${crypto.randomBytes(6).toString('hex')}`);
                fs.renameSync(entryDir, backupDir);
            }
            fs.renameSync(stagingDir, entryDir);
            if (backupDir && fs.existsSync(backupDir)) {
                safeRmContained(rootReal, backupDir);
            }
        } catch (err) {
            if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(entryDir)) {
                try {
                    fs.renameSync(backupDir, entryDir);
                } catch (_) { /* ignore rollback error */ }
            }
            safeRmContained(rootReal, stagingDir);
            throw err;
        }

        if (updateIndex !== false) {
            this.recordCommittedEntry(manifest, totalSizeBytes);
        }

        return manifest;
    }

    /**
     * Record a worker-committed cache entry in index.json and enforce LRU eviction (Main-process single writer).
     * @param {object} manifest
     * @param {number} [entrySizeBytes]
     */
    recordCommittedEntry(manifest, entrySizeBytes) {
        if (!manifest || typeof manifest !== 'object' || !isValidCacheKey(manifest.cacheKey)) {
            throw new Error('Invalid committed stem manifest');
        }
        if (!ALLOWED_FORMATS.has(manifest.format)) {
            throw new Error(`Unsupported stem format "${manifest.format}"`);
        }
        const sepCfgVersion = manifest.separationConfigVersion || SEPARATION_CONFIG_VERSION;
        const expectedKey = computeCompositeCacheKey({
            canonicalTrackId: manifest.canonicalTrackId,
            sourceFingerprint: manifest.sourceFingerprint,
            modelArtifactId: manifest.modelArtifactId,
            modelVersion: manifest.modelVersion,
            separationConfigVersion: sepCfgVersion,
        });
        if (manifest.cacheKey !== expectedKey) {
            const err = new Error('Committed manifest cacheKey does not match identity fields');
            err.code = 'CACHE_KEY_MISMATCH';
            throw err;
        }

        let sizeBytes = 0;
        if (Number.isInteger(entrySizeBytes) && entrySizeBytes > 0) {
            sizeBytes = entrySizeBytes;
        } else if (manifest.sizeBytes && Number.isInteger(manifest.sizeBytes.total) && manifest.sizeBytes.total > 0) {
            sizeBytes = manifest.sizeBytes.total;
        } else {
            const info = inspectEntryOnDisk(this._rootReal(), manifest.cacheKey);
            sizeBytes = info ? info.sizeBytes : 0;
        }

        const index = this.readIndex();
        const entry = {
            canonicalTrackId: manifest.canonicalTrackId,
            sourceFingerprint: manifest.sourceFingerprint,
            modelArtifactId: manifest.modelArtifactId,
            modelVersion: manifest.modelVersion,
            separationConfigVersion: sepCfgVersion,
            executionProvider: manifest.executionProvider || 'cpu',
            sizeBytes,
            lastAccessedAt: Date.now(),
            format: manifest.format,
            sampleRate: manifest.sampleRate || 44100,
            channels: manifest.channels || 2,
            durationSec: manifest.durationSec || 0,
        };
        index[manifest.cacheKey] = entry;
        this.writeIndex(index);
        const eviction = this.evictIfNeeded();
        return { entry, ...eviction };
    }

    /**
     * Reconcile disk sizes and evict least-recently-used entries when total size exceeds maxCacheBytes,
     * explicitly protecting any cacheKey in `this.activeCacheKeys`.
     * @returns {{ evictedKeys: string[], freedBytes: number }}
     */
    evictIfNeeded() {
        this.reconcileIndex();
        const rootReal = this._rootReal();
        const index = this.readIndex();
        const entries = Object.entries(index).filter(([key]) => isValidCacheKey(key));
        let totalBytes = entries.reduce((sum, [, meta]) => sum + (meta.sizeBytes || 0), 0);
        if (totalBytes <= this.maxCacheBytes) {
            return { evictedKeys: [], freedBytes: 0 };
        }

        entries.sort((a, b) => (a[1].lastAccessedAt || 0) - (b[1].lastAccessedAt || 0));

        const evictedKeys = [];
        let freedBytes = 0;

        for (const [key, meta] of entries) {
            if (totalBytes <= this.maxCacheBytes) break;
            if (this.activeCacheKeys.has(key)) continue;

            const entryDir = path.join(rootReal, key);
            if (fs.existsSync(entryDir) && !safeRmContained(rootReal, entryDir)) {
                continue;
            }
            delete index[key];
            const size = meta.sizeBytes || 0;
            totalBytes -= size;
            freedBytes += size;
            evictedKeys.push(key);
        }

        if (evictedKeys.length > 0) {
            this.writeIndex(index);
        }
        return { evictedKeys, freedBytes };
    }

    deleteByTrackId(canonicalTrackId) {
        const rootReal = this._rootReal();
        const index = this.readIndex();
        let deletedCount = 0;
        let freedBytes = 0;
        let skippedActiveCount = 0;
        for (const [key, meta] of Object.entries(index)) {
            if (!isValidCacheKey(key)) continue;
            if (!meta || meta.canonicalTrackId !== canonicalTrackId) continue;
            if (this.activeCacheKeys.has(key)) {
                skippedActiveCount += 1;
                continue;
            }
            const entryDir = path.join(rootReal, key);
            if (fs.existsSync(entryDir) && !safeRmContained(rootReal, entryDir)) {
                continue;
            }
            freedBytes += meta.sizeBytes || 0;
            deletedCount += 1;
            delete index[key];
        }
        if (deletedCount > 0) this.writeIndex(index);
        return { deletedCount, freedBytes, skippedActiveCount };
    }

    deleteAll() {
        const rootReal = this._rootReal();
        const index = this.readIndex();
        let deletedCount = 0;
        let freedBytes = 0;
        let skippedActiveCount = 0;
        const remaining = {};
        for (const [key, meta] of Object.entries(index)) {
            if (!isValidCacheKey(key)) continue;
            if (this.activeCacheKeys.has(key)) {
                remaining[key] = meta;
                skippedActiveCount += 1;
                continue;
            }
            const entryDir = path.join(rootReal, key);
            if (fs.existsSync(entryDir) && !safeRmContained(rootReal, entryDir)) {
                remaining[key] = meta;
                continue;
            }
            freedBytes += (meta && meta.sizeBytes) || 0;
            deletedCount += 1;
        }
        this.writeIndex(remaining);
        return { deletedCount, freedBytes, skippedActiveCount };
    }
}

function createAbortError(message = 'JOB_CANCELLED') {
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
}

function isAbortError(err) {
    return Boolean(
        err && (
            err.name === 'AbortError'
            || err.code === 'ABORT_ERR'
            || err.message === 'JOB_CANCELLED'
        )
    );
}

/**
 * Create a real ONNX Runtime MDX-Net inference adapter with clean DirectML -> CPU fallback.
 * @param {{ ort: object, modelPath: string, spec: object, preferredProvider?: 'dml'|'cpu', intraOpNumThreads?: number, logger?: object }} options
 */
async function createOnnxMdxInferFn({
    ort,
    modelPath,
    spec,
    preferredProvider = 'dml',
    intraOpNumThreads = 0,
    logger = console,
}) {
    if (!ort || typeof ort.InferenceSession?.create !== 'function' || typeof ort.Tensor !== 'function') {
        throw new Error('Valid onnxruntime-node module is required');
    }
    if (typeof modelPath !== 'string' || !modelPath.trim()) {
        throw new Error('modelPath must be a non-empty string');
    }
    const modelStat = fs.lstatSync(modelPath);
    if (modelStat.isSymbolicLink() || !modelStat.isFile()) {
        throw new Error('modelPath must reference a regular non-symlink file');
    }

    const validatedSpec = validateMdxSpec(spec);
    const primaryStem = validatedSpec.primaryStem || 'vocals';
    const normalizedPreferred = preferredProvider === 'cpu' ? 'cpu' : 'dml';
    const threads = Number.isInteger(intraOpNumThreads) && intraOpNumThreads > 0 ? intraOpNumThreads : 0;

    let session = null;
    let activeProvider = normalizedPreferred;
    let fallbackReason = null;

    const createOpts = (provider) => ({
        executionProviders: [provider],
        ...(threads > 0 ? { intraOpNumThreads: threads } : {}),
    });

    if (normalizedPreferred === 'dml') {
        try {
            session = await ort.InferenceSession.create(modelPath, createOpts('dml'));
            activeProvider = 'dml';
        } catch (err) {
            fallbackReason = err && err.message ? err.message : String(err);
            if (logger && typeof logger.warn === 'function') {
                logger.warn(`[stem-worker] DirectML provider unavailable, falling back to CPU: ${fallbackReason}`);
            }
            session = await ort.InferenceSession.create(modelPath, createOpts('cpu'));
            activeProvider = 'cpu';
        }
    } else {
        session = await ort.InferenceSession.create(modelPath, createOpts('cpu'));
        activeProvider = 'cpu';
    }

    const inputNames = Array.isArray(session.inputNames) ? [...session.inputNames] : [];
    const outputNames = Array.isArray(session.outputNames) ? [...session.outputNames] : [];
    if (!inputNames.includes(validatedSpec.inputName) || !outputNames.includes(validatedSpec.outputName)) {
        if (typeof session.release === 'function') {
            try {
                await session.release();
            } catch (_) { /* ignore release failure */ }
        }
        throw new Error(
            `Model tensor mismatch: inputs=[${inputNames.join(', ')}] outputs=[${outputNames.join(', ')}], `
            + `expected "${validatedSpec.inputName}" -> "${validatedSpec.outputName}"`
        );
    }

    let disposed = false;
    const dispose = async () => {
        if (disposed) return;
        disposed = true;
        if (session && typeof session.release === 'function') {
            try {
                await session.release();
            } catch (_) { /* ignore release failure */ }
        }
        session = null;
    };

    const inferFn = async ({
        inputPath,
        inputSha256,
        spec: jobSpec,
        signal,
        onProgress,
        onStage,
    }) => {
        if (disposed || !session) {
            throw new Error('ONNX inference session has been disposed');
        }
        if (signal && signal.aborted) {
            throw createAbortError('JOB_CANCELLED');
        }

        const activeSpec = jobSpec ? validateMdxSpec(jobSpec) : validatedSpec;
        const activePrimaryStem = jobSpec && jobSpec.primaryStem !== undefined
            ? activeSpec.primaryStem
            : primaryStem;

        const inputStat = fs.lstatSync(inputPath);
        if (inputStat.isSymbolicLink() || !inputStat.isFile()) {
            throw new Error('inputPath must reference a regular non-symlink file');
        }
        if (typeof inputSha256 === 'string' && inputSha256.length > 0) {
            const { sha256 } = await computeFileSha256Stream(inputPath);
            if (sha256.toLowerCase() !== inputSha256.toLowerCase()) {
                const err = new Error('Staged input WAV SHA-256 verification failed');
                err.code = 'INPUT_HASH_MISMATCH';
                throw err;
            }
        }

        if (typeof onStage === 'function') onStage('decoding');
        const decoded = readWavPcm(inputPath);
        if (signal && signal.aborted) {
            throw createAbortError('JOB_CANCELLED');
        }

        if (typeof onStage === 'function') onStage('separating');
        const out = await runMdxChunkedInference({
            channelData: decoded.channelData,
            sampleRate: decoded.sampleRate,
            spec: activeSpec,
            signal,
            onProgress,
            runChunk: async (tensorData, dims) => {
                const inputTensor = new ort.Tensor('float32', tensorData, dims);
                let outputs = null;
                let outTensor = null;
                try {
                    outputs = await session.run({ [activeSpec.inputName]: inputTensor });
                    outTensor = outputs && outputs[activeSpec.outputName];
                    if (!outTensor || !outTensor.data) {
                        throw new Error(`ONNX session returned no output tensor "${activeSpec.outputName}"`);
                    }
                    const copied = outTensor.data instanceof Float32Array
                        ? new Float32Array(outTensor.data)
                        : Float32Array.from(outTensor.data);
                    const outDims = outTensor.dims ? Array.from(outTensor.dims) : undefined;
                    return { data: copied, dims: outDims };
                } finally {
                    try {
                        if (typeof inputTensor.dispose === 'function') inputTensor.dispose();
                    } catch (_) { /* ignore dispose error */ }
                    const toDispose = new Set();
                    if (outTensor) toDispose.add(outTensor);
                    if (outputs && typeof outputs === 'object') {
                        for (const tensor of Object.values(outputs)) {
                            if (tensor) toDispose.add(tensor);
                        }
                    }
                    for (const tensor of toDispose) {
                        try {
                            if (typeof tensor.dispose === 'function') tensor.dispose();
                        } catch (_) { /* ignore dispose error */ }
                    }
                }
            },
        });

        if (signal && signal.aborted) {
            throw createAbortError('JOB_CANCELLED');
        }

        if (typeof onStage === 'function') onStage('encoding');
        const vocalsChannels = activePrimaryStem === 'instrumental' ? out.secondary : out.primary;
        const instrumentalChannels = activePrimaryStem === 'instrumental' ? out.primary : out.secondary;

        const vocalsBuffer = encodeWavPcm16(vocalsChannels, out.sampleRate);
        const instrumentalBuffer = encodeWavPcm16(instrumentalChannels, out.sampleRate);

        return {
            vocalsBuffer,
            instrumentalBuffer,
            durationSec: out.numFrames / out.sampleRate,
            sampleRate: out.sampleRate,
            channels: 2,
            activeProvider,
            fallbackReason,
            chunksProcessed: out.chunksProcessed,
        };
    };

    return {
        inferFn,
        activeProvider,
        fallbackReason,
        inputNames,
        outputNames,
        dispose,
    };
}

/**
 * Isolated worker job runner with AbortSignal cancellation and optional ONNX session caching.
 */
class StemWorkerRunner {
    /**
     * @param {{ cacheManager: StemCacheManager, inferFn?: Function, ortLoader?: () => object, logger?: object, skipIndexUpdate?: boolean }} options
     */
    constructor({ cacheManager, inferFn = null, ortLoader = null, logger = console, skipIndexUpdate = false } = {}) {
        this.cacheManager = cacheManager;
        this.inferFn = inferFn || null;
        this.ortLoader = typeof ortLoader === 'function' ? ortLoader : null;
        this.logger = logger;
        this.skipIndexUpdate = Boolean(skipIndexUpdate);
        this.activeJobs = new Map(); // jobId -> AbortController
        this._activePromises = new Map(); // jobId -> Promise
        this._shuttingDown = false;
        this._cachedAdapter = null;
        this._cachedAdapterKey = null;
    }

    _loadOrt() {
        return this.ortLoader ? this.ortLoader() : require('onnxruntime-node');
    }

    async _waitForInFlightJobs(excludeJobId = null) {
        while (true) {
            const pending = [];
            for (const [jobId, promise] of this._activePromises.entries()) {
                if (jobId !== excludeJobId) pending.push(promise);
            }
            if (pending.length === 0) break;
            await Promise.allSettled(pending);
        }
    }

    async _ensureOnnxAdapter(job, excludeJobId = null) {
        const validatedSpec = validateMdxSpec(job.spec);
        const preferredProvider = job.preferredProvider || job.executionProvider || 'dml';
        const intraOpNumThreads = Number.isInteger(job.intraOpNumThreads) ? job.intraOpNumThreads : 0;
        let modelSig = '';
        try {
            const st = fs.lstatSync(job.modelPath);
            modelSig = `${st.size}:${st.mtimeMs}`;
        } catch (_) {
            modelSig = '';
        }
        const key = JSON.stringify([
            job.modelPath,
            modelSig,
            preferredProvider,
            intraOpNumThreads,
            validatedSpec.inputName,
            validatedSpec.outputName,
            validatedSpec.nFft,
            validatedSpec.hopLength,
            validatedSpec.dimF,
            validatedSpec.dimT,
            validatedSpec.sampleRate,
            validatedSpec.primaryStem || 'vocals',
        ]);

        if (this._cachedAdapter && this._cachedAdapterKey === key) {
            return this._cachedAdapter;
        }
        await this.disposeSession(excludeJobId);
        if (this._shuttingDown) {
            throw createAbortError('JOB_CANCELLED');
        }

        const ort = this._loadOrt();
        const adapter = await createOnnxMdxInferFn({
            ort,
            modelPath: job.modelPath,
            spec: job.spec,
            preferredProvider,
            intraOpNumThreads,
            logger: this.logger,
        });
        this._cachedAdapter = adapter;
        this._cachedAdapterKey = key;
        return adapter;
    }

    async disposeSession(excludeJobId = null) {
        await this._waitForInFlightJobs(excludeJobId);
        const adapter = this._cachedAdapter;
        this._cachedAdapter = null;
        this._cachedAdapterKey = null;
        if (adapter && typeof adapter.dispose === 'function') {
            await adapter.dispose();
        }
    }

    cancel(jobId) {
        const controller = this.activeJobs.get(jobId);
        if (!controller) return false;
        controller.abort(createAbortError('JOB_CANCELLED'));
        return true;
    }

    cancelAll() {
        let count = 0;
        for (const controller of this.activeJobs.values()) {
            controller.abort(createAbortError('JOB_CANCELLED'));
            count += 1;
        }
        return count;
    }

    async shutdown() {
        this._shuttingDown = true;
        this.cancelAll();
        await this.disposeSession();
    }

    async runJob(job, emit = () => {}) {
        if (this._shuttingDown) {
            const err = new Error('Worker is shutting down');
            err.code = 'WORKER_SHUTTING_DOWN';
            throw err;
        }
        if (!job || typeof job.jobId !== 'string' || !job.jobId.length || typeof job.inputPath !== 'string' || !job.inputPath.length) {
            const err = new Error('Invalid worker job payload');
            err.code = 'INVALID_JOB_PAYLOAD';
            throw err;
        }
        if (this.activeJobs.has(job.jobId)) {
            const err = new Error(`Job ${job.jobId} is already active`);
            err.code = 'DUPLICATE_JOB_ID';
            throw err;
        }

        const startedAt = Date.now();
        const controller = new AbortController();
        this.activeJobs.set(job.jobId, controller);

        const modelArtifactId = job.modelArtifactId || job.modelId;
        const separationConfigVersion = job.separationConfigVersion || SEPARATION_CONFIG_VERSION;
        const emitStage = (stage) => {
            emit({ type: 'stage', jobId: job.jobId, trackId: job.trackId, stage });
        };

        const taskPromise = (async () => {
            try {
                emitStage('initializing');
                emit({
                    type: 'progress',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    state: 'processing',
                    progress: 0,
                    stage: 'initializing',
                    completedChunks: 0,
                    totalChunks: 0,
                });

                if (controller.signal.aborted) {
                    throw createAbortError('JOB_CANCELLED');
                }

                if (!fs.existsSync(job.inputPath)) {
                    const err = new Error('Input WAV file does not exist');
                    err.code = 'INPUT_NOT_FOUND';
                    throw err;
                }
                const inputStat = fs.lstatSync(job.inputPath);
                if (inputStat.isSymbolicLink() || !inputStat.isFile()) {
                    const err = new Error('Input WAV path must be a regular non-symlink file');
                    err.code = 'INVALID_INPUT_FILE';
                    throw err;
                }

                if (typeof job.inputSha256 === 'string' && job.inputSha256.length > 0) {
                    const { sha256 } = await computeFileSha256Stream(job.inputPath);
                    if (sha256.toLowerCase() !== job.inputSha256.toLowerCase()) {
                        const err = new Error('Input WAV SHA-256 verification failed');
                        err.code = 'INPUT_HASH_MISMATCH';
                        throw err;
                    }
                    if (controller.signal.aborted) {
                        throw createAbortError('JOB_CANCELLED');
                    }
                }

                const expectedCacheKey = computeCompositeCacheKey({
                    canonicalTrackId: job.trackId,
                    sourceFingerprint: job.sourceFingerprint,
                    modelArtifactId,
                    modelVersion: job.modelVersion,
                    separationConfigVersion,
                });
                if (job.cacheKey !== undefined && job.cacheKey !== null && job.cacheKey !== '') {
                    if (!isValidCacheKey(job.cacheKey) || job.cacheKey !== expectedCacheKey) {
                        const err = new Error('job.cacheKey does not match composite key derived from identity fields');
                        err.code = 'CACHE_KEY_MISMATCH';
                        throw err;
                    }
                }
                const cacheKey = expectedCacheKey;

                let result;
                let activeProvider = job.preferredProvider || job.executionProvider || 'cpu';
                let fallbackReason = null;

                if (this.inferFn) {
                    result = await this.inferFn(job, controller.signal, (progress, stage, etaSec, completedChunks, totalChunks) => {
                        emit({
                            type: 'progress',
                            jobId: job.jobId,
                            trackId: job.trackId,
                            state: 'processing',
                            progress,
                            stage,
                            etaSec,
                            completedChunks,
                            totalChunks,
                        });
                    });
                    if (result && result.activeProvider) activeProvider = result.activeProvider;
                    if (result && result.fallbackReason != null) fallbackReason = result.fallbackReason;
                } else {
                    if (!job.modelPath || !job.spec) {
                        const err = new Error('ONNX inference backend not configured (missing modelPath or spec)');
                        err.code = 'BACKEND_NOT_CONFIGURED';
                        throw err;
                    }
                    emitStage('loading_model');
                    const adapter = await this._ensureOnnxAdapter(job, job.jobId);
                    if (controller.signal.aborted) {
                        throw createAbortError('JOB_CANCELLED');
                    }
                    activeProvider = adapter.activeProvider;
                    fallbackReason = adapter.fallbackReason;

                    result = await adapter.inferFn({
                        inputPath: job.inputPath,
                        inputSha256: undefined, // already verified above when supplied
                        spec: job.spec,
                        signal: controller.signal,
                        onStage: emitStage,
                        onProgress: ({ stage, completedChunks, totalChunks, progress }) => {
                            emit({
                                type: 'progress',
                                jobId: job.jobId,
                                trackId: job.trackId,
                                state: 'processing',
                                stage,
                                progress,
                                completedChunks,
                                totalChunks,
                            });
                        },
                    });
                }

                if (controller.signal.aborted) {
                    throw createAbortError('JOB_CANCELLED');
                }

                emitStage('committing');
                const manifest = this.cacheManager.commitStems({
                    cacheKey,
                    canonicalTrackId: job.trackId,
                    sourceFingerprint: job.sourceFingerprint,
                    modelArtifactId,
                    modelVersion: job.modelVersion,
                    separationConfigVersion,
                    executionProvider: activeProvider,
                    format: 'wav',
                    sampleRate: result.sampleRate || 44100,
                    channels: result.channels || 2,
                    durationSec: result.durationSec || 0,
                    vocalsBuffer: result.vocalsBuffer,
                    instrumentalBuffer: result.instrumentalBuffer,
                    updateIndex: !this.skipIndexUpdate,
                });
                const entrySizeBytes = manifest && manifest.sizeBytes && Number.isInteger(manifest.sizeBytes.total)
                    ? manifest.sizeBytes.total
                    : 0;

                const durationMs = Date.now() - startedAt;
                emit({
                    type: 'complete',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    cacheKey,
                    manifest,
                    entrySizeBytes,
                    activeProvider,
                    fallbackReason,
                    durationMs,
                });
                return manifest;
            } finally {
                this.activeJobs.delete(job.jobId);
                this._activePromises.delete(job.jobId);
            }
        })();

        this._activePromises.set(job.jobId, taskPromise);
        return taskPromise;
    }
}

function checkDirectMlDllPresent(arch = process.arch) {
    if (arch !== 'x64' && arch !== 'arm64') return false;
    try {
        const entryPath = require.resolve('onnxruntime-node');
        const pkgRoot = path.resolve(path.dirname(entryPath), '..');
        const relDll = path.join('bin', 'napi-v6', 'win32', arch, 'DirectML.dll');
        const primary = path.join(pkgRoot, relDll);
        if (fs.existsSync(primary)) return true;
        if (pkgRoot.includes(`${path.sep}app.asar${path.sep}`)) {
            const unpacked = path.join(
                pkgRoot.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`),
                relDll
            );
            if (fs.existsSync(unpacked)) return true;
        }
        return false;
    } catch (_) {
        return false;
    }
}

function probeWorkerRuntime(ortLoader) {
    if (process.platform === 'win32' && process.arch === 'ia32') {
        return { runtimeAvailable: false, executionProviders: [], activeError: UNSUPPORTED_PLATFORM_REASON };
    }
    if (process.platform === 'darwin' && process.arch === 'x64') {
        return { runtimeAvailable: false, executionProviders: [], activeError: UNSUPPORTED_PLATFORM_REASON };
    }
    try {
        const ort = typeof ortLoader === 'function' ? ortLoader() : require('onnxruntime-node');
        if (!ort || typeof ort.InferenceSession?.create !== 'function' || typeof ort.Tensor !== 'function') {
            return {
                runtimeAvailable: false,
                executionProviders: [],
                activeError: 'onnxruntime-node missing InferenceSession/Tensor exports',
            };
        }
        const isDmlArch = process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64');
        const hasDml = isDmlArch && (typeof ortLoader === 'function' ? true : checkDirectMlDllPresent(process.arch));
        const executionProviders = hasDml ? ['dml', 'cpu'] : ['cpu'];
        return { runtimeAvailable: true, executionProviders, activeError: null };
    } catch (err) {
        return {
            runtimeAvailable: false,
            executionProviders: [],
            activeError: err && err.message ? err.message : String(err),
        };
    }
}

/**
 * Attach the stem worker message protocol to an Electron `utilityProcess` `parentPort`
 * or compatible `{ on('message'), postMessage(msg) }` transport.
 */
function attachWorkerPort(port, { inferFn = null, ortLoader = null, logger = console, onShutdown = null } = {}) {
    if (!port || typeof port.on !== 'function' || typeof port.postMessage !== 'function') {
        throw new TypeError('Invalid worker port transport');
    }

    let runner = null;
    let shuttingDown = false;
    let defaultPreferredProvider = 'dml';
    const send = (payload) => {
        try {
            port.postMessage(payload);
        } catch (err) {
            if (logger && typeof logger.error === 'function') {
                logger.error('[stem-worker] postMessage failed:', err);
            }
        }
    };

    const handleMessage = async (event) => {
        const msg = event && event.data ? event.data : event;
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'init') {
            try {
                const cacheRoot = msg.cacheDir || msg.cacheRoot;
                if (!cacheRoot || typeof cacheRoot !== 'string') {
                    throw new Error('init requires cacheDir');
                }
                const resolvedMaxBytes = msg.maxCacheBytes === undefined || msg.maxCacheBytes === null
                    ? DEFAULT_MAX_CACHE_BYTES
                    : msg.maxCacheBytes;
                const skipIndexUpdate = Boolean(msg.skipIndexUpdate);
                const cacheManager = new StemCacheManager({
                    cacheRoot,
                    maxCacheBytes: resolvedMaxBytes,
                });
                cacheManager.initialize();
                defaultPreferredProvider = msg.preferredProvider || 'dml';
                runner = new StemWorkerRunner({
                    cacheManager,
                    inferFn,
                    ortLoader,
                    logger,
                    skipIndexUpdate,
                });
                const runtime = probeWorkerRuntime(ortLoader);
                send({
                    type: 'ready',
                    runtimeAvailable: runtime.runtimeAvailable,
                    executionProviders: runtime.executionProviders,
                    activeError: runtime.activeError,
                });
            } catch (err) {
                send({
                    type: 'ready',
                    runtimeAvailable: false,
                    executionProviders: [],
                    activeError: err && err.message ? err.message : String(err),
                });
            }
            return;
        }

        if (msg.type === 'start') {
            const rawJob = msg.job && typeof msg.job === 'object' ? msg.job : msg;
            const job = {
                ...rawJob,
                preferredProvider: rawJob.preferredProvider || defaultPreferredProvider,
            };
            if (!runner) {
                send({
                    type: 'error',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    code: 'WORKER_NOT_INITIALIZED',
                    message: 'Worker received start before init',
                    recoverable: true,
                });
                return;
            }
            if (shuttingDown) {
                send({
                    type: 'error',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    code: 'WORKER_SHUTTING_DOWN',
                    message: 'Worker is shutting down',
                    recoverable: true,
                });
                return;
            }
            if (runner.activeJobs.has(job.jobId)) {
                send({
                    type: 'error',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    code: 'DUPLICATE_JOB_ID',
                    message: `Job ${job.jobId} is already active`,
                    recoverable: true,
                });
                return;
            }
            if (runner.activeJobs.size > 0) {
                send({
                    type: 'error',
                    jobId: job.jobId,
                    trackId: job.trackId,
                    code: 'WORKER_BUSY',
                    message: 'Worker is already processing another job',
                    recoverable: true,
                });
                return;
            }
            try {
                await runner.runJob(job, send);
            } catch (err) {
                if (isAbortError(err)) {
                    send({
                        type: 'cancelled',
                        jobId: job.jobId,
                        trackId: job.trackId,
                    });
                } else {
                    const code = String((err && err.code) || 'WORKER_ERROR');
                    send({
                        type: 'error',
                        jobId: job.jobId,
                        trackId: job.trackId,
                        code,
                        message: err && err.message ? err.message : String(err),
                        recoverable: code !== 'BACKEND_NOT_CONFIGURED' && code !== 'INVALID_JOB_PAYLOAD',
                    });
                }
            }
            return;
        }

        if (msg.type === 'cancel') {
            if (runner && typeof msg.jobId === 'string') {
                runner.cancel(msg.jobId);
            }
            return;
        }

        if (msg.type === 'shutdown') {
            shuttingDown = true;
            if (runner) {
                await runner.shutdown();
            }
            if (typeof onShutdown === 'function') {
                onShutdown();
            }
        }
    };

    port.on('message', handleMessage);
    return {
        getRunner: () => runner,
        detach: () => {
            if (typeof port.off === 'function') port.off('message', handleMessage);
            else if (typeof port.removeListener === 'function') port.removeListener('message', handleMessage);
        },
    };
}

// Entrypoint when executed directly as Electron utilityProcess, Node worker_thread, or forked child_process
if (require.main === module) {
    if (process.parentPort) {
        attachWorkerPort(process.parentPort, {
            onShutdown: () => setImmediate(() => process.exit(0)),
        });
    } else if (typeof process.send === 'function') {
        const childPort = {
            on: (ev, fn) => process.on(ev, fn),
            off: (ev, fn) => process.off(ev, fn),
            postMessage: (data) => {
                if (process.connected) process.send(data);
            },
        };
        attachWorkerPort(childPort, {
            onShutdown: () => setImmediate(() => process.exit(0)),
        });
    } else {
        try {
            const { parentPort, isMainThread } = require('worker_threads');
            if (!isMainThread && parentPort) {
                attachWorkerPort(parentPort);
            }
        } catch (_) { /* not running inside worker_threads */ }
    }
}

module.exports = {
    DEFAULT_MAX_CACHE_BYTES,
    SEPARATION_CONFIG_VERSION,
    CACHE_KEY_SCHEMA_VERSION,
    computeCompositeCacheKey,
    atomicWriteFileSync,
    purgeIncompletePartFiles,
    StemCacheManager,
    StemWorkerRunner,
    createOnnxMdxInferFn,
    attachWorkerPort,
    parseWav,
    validateWavBuffer,
};
