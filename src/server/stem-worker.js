// src/server/stem-worker.js
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
const SEPARATION_CONFIG_VERSION = '1.0.0';

/**
 * Compute composite cache key:
 * SHA256(canonicalTrackId + sourceFingerprint + modelArtifactId + modelVersion + separationConfigVersion)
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
    return crypto.createHash('sha256').update(parts.join('')).digest('hex');
}

function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Atomically write a file via a `.part` staging file and rename.
 * @param {string} targetPath
 * @param {Buffer|string} data
 */
function atomicWriteFileSync(targetPath, data) {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const partPath = `${targetPath}.part`;
    fs.writeFileSync(partPath, data);
    fs.renameSync(partPath, targetPath);
}

/**
 * Purge incomplete `.part` files and directories in stem-cache on startup.
 * @param {string} cacheRoot
 * @returns {number} count of removed `.part` entries
 */
function purgeIncompletePartFiles(cacheRoot) {
    if (!fs.existsSync(cacheRoot)) return 0;
    let removed = 0;
    const entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(cacheRoot, entry.name);
        if (entry.name.endsWith('.part')) {
            fs.rmSync(fullPath, { recursive: true, force: true });
            removed += 1;
        } else if (entry.isDirectory()) {
            const subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
            for (const sub of subEntries) {
                if (sub.name.endsWith('.part')) {
                    fs.rmSync(path.join(fullPath, sub.name), { recursive: true, force: true });
                    removed += 1;
                }
            }
        }
    }
    return removed;
}

class StemCacheManager {
    /**
     * @param {{ cacheRoot: string, maxCacheBytes?: number }} options
     */
    constructor({ cacheRoot, maxCacheBytes = DEFAULT_MAX_CACHE_BYTES }) {
        if (!cacheRoot) throw new Error('cacheRoot is required');
        this.cacheRoot = cacheRoot;
        this.maxCacheBytes = maxCacheBytes;
        this.indexPath = path.join(cacheRoot, 'index.json');
        this.activeCacheKeys = new Set();
        fs.mkdirSync(this.cacheRoot, { recursive: true });
    }

    setActiveCacheKeys(keys) {
        this.activeCacheKeys = new Set(Array.isArray(keys) ? keys : []);
    }

    markActive(cacheKey) {
        if (cacheKey) this.activeCacheKeys.add(cacheKey);
    }

    unmarkActive(cacheKey) {
        this.activeCacheKeys.delete(cacheKey);
    }

    readIndex() {
        if (!fs.existsSync(this.indexPath)) return {};
        try {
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
        const index = this.readIndex();
        if (index[cacheKey]) {
            index[cacheKey].lastAccessedAt = Date.now();
            this.writeIndex(index);
        }
    }

    /**
     * Atomically commit separated stem buffers and manifest into `<cacheRoot>/<cacheKey>/`.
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
        durationSec = 0,
        vocalsBuffer,
        instrumentalBuffer,
    }) {
        if (!/^[a-f0-9]{64}$/.test(cacheKey)) {
            throw new Error('Invalid cacheKey');
        }
        const entryDir = path.join(this.cacheRoot, cacheKey);
        fs.mkdirSync(entryDir, { recursive: true });

        const vocalsName = `vocals.${format}`;
        const instrumentalName = `instrumental.${format}`;

        atomicWriteFileSync(path.join(entryDir, vocalsName), vocalsBuffer);
        atomicWriteFileSync(path.join(entryDir, instrumentalName), instrumentalBuffer);

        const manifest = {
            cacheKey,
            canonicalTrackId,
            sourceFingerprint,
            modelArtifactId,
            modelVersion,
            separationConfigVersion,
            executionProvider,
            format,
            sampleRate,
            durationSec,
            createdAt: new Date().toISOString(),
            sha256: {
                vocals: sha256Buffer(vocalsBuffer),
                instrumental: sha256Buffer(instrumentalBuffer),
            },
        };
        atomicWriteFileSync(path.join(entryDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

        const sizeBytes = vocalsBuffer.length + instrumentalBuffer.length;
        const index = this.readIndex();
        index[cacheKey] = {
            canonicalTrackId,
            sizeBytes,
            lastAccessedAt: Date.now(),
            modelArtifactId,
            format,
            durationSec,
        };
        this.writeIndex(index);
        this.evictIfNeeded();

        return manifest;
    }

    /**
     * Evict least-recently-used entries when total size exceeds maxCacheBytes,
     * explicitly protecting any cacheKey in `this.activeCacheKeys`.
     * @returns {{ evictedKeys: string[], freedBytes: number }}
     */
    evictIfNeeded() {
        const index = this.readIndex();
        const entries = Object.entries(index);
        let totalBytes = entries.reduce((sum, [, meta]) => sum + (meta.sizeBytes || 0), 0);
        if (totalBytes <= this.maxCacheBytes) {
            return { evictedKeys: [], freedBytes: 0 };
        }

        // Sort oldest lastAccessedAt first
        entries.sort((a, b) => (a[1].lastAccessedAt || 0) - (b[1].lastAccessedAt || 0));

        const evictedKeys = [];
        let freedBytes = 0;

        for (const [key, meta] of entries) {
            if (totalBytes <= this.maxCacheBytes) break;
            if (this.activeCacheKeys.has(key)) continue;

            const entryDir = path.join(this.cacheRoot, key);
            fs.rmSync(entryDir, { recursive: true, force: true });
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
        const index = this.readIndex();
        let deletedCount = 0;
        let freedBytes = 0;
        for (const [key, meta] of Object.entries(index)) {
            if (meta.canonicalTrackId === canonicalTrackId) {
                fs.rmSync(path.join(this.cacheRoot, key), { recursive: true, force: true });
                freedBytes += meta.sizeBytes || 0;
                deletedCount += 1;
                delete index[key];
            }
        }
        if (deletedCount > 0) this.writeIndex(index);
        return { deletedCount, freedBytes };
    }

    deleteAll() {
        const index = this.readIndex();
        let deletedCount = 0;
        let freedBytes = 0;
        for (const [key, meta] of Object.entries(index)) {
            fs.rmSync(path.join(this.cacheRoot, key), { recursive: true, force: true });
            freedBytes += meta.sizeBytes || 0;
            deletedCount += 1;
            delete index[key];
        }
        this.writeIndex({});
        return { deletedCount, freedBytes };
    }
}

/**
 * Isolated worker job runner with AbortSignal cancellation.
 */
class StemWorkerRunner {
    constructor({ cacheManager, inferFn } = {}) {
        this.cacheManager = cacheManager;
        this.inferFn = inferFn || null;
        this.activeJobs = new Map(); // jobId -> AbortController
    }

    cancel(jobId) {
        const controller = this.activeJobs.get(jobId);
        if (!controller) return false;
        controller.abort();
        return true;
    }

    async runJob(job, emit = () => {}) {
        if (!job || typeof job.jobId !== 'string' || typeof job.inputPath !== 'string') {
            throw new Error('Invalid worker job payload');
        }
        const controller = new AbortController();
        this.activeJobs.set(job.jobId, controller);

        try {
            emit({ type: 'progress', jobId: job.jobId, trackId: job.trackId, state: 'processing', progress: 0, stage: 'initializing' });

            if (controller.signal.aborted) {
                throw new Error('JOB_CANCELLED');
            }
            if (!this.inferFn) {
                throw new Error('ONNX inference backend not configured');
            }

            const result = await this.inferFn(job, controller.signal, (progress, stage, etaSec) => {
                emit({ type: 'progress', jobId: job.jobId, trackId: job.trackId, state: 'processing', progress, stage, etaSec });
            });

            if (controller.signal.aborted) {
                throw new Error('JOB_CANCELLED');
            }

            const manifest = this.cacheManager.commitStems({
                cacheKey: job.cacheKey,
                canonicalTrackId: job.trackId,
                sourceFingerprint: job.sourceFingerprint,
                modelArtifactId: job.modelArtifactId,
                modelVersion: job.modelVersion,
                executionProvider: job.executionProvider || 'cpu',
                format: 'wav',
                sampleRate: result.sampleRate || 44100,
                durationSec: result.durationSec || 0,
                vocalsBuffer: result.vocalsBuffer,
                instrumentalBuffer: result.instrumentalBuffer,
            });

            emit({ type: 'complete', jobId: job.jobId, trackId: job.trackId, manifest });
            return manifest;
        } finally {
            this.activeJobs.delete(job.jobId);
        }
    }
}

// Entrypoint when forked as Electron utilityProcess
if (process.parentPort) {
    let runner = null;
    process.parentPort.on('message', async (event) => {
        const msg = event && event.data ? event.data : event;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'init') {
            const cacheManager = new StemCacheManager({
                cacheRoot: msg.cacheRoot,
                maxCacheBytes: msg.maxCacheBytes || DEFAULT_MAX_CACHE_BYTES,
            });
            runner = new StemWorkerRunner({ cacheManager });
            process.parentPort.postMessage({ type: 'ready' });
        } else if (msg.type === 'start' && runner) {
            try {
                await runner.runJob(msg.job, (ev) => process.parentPort.postMessage(ev));
            } catch (err) {
                process.parentPort.postMessage({
                    type: 'error',
                    jobId: msg.job && msg.job.jobId,
                    trackId: msg.job && msg.job.trackId,
                    code: err.message === 'JOB_CANCELLED' ? 'CANCELLED' : 'WORKER_ERROR',
                    message: err.message,
                });
            }
        } else if (msg.type === 'cancel' && runner) {
            runner.cancel(msg.jobId);
        }
    });
}

module.exports = {
    DEFAULT_MAX_CACHE_BYTES,
    SEPARATION_CONFIG_VERSION,
    computeCompositeCacheKey,
    atomicWriteFileSync,
    purgeIncompletePartFiles,
    StemCacheManager,
    StemWorkerRunner,
};
