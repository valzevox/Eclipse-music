// src/main/model-manager.js
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DEFAULT_MODEL_MANIFEST = Object.freeze({
    schemaVersion: 1,
    models: [
        {
            id: 'uvr-mdx-net-voc-ft',
            name: 'UVR-MDX-NET-Voc_FT',
            version: '1.0.0',
            status: 'BLOCKED',
            stems: ['vocals', 'instrumental'],
            license: 'NOT_VERIFIED',
            provenance: {
                upstreamRepo: 'NOT_VERIFIED',
                commitOrTag: 'NOT_VERIFIED',
                downloadUrl: 'NOT_VERIFIED',
            },
            artifact: {
                filename: 'UVR-MDX-NET-Voc_FT.onnx',
                sizeBytes: 0,
                sha256: 'NOT_VERIFIED',
            },
            preprocessing: {
                sampleRate: 44100,
                channels: 2,
                nFft: 0,
                hopLength: 0,
                dimF: 0,
                dimT: 0,
                window: 'hann',
                inputTensorName: 'NOT_VERIFIED',
                outputTensorName: 'NOT_VERIFIED',
            },
        },
    ],
});

const VALID_MODEL_STATUSES = new Set(['BLOCKED', 'VERIFIED', 'READY']);

/**
 * Validate a model manifest object against schemaVersion 1.
 * @param {object} manifest
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateManifest(manifest) {
    const errors = [];
    if (!manifest || typeof manifest !== 'object') {
        return { valid: false, errors: ['Manifest must be an object'] };
    }
    if (manifest.schemaVersion !== 1) {
        errors.push('Unsupported schemaVersion; expected 1');
    }
    if (!Array.isArray(manifest.models)) {
        errors.push('Manifest models must be an array');
        return { valid: false, errors };
    }
    for (let i = 0; i < manifest.models.length; i += 1) {
        const m = manifest.models[i];
        const prefix = `models[${i}]`;
        if (!m || typeof m !== 'object') {
            errors.push(`${prefix}: must be an object`);
            continue;
        }
        if (typeof m.id !== 'string' || !/^[a-z0-9-]+$/.test(m.id)) {
            errors.push(`${prefix}.id: invalid model id`);
        }
        if (typeof m.name !== 'string' || !m.name.trim()) {
            errors.push(`${prefix}.name: required`);
        }
        if (!VALID_MODEL_STATUSES.has(m.status)) {
            errors.push(`${prefix}.status: must be BLOCKED, VERIFIED, or READY`);
        }
        if (!Array.isArray(m.stems) || m.stems.length === 0) {
            errors.push(`${prefix}.stems: must be a non-empty array`);
        }
        if (!m.artifact || typeof m.artifact !== 'object' || typeof m.artifact.filename !== 'string') {
            errors.push(`${prefix}.artifact: missing filename`);
        }
        if (!m.preprocessing || typeof m.preprocessing !== 'object') {
            errors.push(`${prefix}.preprocessing: missing preprocessing config`);
        }
    }
    return { valid: errors.length === 0, errors };
}

/**
 * Check whether a model entry is permitted to download.
 * UVR-MDX-NET-Voc_FT remains BLOCKED until provenance, license, SHA-256, and ONNX shapes are verified.
 * @param {object} model
 * @returns {{ allowed: boolean, reason?: string }}
 */
function isDownloadAllowed(model) {
    if (!model || typeof model !== 'object') {
        return { allowed: false, reason: 'Model entry missing' };
    }
    if (model.status === 'BLOCKED') {
        return { allowed: false, reason: `Model ${model.id} download is BLOCKED pending verification` };
    }
    if (!model.license || model.license === 'NOT_VERIFIED' || model.license === 'NOT VERIFIED') {
        return { allowed: false, reason: `Model ${model.id} license is not verified` };
    }
    const sha = model.artifact && model.artifact.sha256;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha)) {
        return { allowed: false, reason: `Model ${model.id} SHA-256 is not pinned` };
    }
    const url = model.provenance && model.provenance.downloadUrl;
    if (typeof url !== 'string' || !url.startsWith('https://')) {
        return { allowed: false, reason: `Model ${model.id} downloadUrl must be a verified HTTPS URL` };
    }
    return { allowed: true };
}

/**
 * Check whether a model's metadata, license, and SHA-256 are verified.
 * Fail-closed: BLOCKED models are never verified.
 * @param {object} model
 * @returns {boolean}
 */
function isModelVerified(model) {
    if (!model || typeof model !== 'object') return false;
    if (model.status === 'BLOCKED') return false;
    if (model.status !== 'VERIFIED' && model.status !== 'READY') return false;
    if (!model.license || model.license === 'NOT_VERIFIED' || model.license === 'NOT VERIFIED') return false;
    const sha = model.artifact && model.artifact.sha256;
    if (typeof sha !== 'string' || !/^[a-f0-9]{64}$/i.test(sha)) return false;
    return true;
}

/**
 * Check whether a model is permitted to run inference.
 * Fail-closed: BLOCKED models NEVER allow inference even if a file exists on disk.
 * @param {object} model
 * @param {{ installed?: boolean }} [options]
 * @returns {{ allowed: boolean, reason?: string }}
 */
function isInferenceAllowed(model, { installed = false } = {}) {
    if (!model || typeof model !== 'object') {
        return { allowed: false, reason: 'Model entry missing' };
    }
    if (model.status === 'BLOCKED') {
        return { allowed: false, reason: `Model ${model.id} inference is BLOCKED pending verification` };
    }
    if (!isModelVerified(model)) {
        return { allowed: false, reason: `Model ${model.id} is not verified` };
    }
    if (model.status !== 'READY') {
        return { allowed: false, reason: `Model ${model.id} status is ${model.status}; READY required` };
    }
    if (!installed) {
        return { allowed: false, reason: `Model ${model.id} artifact is not installed on disk` };
    }
    return { allowed: true };
}

/**
 * Compute SHA-256 hex digest of a file on disk and compare against expected hash.
 * @param {string} filePath
 * @param {string} expectedSha256
 * @returns {Promise<{ ok: boolean, actualSha256: string }>}
 */
function verifyModelArtifact(filePath, expectedSha256) {
    return new Promise((resolve, reject) => {
        if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedSha256)) {
            return resolve({ ok: false, actualSha256: '' });
        }
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('error', (err) => reject(err));
        stream.on('end', () => {
            const actualSha256 = hash.digest('hex');
            resolve({
                ok: actualSha256.toLowerCase() === expectedSha256.toLowerCase(),
                actualSha256,
            });
        });
    });
}

class ModelManager {
    /**
     * @param {{ modelsDir: string, manifest?: object, platform?: string, arch?: string, cpuCount?: number }} options
     */
    constructor(options = {}) {
        this.modelsDir = options.modelsDir || path.join(os.tmpdir(), 'eclipse-models');
        this.platform = options.platform || process.platform;
        this.arch = options.arch || process.arch;
        this.cpuCount = typeof options.cpuCount === 'number' ? options.cpuCount : os.cpus().length;
        this.manifest = options.manifest || DEFAULT_MODEL_MANIFEST;
        const validation = validateManifest(this.manifest);
        if (!validation.valid) {
            throw new Error(`Invalid model manifest: ${validation.errors.join('; ')}`);
        }
    }

    getIntraOpNumThreads() {
        return Math.max(1, Math.floor(this.cpuCount / 2));
    }

    isModelInstalled(model) {
        if (!model || !model.artifact || !model.artifact.filename) return false;
        const target = path.join(this.modelsDir, model.artifact.filename);
        return fs.existsSync(target);
    }

    getModel(modelId = 'uvr-mdx-net-voc-ft') {
        return this.manifest.models.find((m) => m.id === modelId) || null;
    }

    getCapabilities({ preferCpu = false } = {}) {
        const models = this.manifest.models.map((m) => {
            const installed = this.isModelInstalled(m);
            const verified = isModelVerified(m);
            const ready = isInferenceAllowed(m, { installed }).allowed;
            return {
                id: m.id,
                name: m.name,
                stems: [...m.stems],
                sizeBytes: m.artifact ? m.artifact.sizeBytes : 0,
                installed,
                verified,
                ready,
                license: m.license,
                status: m.status,
            };
        });

        if (this.platform === 'win32' && this.arch === 'ia32') {
            return {
                supported: false,
                arch: this.arch,
                providers: [],
                activeProvider: 'none',
                intraOpNumThreads: 1,
                models,
                reason: '64-bit OS required',
            };
        }

        const providers = this.platform === 'win32' && this.arch === 'x64'
            ? ['dml', 'cpu']
            : ['cpu'];
        const activeProvider = preferCpu || !providers.includes('dml') ? 'cpu' : 'dml';

        return {
            supported: true,
            arch: this.arch,
            providers,
            activeProvider,
            intraOpNumThreads: this.getIntraOpNumThreads(),
            models,
        };
    }

    checkDownloadGate(modelId = 'uvr-mdx-net-voc-ft') {
        const model = this.getModel(modelId);
        return isDownloadAllowed(model);
    }

    checkInferenceGate(modelId = 'uvr-mdx-net-voc-ft') {
        const model = this.getModel(modelId);
        const installed = this.isModelInstalled(model);
        return isInferenceAllowed(model, { installed });
    }

    async verifyAndCheckInference(modelId = 'uvr-mdx-net-voc-ft') {
        const model = this.getModel(modelId);
        const installed = this.isModelInstalled(model);
        const gate = isInferenceAllowed(model, { installed });
        if (!gate.allowed) return gate;
        const target = path.join(this.modelsDir, model.artifact.filename);
        const verified = await verifyModelArtifact(target, model.artifact.sha256);
        if (!verified.ok) {
            return { allowed: false, reason: `Model ${model.id} SHA-256 verification failed` };
        }
        return { allowed: true };
    }
}

module.exports = {
    DEFAULT_MODEL_MANIFEST,
    ModelManager,
    validateManifest,
    isDownloadAllowed,
    isModelVerified,
    isInferenceAllowed,
    verifyModelArtifact,
};
