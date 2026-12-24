// src/main/model-manager.js
// Language: JavaScript (CommonJS) | Runtime: Node.js / Electron Main | Target: Fail-closed ONNX model manifest, runtime capability probe, and opt-in BYOM verifier
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { validateMdxSpec } = require('../server/mdx-stft');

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

const VALID_MODEL_STATUSES = new Set(['BLOCKED', 'VERIFIED', 'READY', 'USER_VERIFIED']);
const USER_MODELS_FILENAME = 'user-models.json';
const MAX_USER_MODEL_BYTES = 1024 * 1024 * 1024; // 1 GiB
const MAX_MODEL_ID_LEN = 80;
const MAX_ONNX_FILENAME_LEN = 128;
const MODEL_ID_RE = /^[a-z0-9-]+$/;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const SAFE_ONNX_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.onnx$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const UNSUPPORTED_PLATFORM_REASON = 'Requires 64-bit Windows (x64/ARM64), Apple Silicon, or Linux x64';

let cachedDefaultOrtProbe = null;

function isSafeOnnxFilename(filename) {
    if (typeof filename !== 'string' || !filename.length || filename.length > MAX_ONNX_FILENAME_LEN) return false;
    if (filename.includes('\0') || filename.includes('/') || filename.includes('\\')) return false;
    if (filename.includes('..')) return false;
    if (path.basename(filename) !== filename) return false;
    if (WINDOWS_RESERVED_NAME_RE.test(filename)) return false;
    return SAFE_ONNX_FILENAME_RE.test(filename);
}

function isPathContained(rootReal, candidateReal) {
    const rel = path.relative(rootReal, candidateReal);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveContainedRegularFile(modelsDir, filename) {
    if (!modelsDir || !isSafeOnnxFilename(filename)) return null;
    try {
        if (!fs.existsSync(modelsDir)) return null;
        const rootReal = fs.realpathSync(modelsDir);
        const candidate = path.join(modelsDir, filename);
        const stat = fs.lstatSync(candidate);
        if (stat.isSymbolicLink() || !stat.isFile()) return null;
        const candidateReal = fs.realpathSync(candidate);
        if (!isPathContained(rootReal, candidateReal)) return null;
        return { path: candidateReal, size: stat.size };
    } catch (_) {
        return null;
    }
}

function atomicWriteJsonSync(targetPath, payload) {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const partPath = `${targetPath}.${crypto.randomBytes(6).toString('hex')}.part`;
    try {
        fs.writeFileSync(partPath, JSON.stringify(payload, null, 2), 'utf8');
        fs.renameSync(partPath, targetPath);
    } catch (err) {
        try {
            if (fs.existsSync(partPath)) fs.rmSync(partPath, { force: true });
        } catch (_) { /* ignore cleanup failure */ }
        throw err;
    }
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
        stream.on('end', () => {
            resolve({ sha256: hash.digest('hex'), sizeBytes });
        });
    });
}

function copyFileAndHashStream(srcPath, dstPartPath, maxBytes) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        let sizeBytes = 0;
        let settled = false;
        const readStream = fs.createReadStream(srcPath);
        const writeStream = fs.createWriteStream(dstPartPath, { flags: 'wx' });

        const fail = (err) => {
            if (settled) return;
            settled = true;
            const cleanup = () => {
                try {
                    if (fs.existsSync(dstPartPath)) fs.rmSync(dstPartPath, { force: true });
                } catch (_) { /* ignore cleanup failure */ }
                reject(err);
            };
            readStream.destroy();
            if (writeStream.closed || writeStream.destroyed) {
                cleanup();
            } else {
                writeStream.once('close', cleanup);
                writeStream.destroy();
            }
        };

        readStream.on('data', (chunk) => {
            sizeBytes += chunk.length;
            if (maxBytes > 0 && sizeBytes > maxBytes) {
                const err = new Error(`Model exceeds maximum allowed size of ${maxBytes} bytes`);
                err.code = 'MODEL_TOO_LARGE';
                fail(err);
                return;
            }
            hash.update(chunk);
        });
        readStream.on('error', fail);
        writeStream.on('error', fail);
        writeStream.on('finish', () => {
            if (settled) return;
            settled = true;
            resolve({ sha256: hash.digest('hex'), sizeBytes });
        });

        readStream.pipe(writeStream);
    });
}

function clonePlainMetadata(meta) {
    if (!meta || typeof meta !== 'object') return null;
    try {
        return JSON.parse(JSON.stringify(meta));
    } catch (_) {
        return null;
    }
}

function extractSessionMetadata(session) {
    const inputNames = Array.isArray(session.inputNames) ? [...session.inputNames] : [];
    const outputNames = Array.isArray(session.outputNames) ? [...session.outputNames] : [];
    const inputMetadata = clonePlainMetadata(session.inputMetadata);
    const outputMetadata = clonePlainMetadata(session.outputMetadata);
    return { inputNames, outputNames, inputMetadata, outputMetadata };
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

function validateMdxPreprocessing(preprocessing) {
    if (!preprocessing || typeof preprocessing !== 'object' || Array.isArray(preprocessing)) {
        throw new Error('Missing preprocessing config');
    }
    return validateMdxSpec({
        nFft: preprocessing.nFft,
        hopLength: preprocessing.hopLength,
        dimF: preprocessing.dimF,
        dimT: preprocessing.dimT,
        compensate: preprocessing.compensate,
        overlap: preprocessing.overlap,
        inputName: preprocessing.inputTensorName,
        outputName: preprocessing.outputTensorName,
        sampleRate: preprocessing.sampleRate,
        ...(preprocessing.primaryStem !== undefined ? { primaryStem: preprocessing.primaryStem } : {}),
    });
}

function findTensorMetadataEntry(metaContainer, name) {
    if (!metaContainer || typeof metaContainer !== 'object') return { present: false, entry: null };
    if (Array.isArray(metaContainer)) {
        if (metaContainer.length === 0) return { present: false, entry: null };
        return { present: true, entry: metaContainer.find((m) => m && m.name === name) || null };
    }
    const keys = Object.keys(metaContainer);
    if (keys.length === 0) return { present: false, entry: null };
    return { present: true, entry: metaContainer[name] || null };
}

function validateOrtTensorMetadata(metaContainer, names, expectedName, expectedShape, role) {
    const label = role === 'input' ? 'input' : 'output';
    const upper = label.toUpperCase();
    if (!names.includes(expectedName)) {
        return {
            ok: false,
            code: `${upper}_NAME_MISMATCH`,
            error: `Model ${label}s [${names.join(', ')}] do not contain "${expectedName}"`,
        };
    }

    const { present, entry } = findTensorMetadataEntry(metaContainer, expectedName);
    if (!present) {
        return { ok: true };
    }
    if (!entry || typeof entry !== 'object') {
        return {
            ok: false,
            code: `${upper}_METADATA_MISSING`,
            error: `Model ${label} "${expectedName}" is missing tensor metadata`,
        };
    }
    if (entry.isTensor !== true) {
        return {
            ok: false,
            code: `${upper}_NOT_TENSOR`,
            error: `Model ${label} "${expectedName}" must be a tensor`,
        };
    }
    if (entry.type !== 'float32') {
        return {
            ok: false,
            code: `${upper}_DTYPE_MISMATCH`,
            error: `Model ${label} "${expectedName}" must have type "float32", got "${String(entry.type)}"`,
        };
    }
    if (!Array.isArray(entry.shape) || entry.shape.length !== 4) {
        return {
            ok: false,
            code: `${upper}_RANK_MISMATCH`,
            error: `Model ${label} "${expectedName}" must be rank-4 [batch, 4, ${expectedShape[2]}, ${expectedShape[3]}], got ${JSON.stringify(entry.shape)}`,
        };
    }
    const batchDim = entry.shape[0];
    const validBatch = batchDim === 1 || (typeof batchDim === 'string' && batchDim.trim().length > 0);
    if (!validBatch || entry.shape[1] !== 4 || entry.shape[2] !== expectedShape[2] || entry.shape[3] !== expectedShape[3]) {
        return {
            ok: false,
            code: `${upper}_SHAPE_MISMATCH`,
            error: `Model ${label} "${expectedName}" shape ${JSON.stringify(entry.shape)} does not match [1|symbolic, 4, ${expectedShape[2]}, ${expectedShape[3]}]`,
        };
    }
    return { ok: true };
}

function readOrtPackageVersion(ort) {
    if (ort && typeof ort.version === 'string' && ort.version.trim()) {
        return ort.version.trim();
    }
    try {
        const pkg = require('onnxruntime-node/package.json');
        return typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch (_) {
        return 'unknown';
    }
}

function probeRuntimeForPlatform({ platform, arch, ortLoader }) {
    const nodeAbi = (process.versions && process.versions.modules) || null;
    if (platform === 'win32' && arch === 'ia32') {
        return {
            supported: false,
            runtimeAvailable: false,
            runtimeVersion: null,
            runtimeError: UNSUPPORTED_PLATFORM_REASON,
            executionProviders: [],
            defaultProvider: 'none',
            dmlSupported: false,
            cpuSupported: false,
            nodeAbi,
            reason: UNSUPPORTED_PLATFORM_REASON,
        };
    }
    if (platform === 'darwin' && arch === 'x64') {
        return {
            supported: false,
            runtimeAvailable: false,
            runtimeVersion: null,
            runtimeError: UNSUPPORTED_PLATFORM_REASON,
            executionProviders: [],
            defaultProvider: 'none',
            dmlSupported: false,
            cpuSupported: false,
            nodeAbi,
            reason: UNSUPPORTED_PLATFORM_REASON,
        };
    }

    const useCache = !ortLoader && platform === process.platform && arch === process.arch;
    if (useCache && cachedDefaultOrtProbe) {
        return { ...cachedDefaultOrtProbe, executionProviders: [...cachedDefaultOrtProbe.executionProviders] };
    }

    let ort = null;
    let runtimeError = null;
    try {
        ort = typeof ortLoader === 'function' ? ortLoader() : require('onnxruntime-node');
        if (!ort || typeof ort.InferenceSession?.create !== 'function' || typeof ort.Tensor !== 'function') {
            runtimeError = 'onnxruntime-node loaded without InferenceSession/Tensor exports';
            ort = null;
        }
    } catch (err) {
        runtimeError = err && err.message ? err.message : String(err);
        ort = null;
    }

    if (!ort) {
        const result = {
            supported: false,
            runtimeAvailable: false,
            runtimeVersion: null,
            runtimeError,
            executionProviders: [],
            defaultProvider: 'none',
            dmlSupported: false,
            cpuSupported: false,
            nodeAbi,
            reason: runtimeError || 'ONNX runtime unavailable',
        };
        if (useCache) cachedDefaultOrtProbe = result;
        return result;
    }

    const runtimeVersion = readOrtPackageVersion(ort);
    const isDmlArch = platform === 'win32' && (arch === 'x64' || arch === 'arm64');
    const hasDmlBinary = ortLoader
        ? isDmlArch
        : isDmlArch && checkDirectMlDllPresent(arch);
    const dmlSupported = hasDmlBinary;
    const cpuSupported = true;
    const executionProviders = dmlSupported ? ['dml', 'cpu'] : ['cpu'];
    const defaultProvider = dmlSupported ? 'dml' : 'cpu';

    const result = {
        supported: true,
        runtimeAvailable: true,
        runtimeVersion,
        runtimeError: null,
        executionProviders,
        defaultProvider,
        dmlSupported,
        cpuSupported,
        nodeAbi,
    };
    if (useCache) cachedDefaultOrtProbe = result;
    return result;
}

/**
 * Validate a model manifest object against schemaVersion 1.
 * Enforces safe `.onnx` basenames with no path separators, traversal, or null bytes.
 * @param {object} manifest
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateManifest(manifest) {
    const errors = [];
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        return { valid: false, errors: ['Manifest must be an object'] };
    }
    if (manifest.schemaVersion !== 1) {
        errors.push('Unsupported schemaVersion; expected 1');
    }
    if (!Array.isArray(manifest.models)) {
        errors.push('Manifest models must be an array');
        return { valid: false, errors };
    }
    const seenIds = new Set();
    for (let i = 0; i < manifest.models.length; i += 1) {
        const m = manifest.models[i];
        const prefix = `models[${i}]`;
        if (!m || typeof m !== 'object' || Array.isArray(m)) {
            errors.push(`${prefix}: must be an object`);
            continue;
        }
        if (typeof m.id !== 'string' || !MODEL_ID_RE.test(m.id) || m.id.length > MAX_MODEL_ID_LEN) {
            errors.push(`${prefix}.id: invalid model id`);
        } else if (seenIds.has(m.id)) {
            errors.push(`${prefix}.id: duplicate model id "${m.id}"`);
        } else {
            seenIds.add(m.id);
        }
        if (typeof m.name !== 'string' || !m.name.trim()) {
            errors.push(`${prefix}.name: required`);
        }
        if (!VALID_MODEL_STATUSES.has(m.status)) {
            errors.push(`${prefix}.status: must be BLOCKED, VERIFIED, READY, or USER_VERIFIED`);
        }
        if (!Array.isArray(m.stems) || m.stems.length === 0 || m.stems.some((s) => typeof s !== 'string' || !s.trim())) {
            errors.push(`${prefix}.stems: must be a non-empty string array`);
        }
        if (!m.artifact || typeof m.artifact !== 'object' || Array.isArray(m.artifact)) {
            errors.push(`${prefix}.artifact: missing artifact metadata`);
        } else if (!isSafeOnnxFilename(m.artifact.filename)) {
            errors.push(`${prefix}.artifact.filename: must be a safe .onnx basename with no separators or traversal`);
        }
        if (!m.preprocessing || typeof m.preprocessing !== 'object' || Array.isArray(m.preprocessing)) {
            errors.push(`${prefix}.preprocessing: missing preprocessing config`);
        }
        if (m.status === 'READY') {
            if (!m.license || typeof m.license !== 'string' || m.license === 'NOT_VERIFIED' || m.license === 'NOT VERIFIED') {
                errors.push(`${prefix}.license: READY models require a verified license`);
            }
            if (!m.artifact || typeof m.artifact.sha256 !== 'string' || !SHA256_RE.test(m.artifact.sha256)) {
                errors.push(`${prefix}.artifact.sha256: READY models require pinned 64-hex SHA-256`);
            }
            if (!m.artifact || !Number.isInteger(m.artifact.sizeBytes) || m.artifact.sizeBytes <= 0) {
                errors.push(`${prefix}.artifact.sizeBytes: READY models require positive integer sizeBytes`);
            }
            try {
                validateMdxPreprocessing(m.preprocessing);
            } catch (err) {
                errors.push(`${prefix}.preprocessing: READY model invalid spec (${err.message})`);
            }
        }
        if (m.status === 'USER_VERIFIED') {
            if (m.source !== 'user-imported') {
                errors.push(`${prefix}.source: USER_VERIFIED models must have source "user-imported"`);
            }
            if (m.license !== 'USER_SUPPLIED_BYOM') {
                errors.push(`${prefix}.license: USER_VERIFIED models must have license "USER_SUPPLIED_BYOM"`);
            }
            if (!m.artifact || typeof m.artifact.sha256 !== 'string' || !SHA256_RE.test(m.artifact.sha256)) {
                errors.push(`${prefix}.artifact.sha256: USER_VERIFIED models require pinned 64-hex SHA-256`);
            }
            if (!m.artifact || !Number.isInteger(m.artifact.sizeBytes) || m.artifact.sizeBytes <= 0) {
                errors.push(`${prefix}.artifact.sizeBytes: USER_VERIFIED models require positive integer sizeBytes`);
            }
        }
    }
    return { valid: errors.length === 0, errors };
}

/**
 * Check whether a model entry is permitted to download.
 * Default BLOCKED models and user-imported local models are never downloadable.
 * @param {object} model
 * @returns {{ allowed: boolean, code?: string, reason?: string }}
 */
function isDownloadAllowed(model) {
    if (!model || typeof model !== 'object') {
        return { allowed: false, code: 'MODEL_NOT_FOUND', reason: 'Model entry missing' };
    }
    if (model.status === 'BLOCKED') {
        return {
            allowed: false,
            code: 'MODEL_BLOCKED',
            reason: `Model ${model.id} download is BLOCKED pending verification`,
        };
    }
    if (model.status === 'USER_VERIFIED' || model.source === 'user-imported') {
        return {
            allowed: false,
            code: 'USER_MODEL_LOCAL_ONLY',
            reason: `Model ${model.id} is a local user-supplied model`,
        };
    }
    if (!model.license || model.license === 'NOT_VERIFIED' || model.license === 'NOT VERIFIED') {
        return {
            allowed: false,
            code: 'LICENSE_NOT_VERIFIED',
            reason: `Model ${model.id} license is not verified`,
        };
    }
    const sha = model.artifact && model.artifact.sha256;
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) {
        return {
            allowed: false,
            code: 'SHA256_NOT_PINNED',
            reason: `Model ${model.id} SHA-256 is not pinned`,
        };
    }
    const url = model.provenance && model.provenance.downloadUrl;
    if (typeof url !== 'string' || !url.startsWith('https://')) {
        return {
            allowed: false,
            code: 'INVALID_DOWNLOAD_URL',
            reason: `Model ${model.id} downloadUrl must be a verified HTTPS URL`,
        };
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
    const sha = model.artifact && model.artifact.sha256;
    if (typeof sha !== 'string' || !SHA256_RE.test(sha)) return false;

    if (model.status === 'USER_VERIFIED') {
        return (
            model.source === 'user-imported'
            && model.license === 'USER_SUPPLIED_BYOM'
            && Number.isInteger(model.artifact.sizeBytes)
            && model.artifact.sizeBytes > 0
        );
    }

    if (model.status !== 'VERIFIED' && model.status !== 'READY') return false;
    if (!model.license || model.license === 'NOT_VERIFIED' || model.license === 'NOT VERIFIED') return false;
    return true;
}

/**
 * Check whether a model is permitted to run inference.
 * Fail-closed: BLOCKED models NEVER allow inference even if a file exists on disk.
 * @param {object} model
 * @param {{ installed?: boolean }} [options]
 * @returns {{ allowed: boolean, code?: string, reason?: string }}
 */
function isInferenceAllowed(model, { installed = false } = {}) {
    if (!model || typeof model !== 'object') {
        return { allowed: false, code: 'MODEL_NOT_FOUND', reason: 'Model entry missing' };
    }
    if (model.status === 'BLOCKED') {
        return {
            allowed: false,
            code: 'MODEL_BLOCKED',
            reason: `Model ${model.id} inference is BLOCKED pending verification`,
        };
    }
    if (!isModelVerified(model)) {
        return {
            allowed: false,
            code: 'MODEL_NOT_VERIFIED',
            reason: `Model ${model.id} is not verified`,
        };
    }
    if (model.status !== 'READY' && model.status !== 'USER_VERIFIED') {
        return {
            allowed: false,
            code: 'MODEL_NOT_READY',
            reason: `Model ${model.id} status is ${model.status}; READY or USER_VERIFIED required`,
        };
    }
    if (!model.artifact || !Number.isInteger(model.artifact.sizeBytes) || model.artifact.sizeBytes <= 0) {
        return {
            allowed: false,
            code: 'MODEL_SIZE_NOT_PINNED',
            reason: `Model ${model.id} exact sizeBytes is not pinned`,
        };
    }
    if (!installed) {
        return {
            allowed: false,
            code: 'MODEL_NOT_INSTALLED',
            reason: `Model ${model.id} artifact is not installed on disk`,
        };
    }
    return { allowed: true };
}

/**
 * Compute streaming SHA-256 hex digest of a regular non-symlink file and compare against expected hash/size.
 * @param {string} filePath
 * @param {string} expectedSha256
 * @param {number} [expectedSizeBytes]
 * @returns {Promise<{ ok: boolean, actualSha256: string, sizeBytes: number }>}
 */
async function verifyModelArtifact(filePath, expectedSha256, expectedSizeBytes = 0) {
    if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
        return { ok: false, actualSha256: '', sizeBytes: 0 };
    }
    let stat;
    try {
        stat = fs.lstatSync(filePath);
    } catch (_) {
        return { ok: false, actualSha256: '', sizeBytes: 0 };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
        return { ok: false, actualSha256: '', sizeBytes: 0 };
    }
    if (Number.isInteger(expectedSizeBytes) && expectedSizeBytes > 0 && stat.size !== expectedSizeBytes) {
        return { ok: false, actualSha256: '', sizeBytes: stat.size };
    }
    const { sha256, sizeBytes } = await computeFileSha256Stream(filePath);
    const sizeOk = !Number.isInteger(expectedSizeBytes) || expectedSizeBytes <= 0 || sizeBytes === expectedSizeBytes;
    return {
        ok: sizeOk && sha256.toLowerCase() === expectedSha256.toLowerCase(),
        actualSha256: sha256,
        sizeBytes,
    };
}

class ModelManager {
    /**
     * @param {{ modelsDir?: string, manifest?: object, platform?: string, arch?: string, cpuCount?: number, ortLoader?: () => object }} options
     */
    constructor(options = {}) {
        this.modelsDir = options.modelsDir || path.join(os.tmpdir(), 'eclipse-models');
        this.platform = options.platform || process.platform;
        this.arch = options.arch || process.arch;
        this.cpuCount = typeof options.cpuCount === 'number' ? options.cpuCount : os.cpus().length;
        this._ortLoader = typeof options.ortLoader === 'function' ? options.ortLoader : null;
        this.manifest = options.manifest || DEFAULT_MODEL_MANIFEST;
        const validation = validateManifest(this.manifest);
        if (!validation.valid) {
            throw new Error(`Invalid model manifest: ${validation.errors.join('; ')}`);
        }
    }

    _userModelsPath() {
        return path.join(this.modelsDir, USER_MODELS_FILENAME);
    }

    _loadUserModels() {
        const registryPath = this._userModelsPath();
        let realRegistry = null;
        try {
            if (!fs.existsSync(registryPath)) return [];
            const stat = fs.lstatSync(registryPath);
            if (stat.isSymbolicLink() || !stat.isFile()) return [];
            const rootReal = fs.realpathSync(this.modelsDir);
            realRegistry = fs.realpathSync(registryPath);
            if (!isPathContained(rootReal, realRegistry)) return [];

            const raw = fs.readFileSync(realRegistry, 'utf8');
            let parsed;
            try {
                parsed = JSON.parse(raw);
            } catch (parseErr) {
                const backupPath = `${realRegistry}.corrupt.${Date.now()}`;
                try {
                    fs.renameSync(realRegistry, backupPath);
                    console.warn(`[model-manager] Backed up corrupt ${USER_MODELS_FILENAME} to ${path.basename(backupPath)}: ${parseErr.message}`);
                } catch (_) {
                    console.warn(`[model-manager] Failed to back up corrupt ${USER_MODELS_FILENAME}: ${parseErr.message}`);
                }
                return [];
            }

            if (!Array.isArray(parsed) && !(parsed && typeof parsed === 'object' && Array.isArray(parsed.models))) {
                const backupPath = `${realRegistry}.corrupt.${Date.now()}`;
                try {
                    fs.renameSync(realRegistry, backupPath);
                    console.warn(`[model-manager] Backed up invalid ${USER_MODELS_FILENAME} structure to ${path.basename(backupPath)}`);
                } catch (_) {
                    console.warn(`[model-manager] Invalid ${USER_MODELS_FILENAME} structure`);
                }
                return [];
            }

            const entries = Array.isArray(parsed) ? parsed : parsed.models;
            const defaultIds = new Set(this.manifest.models.map((m) => m.id));
            const validModels = [];
            for (const entry of entries) {
                if (!entry || typeof entry !== 'object' || defaultIds.has(entry.id)) continue;
                if (entry.status !== 'USER_VERIFIED' || entry.source !== 'user-imported') continue;
                const check = validateManifest({ schemaVersion: 1, models: [entry] });
                if (!check.valid) continue;
                try {
                    validateMdxPreprocessing(entry.preprocessing);
                } catch (_) {
                    continue;
                }
                validModels.push(entry);
            }
            return validModels;
        } catch (err) {
            console.warn(`[model-manager] Failed to read ${USER_MODELS_FILENAME}: ${err && err.message ? err.message : String(err)}`);
            return [];
        }
    }

    _saveUserModels(models) {
        atomicWriteJsonSync(this._userModelsPath(), { schemaVersion: 1, models });
    }

    getIntraOpNumThreads() {
        return Math.max(1, Math.floor(this.cpuCount / 2));
    }

    isModelInstalled(model) {
        if (!model || !model.artifact || !isSafeOnnxFilename(model.artifact.filename)) return false;
        const resolved = resolveContainedRegularFile(this.modelsDir, model.artifact.filename);
        if (!resolved) return false;
        const expectedSize = model.artifact.sizeBytes;
        if (Number.isInteger(expectedSize) && expectedSize > 0 && resolved.size !== expectedSize) {
            return false;
        }
        return true;
    }

    getModel(modelId = 'uvr-mdx-net-voc-ft') {
        if (typeof modelId !== 'string' || !modelId) return null;
        const catalogHit = this.manifest.models.find((m) => m.id === modelId);
        if (catalogHit) return catalogHit;
        return this._loadUserModels().find((m) => m.id === modelId) || null;
    }

    getModelArtifactPath(modelId = 'uvr-mdx-net-voc-ft') {
        const model = this.getModel(modelId);
        if (!model || !model.artifact) return null;
        const resolved = resolveContainedRegularFile(this.modelsDir, model.artifact.filename);
        return resolved ? resolved.path : null;
    }

    listModels() {
        const combined = [
            ...this.manifest.models.map((m) => ({ ...m, source: m.source || 'catalog' })),
            ...this._loadUserModels(),
        ];
        return combined.map((m) => {
            const installed = this.isModelInstalled(m);
            const verified = isModelVerified(m);
            const ready = isInferenceAllowed(m, { installed }).allowed;
            return {
                id: m.id,
                name: m.name,
                version: m.version,
                source: m.source || 'catalog',
                stems: [...m.stems],
                sizeBytes: m.artifact ? m.artifact.sizeBytes : 0,
                sha256: m.artifact ? m.artifact.sha256 : 'NOT_VERIFIED',
                installed,
                verified,
                ready,
                license: m.license,
                status: m.status,
                preprocessing: m.preprocessing ? { ...m.preprocessing } : null,
                tensorNames: m.tensorNames ? clonePlainMetadata(m.tensorNames) : null,
            };
        });
    }

    getCapabilities({ preferCpu = false } = {}) {
        const models = this.listModels();
        const runtime = probeRuntimeForPlatform({
            platform: this.platform,
            arch: this.arch,
            ortLoader: this._ortLoader,
        });

        const executionProviders = [...runtime.executionProviders];
        const activeProvider = !runtime.runtimeAvailable
            ? 'none'
            : (preferCpu || !runtime.dmlSupported ? 'cpu' : runtime.defaultProvider);

        const capabilities = {
            supported: runtime.supported,
            runtimeAvailable: runtime.runtimeAvailable,
            runtimeVersion: runtime.runtimeVersion,
            runtimeError: runtime.runtimeError,
            platform: this.platform,
            arch: this.arch,
            executionProviders,
            providers: [...executionProviders],
            defaultProvider: runtime.defaultProvider,
            activeProvider,
            dmlSupported: runtime.dmlSupported,
            cpuSupported: runtime.cpuSupported,
            nodeAbi: runtime.nodeAbi,
            intraOpNumThreads: runtime.supported ? this.getIntraOpNumThreads() : 1,
            models,
        };
        if (runtime.reason) {
            capabilities.reason = runtime.reason;
        }
        return capabilities;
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
        if (!model) {
            return { allowed: false, code: 'MODEL_NOT_FOUND', reason: `Model ${modelId} not found` };
        }
        if (model.status === 'BLOCKED') {
            return {
                allowed: false,
                code: 'MODEL_BLOCKED',
                reason: `Model ${model.id} inference is BLOCKED pending verification`,
            };
        }
        if (!isModelVerified(model)) {
            return {
                allowed: false,
                code: 'MODEL_NOT_VERIFIED',
                reason: `Model ${model.id} is not verified`,
            };
        }
        if (model.status !== 'READY' && model.status !== 'USER_VERIFIED') {
            return {
                allowed: false,
                code: 'MODEL_NOT_READY',
                reason: `Model ${model.id} status is ${model.status}; READY or USER_VERIFIED required`,
            };
        }

        try {
            validateMdxPreprocessing(model.preprocessing);
        } catch (err) {
            return {
                allowed: false,
                code: 'INVALID_MODEL_SPEC',
                reason: `Model ${model.id} preprocessing spec is invalid: ${err.message}`,
            };
        }

        const resolved = resolveContainedRegularFile(this.modelsDir, model.artifact && model.artifact.filename);
        if (!resolved) {
            return {
                allowed: false,
                code: 'MODEL_NOT_INSTALLED',
                reason: `Model ${model.id} artifact is not installed or failed containment check`,
            };
        }

        const expectedSize = model.artifact.sizeBytes;
        if (!Number.isInteger(expectedSize) || expectedSize <= 0) {
            return {
                allowed: false,
                code: 'MODEL_SIZE_NOT_PINNED',
                reason: `Model ${model.id} exact sizeBytes is not pinned`,
            };
        }
        if (resolved.size !== expectedSize) {
            return {
                allowed: false,
                code: 'MODEL_SIZE_MISMATCH',
                reason: `Model ${model.id} size mismatch (expected ${expectedSize}, got ${resolved.size})`,
            };
        }

        const verified = await verifyModelArtifact(resolved.path, model.artifact.sha256, expectedSize);
        if (!verified.ok) {
            return {
                allowed: false,
                code: 'MODEL_HASH_MISMATCH',
                reason: `Model ${model.id} SHA-256 verification failed`,
            };
        }

        return {
            allowed: true,
            model,
            modelPath: resolved.path,
            sha256: verified.actualSha256,
            sizeBytes: verified.sizeBytes,
        };
    }

    /**
     * Inspect, validate, and import a user-selected local `.onnx` file (opt-in BYOM).
     * Must only be called from the main process with a path selected via native OS dialog.
     * @param {string} sourceFilePath
     * @param {{ acknowledgedLicense?: boolean, spec?: object, label?: string }} options
     * @returns {Promise<{ ok: true, model: object } | { ok: false, code: string, error: string }>}
     */
    async inspectAndImportUserModel(sourceFilePath, { acknowledgedLicense = false, spec, label } = {}) {
        if (acknowledgedLicense !== true) {
            return {
                ok: false,
                code: 'LICENSE_NOT_ACKNOWLEDGED',
                error: 'User must acknowledge responsibility for local model licensing before import',
            };
        }
        if (typeof sourceFilePath !== 'string' || !sourceFilePath.trim() || sourceFilePath.includes('\0')) {
            return { ok: false, code: 'INVALID_SOURCE_PATH', error: 'Invalid model file path' };
        }
        if (path.extname(sourceFilePath).toLowerCase() !== '.onnx') {
            return { ok: false, code: 'INVALID_FILE_EXTENSION', error: 'Only .onnx model files are accepted' };
        }

        let validatedSpec;
        try {
            validatedSpec = validateMdxSpec(spec);
        } catch (err) {
            return { ok: false, code: 'INVALID_MODEL_SPEC', error: err.message };
        }
        const primaryStem = validatedSpec.primaryStem || 'vocals';

        let sourceStat;
        try {
            sourceStat = fs.lstatSync(sourceFilePath);
        } catch (err) {
            return { ok: false, code: 'SOURCE_NOT_FOUND', error: `Cannot access model file: ${err.message}` };
        }
        if (sourceStat.isSymbolicLink()) {
            return { ok: false, code: 'SYMLINK_REJECTED', error: 'Symbolic links are not accepted for model import' };
        }
        if (!sourceStat.isFile()) {
            return { ok: false, code: 'NOT_REGULAR_FILE', error: 'Selected model path must be a regular file' };
        }
        if (sourceStat.size <= 0) {
            return { ok: false, code: 'EMPTY_MODEL_FILE', error: 'Selected model file is empty' };
        }
        if (sourceStat.size > MAX_USER_MODEL_BYTES) {
            return {
                ok: false,
                code: 'MODEL_TOO_LARGE',
                error: `Model exceeds maximum size limit (${MAX_USER_MODEL_BYTES} bytes)`,
            };
        }

        let realSource;
        try {
            realSource = fs.realpathSync(sourceFilePath);
        } catch (err) {
            return { ok: false, code: 'SOURCE_NOT_FOUND', error: `Cannot resolve model path: ${err.message}` };
        }

        const runtime = probeRuntimeForPlatform({
            platform: this.platform,
            arch: this.arch,
            ortLoader: this._ortLoader,
        });
        if (!runtime.runtimeAvailable) {
            return {
                ok: false,
                code: 'RUNTIME_UNAVAILABLE',
                error: runtime.runtimeError || 'ONNX runtime is not available on this platform',
            };
        }

        let ort;
        try {
            ort = typeof this._ortLoader === 'function' ? this._ortLoader() : require('onnxruntime-node');
        } catch (err) {
            return {
                ok: false,
                code: 'RUNTIME_UNAVAILABLE',
                error: err && err.message ? err.message : String(err),
            };
        }

        fs.mkdirSync(this.modelsDir, { recursive: true });
        const rootReal = fs.realpathSync(this.modelsDir);
        const tempPartPath = path.join(this.modelsDir, `.import-${crypto.randomBytes(8).toString('hex')}.onnx.part`);
        const cleanupTempPart = () => {
            try {
                if (fs.existsSync(tempPartPath)) fs.rmSync(tempPartPath, { force: true });
            } catch (_) { /* ignore cleanup failure */ }
        };

        // Stage copy FIRST so hashing and ORT validation run on the exact staged artifact (no TOCTOU)
        let copyResult;
        try {
            copyResult = await copyFileAndHashStream(realSource, tempPartPath, MAX_USER_MODEL_BYTES);
        } catch (err) {
            cleanupTempPart();
            return {
                ok: false,
                code: err && err.code ? err.code : 'IMPORT_COPY_FAILED',
                error: `Failed to copy model file: ${err && err.message ? err.message : String(err)}`,
            };
        }

        if (copyResult.sizeBytes <= 0 || copyResult.sizeBytes !== sourceStat.size) {
            cleanupTempPart();
            return {
                ok: false,
                code: 'SOURCE_MODIFIED_DURING_IMPORT',
                error: 'Model file size changed during import; please retry',
            };
        }

        let session = null;
        let sessionMeta;
        try {
            session = await ort.InferenceSession.create(tempPartPath, { executionProviders: ['cpu'] });
            sessionMeta = extractSessionMetadata(session);
        } catch (err) {
            cleanupTempPart();
            return {
                ok: false,
                code: 'ONNX_LOAD_FAILED',
                error: `ONNX validation failed: ${err && err.message ? err.message : String(err)}`,
            };
        } finally {
            if (session && typeof session.release === 'function') {
                try {
                    await session.release();
                } catch (_) { /* ignore release failure */ }
            }
        }

        const expectedShape = [1, 4, validatedSpec.dimF, validatedSpec.dimT];
        const inputCheck = validateOrtTensorMetadata(
            sessionMeta.inputMetadata,
            sessionMeta.inputNames,
            validatedSpec.inputName,
            expectedShape,
            'input'
        );
        if (!inputCheck.ok) {
            cleanupTempPart();
            return { ok: false, code: inputCheck.code, error: inputCheck.error };
        }
        const outputCheck = validateOrtTensorMetadata(
            sessionMeta.outputMetadata,
            sessionMeta.outputNames,
            validatedSpec.outputName,
            expectedShape,
            'output'
        );
        if (!outputCheck.ok) {
            cleanupTempPart();
            return { ok: false, code: outputCheck.code, error: outputCheck.error };
        }

        const modelId = `user-${copyResult.sha256.slice(0, 12)}`;
        const filename = `${modelId}.onnx`;
        if (!isSafeOnnxFilename(filename)) {
            cleanupTempPart();
            return { ok: false, code: 'INVALID_TARGET_FILENAME', error: 'Derived model filename is unsafe' };
        }

        const rawLabel = typeof label === 'string' && label.trim()
            ? label.trim()
            : path.basename(sourceFilePath, path.extname(sourceFilePath)).trim();
        const safeLabel = (rawLabel || modelId).replace(/[\r\n\0]+/g, ' ').slice(0, 80);

        const modelEntry = {
            id: modelId,
            name: safeLabel,
            version: `byom-${copyResult.sha256.slice(0, 12)}`,
            status: 'USER_VERIFIED',
            source: 'user-imported',
            stems: ['vocals', 'instrumental'],
            license: 'USER_SUPPLIED_BYOM',
            provenance: {
                upstreamRepo: 'USER_SUPPLIED_BYOM',
                commitOrTag: copyResult.sha256.slice(0, 12),
                downloadUrl: 'LOCAL_FILE',
            },
            artifact: {
                filename,
                sizeBytes: copyResult.sizeBytes,
                sha256: copyResult.sha256,
            },
            preprocessing: {
                sampleRate: validatedSpec.sampleRate,
                channels: 2,
                nFft: validatedSpec.nFft,
                hopLength: validatedSpec.hopLength,
                dimF: validatedSpec.dimF,
                dimT: validatedSpec.dimT,
                compensate: validatedSpec.compensate,
                overlap: validatedSpec.overlap,
                window: 'hann',
                inputTensorName: validatedSpec.inputName,
                outputTensorName: validatedSpec.outputName,
                primaryStem,
            },
            tensorNames: {
                input: sessionMeta.inputNames,
                output: sessionMeta.outputNames,
                inputName: validatedSpec.inputName,
                outputName: validatedSpec.outputName,
            },
            tensorMetadata: {
                inputs: sessionMeta.inputMetadata,
                outputs: sessionMeta.outputMetadata,
            },
            importedAt: new Date().toISOString(),
        };

        const check = validateManifest({ schemaVersion: 1, models: [modelEntry] });
        if (!check.valid) {
            cleanupTempPart();
            return {
                ok: false,
                code: 'INVALID_USER_MANIFEST',
                error: check.errors.join('; '),
            };
        }

        const targetPath = path.join(this.modelsDir, filename);
        let backupPath = null;
        let createdNewTarget = false;
        try {
            if (fs.existsSync(targetPath)) {
                const existingStat = fs.lstatSync(targetPath);
                if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
                    throw new Error('Target path exists and is not a regular file');
                }
                const existingReal = fs.realpathSync(targetPath);
                if (!isPathContained(rootReal, existingReal)) {
                    throw new Error('Target path escapes modelsDir');
                }
                backupPath = path.join(this.modelsDir, `.backup-${crypto.randomBytes(6).toString('hex')}.onnx.bak`);
                fs.renameSync(targetPath, backupPath);
            } else {
                createdNewTarget = true;
            }
            fs.renameSync(tempPartPath, targetPath);
        } catch (err) {
            if (backupPath && fs.existsSync(backupPath) && !fs.existsSync(targetPath)) {
                try {
                    fs.renameSync(backupPath, targetPath);
                } catch (_) { /* ignore rollback error */ }
            }
            cleanupTempPart();
            return {
                ok: false,
                code: 'IMPORT_COMMIT_FAILED',
                error: `Failed to commit imported model: ${err && err.message ? err.message : String(err)}`,
            };
        }

        try {
            const existingModels = this._loadUserModels().filter((m) => m.id !== modelId);
            existingModels.push(modelEntry);
            this._saveUserModels(existingModels);
            if (backupPath && fs.existsSync(backupPath)) {
                try {
                    fs.rmSync(backupPath, { force: true });
                } catch (_) { /* ignore backup cleanup failure */ }
            }
        } catch (err) {
            try {
                if (backupPath && fs.existsSync(backupPath)) {
                    fs.renameSync(backupPath, targetPath);
                } else if (createdNewTarget && fs.existsSync(targetPath)) {
                    fs.rmSync(targetPath, { force: true });
                }
            } catch (_) { /* ignore rollback failure */ }
            return {
                ok: false,
                code: 'IMPORT_SAVE_FAILED',
                error: `Failed to save imported model registry: ${err && err.message ? err.message : String(err)}`,
            };
        }

        return { ok: true, model: modelEntry };
    }
}

module.exports = {
    DEFAULT_MODEL_MANIFEST,
    MAX_USER_MODEL_BYTES,
    USER_MODELS_FILENAME,
    ModelManager,
    validateManifest,
    isDownloadAllowed,
    isModelVerified,
    isInferenceAllowed,
    verifyModelArtifact,
    isSafeOnnxFilename,
};
