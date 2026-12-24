// test/stem-ipc-cache.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
    DEFAULT_MODEL_MANIFEST,
    USER_MODELS_FILENAME,
    ModelManager,
    validateManifest,
    isDownloadAllowed,
    isModelVerified,
    isInferenceAllowed,
} = require('../src/main/model-manager');
const {
    CACHE_KEY_SCHEMA_VERSION,
    computeCompositeCacheKey,
    purgeIncompletePartFiles,
    StemCacheManager,
    attachWorkerPort,
    parseWav,
} = require('../src/server/stem-worker');
const afterPack = require('../src/main/afterPack');
const {
    STEM_IPC_CHANNELS,
    validateTrackId,
    validateStartOptions,
    handleStemProtocolRequest,
    registerStemIpc,
} = require('../src/main/stem-ipc');

function readStreamToBuffer(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createValidWavBuffer({
    sampleRate = 44100,
    channels = 2,
    bitsPerSample = 16,
    pcmData = Buffer.from('0123456789abcdef'),
    extraChunks = [],
} = {}) {
    const byteRate = sampleRate * channels * (bitsPerSample / 8);
    const blockAlign = channels * (bitsPerSample / 8);

    const fmtData = Buffer.alloc(16);
    fmtData.writeUInt16LE(1, 0); // PCM
    fmtData.writeUInt16LE(channels, 2);
    fmtData.writeUInt32LE(sampleRate, 4);
    fmtData.writeUInt32LE(byteRate, 8);
    fmtData.writeUInt16LE(blockAlign, 12);
    fmtData.writeUInt16LE(bitsPerSample, 14);

    const chunks = [{ id: 'fmt ', data: fmtData }, ...extraChunks, { id: 'data', data: pcmData }];
    const encodedChunks = chunks.map(({ id, data }) => {
        const pad = data.length % 2;
        const header = Buffer.alloc(8);
        header.write(id, 0, 4, 'ascii');
        header.writeUInt32LE(data.length, 4);
        return pad ? Buffer.concat([header, data, Buffer.alloc(1)]) : Buffer.concat([header, data]);
    });

    const body = Buffer.concat(encodedChunks);
    const riffHeader = Buffer.alloc(12);
    riffHeader.write('RIFF', 0, 4, 'ascii');
    riffHeader.writeUInt32LE(4 + body.length, 4);
    riffHeader.write('WAVE', 8, 4, 'ascii');
    return Buffer.concat([riffHeader, body]);
}

function createMockIpcMain() {
    const handlers = new Map();
    return {
        handlers,
        handle(channel, fn) {
            if (handlers.has(channel)) {
                throw new Error(`Attempted to register a second handler for '${channel}'`);
            }
            handlers.set(channel, fn);
        },
        removeHandler(channel) {
            handlers.delete(channel);
        },
        async invoke(channel, ...args) {
            const fn = handlers.get(channel);
            if (!fn) throw new Error(`No handler registered for '${channel}'`);
            return fn({}, ...args);
        },
    };
}

function createMockProtocol() {
    const handlers = new Map();
    return {
        handlers,
        handle(scheme, fn) {
            if (handlers.has(scheme)) {
                throw new Error(`Protocol handler already registered for '${scheme}'`);
            }
            handlers.set(scheme, fn);
        },
        unhandle(scheme) {
            handlers.delete(scheme);
        },
    };
}

function createUserModelFixture(modelsDir, content = Buffer.from('user-model-bytes-v1')) {
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    const id = `user-${sha256.slice(0, 12)}`;
    const filename = `${id}.onnx`;
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, filename), content);
    const model = {
        id,
        name: 'Local Test Model',
        version: `byom-${sha256.slice(0, 12)}`,
        status: 'USER_VERIFIED',
        source: 'user-imported',
        stems: ['vocals', 'instrumental'],
        license: 'USER_SUPPLIED_BYOM',
        provenance: {
            upstreamRepo: 'USER_SUPPLIED_BYOM',
            commitOrTag: sha256.slice(0, 12),
            downloadUrl: 'LOCAL_FILE',
        },
        artifact: {
            filename,
            sizeBytes: content.length,
            sha256,
        },
        preprocessing: {
            sampleRate: 44100,
            channels: 2,
            nFft: 256,
            hopLength: 64,
            dimF: 128,
            dimT: 64,
            compensate: 1.0,
            overlap: 0.25,
            window: 'hann',
            inputTensorName: 'input',
            outputTensorName: 'output',
            primaryStem: 'vocals',
        },
    };
    fs.writeFileSync(
        path.join(modelsDir, USER_MODELS_FILENAME),
        JSON.stringify({ schemaVersion: 1, models: [model] }, null, 2)
    );
    return { model, filePath: path.join(modelsDir, filename), sha256, sizeBytes: content.length };
}

test('ModelManager: UVR-MDX-NET-Voc_FT download is BLOCKED and manifest validates', () => {
    const validation = validateManifest(DEFAULT_MODEL_MANIFEST);
    assert.equal(validation.valid, true);

    const mgr = new ModelManager({
        platform: 'win32',
        arch: 'x64',
        cpuCount: 8,
        ortLoader: () => ({ InferenceSession: { create: async () => ({}) }, Tensor: function Tensor() {} }),
    });
    const gate = mgr.checkDownloadGate('uvr-mdx-net-voc-ft');
    assert.equal(gate.allowed, false);
    assert.match(gate.reason, /BLOCKED/);

    const caps = mgr.getCapabilities();
    assert.equal(caps.supported, true);
    assert.deepEqual(caps.providers, ['dml', 'cpu']);
    assert.equal(caps.activeProvider, 'dml');
    assert.equal(caps.intraOpNumThreads, 4);

    const ia32Mgr = new ModelManager({ platform: 'win32', arch: 'ia32', cpuCount: 4 });
    const ia32Caps = ia32Mgr.getCapabilities();
    assert.equal(ia32Caps.supported, false);
    assert.equal(ia32Caps.reason, 'Requires 64-bit Windows (x64/ARM64), Apple Silicon, or Linux x64');

    assert.equal(isDownloadAllowed({ id: 'x', status: 'READY', license: 'NOT_VERIFIED' }).allowed, false);
});

test('ModelManager: validateManifest rejects traversal and non-.onnx filenames', () => {
    const makeManifest = (filename) => ({
        schemaVersion: 1,
        models: [
            {
                id: 'bad-model',
                name: 'Bad Model',
                version: '1.0.0',
                status: 'BLOCKED',
                stems: ['vocals', 'instrumental'],
                license: 'NOT_VERIFIED',
                artifact: { filename, sizeBytes: 0, sha256: 'NOT_VERIFIED' },
                preprocessing: { sampleRate: 44100 },
            },
        ],
    });

    for (const badName of [
        '../escape.onnx',
        'subdir/model.onnx',
        'subdir\\model.onnx',
        'model.bin',
        'model.onnx\0.txt',
        '.hidden.onnx',
        '..onnx',
    ]) {
        const res = validateManifest(makeManifest(badName));
        assert.equal(res.valid, false, `Expected filename "${badName}" to be rejected`);
    }

    assert.equal(validateManifest(makeManifest('valid-model_1.0.onnx')).valid, true);
});

test('ModelManager: verifyAndCheckInference rejects wrong size, wrong SHA-256, and symlink escape', async () => {
    const modelsDir = makeTempDir('eclipse-model-verify-');
    const outsideDir = makeTempDir('eclipse-model-outside-');
    try {
        const { model, filePath } = createUserModelFixture(modelsDir, Buffer.from('exact-onnx-payload'));
        const mgr = new ModelManager({ modelsDir, platform: 'linux', arch: 'x64', cpuCount: 4 });

        // Baseline valid
        const okGate = await mgr.verifyAndCheckInference(model.id);
        assert.equal(okGate.allowed, true);
        assert.equal(okGate.sizeBytes, Buffer.byteLength('exact-onnx-payload'));

        // Same size, tampered bytes -> hash mismatch
        fs.writeFileSync(filePath, Buffer.from('wrong-onnx-payload'));
        const hashGate = await mgr.verifyAndCheckInference(model.id);
        assert.equal(hashGate.allowed, false);
        assert.equal(hashGate.code, 'MODEL_HASH_MISMATCH');

        // Wrong size -> size mismatch
        fs.writeFileSync(filePath, Buffer.from('short'));
        const sizeGate = await mgr.verifyAndCheckInference(model.id);
        assert.equal(sizeGate.allowed, false);
        assert.equal(sizeGate.code, 'MODEL_SIZE_MISMATCH');

        // Symlink escape -> rejected
        const outsideFile = path.join(outsideDir, 'outside.onnx');
        fs.writeFileSync(outsideFile, Buffer.from('exact-onnx-payload'));
        fs.rmSync(filePath);
        try {
            fs.symlinkSync(outsideFile, filePath);
            const symlinkGate = await mgr.verifyAndCheckInference(model.id);
            assert.equal(symlinkGate.allowed, false);
            assert.equal(symlinkGate.code, 'MODEL_NOT_INSTALLED');
        } catch (err) {
            if (err.code !== 'EPERM') throw err;
        }
    } finally {
        fs.rmSync(modelsDir, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test('IPC validation: rejects arbitrary paths, URLs, and unknown options', () => {
    assert.equal(validateTrackId('ytm_abc-123'), 'ytm_abc-123');
    assert.throws(() => validateTrackId('../etc/passwd'));
    assert.throws(() => validateTrackId('https://evil.example/a.wav'));

    assert.deepEqual(validateStartOptions({ preferCpu: true }), { preferCpu: true, force: false });
    assert.throws(() => validateStartOptions({ inputPath: 'C:\\secret.wav' }));
    assert.throws(() => validateStartOptions({ cookies: 'SAPISID=123' }));
});

test('computeCompositeCacheKey v2: length-prefixed collision resistance', () => {
    assert.equal(CACHE_KEY_SCHEMA_VERSION, 'v2');

    const k1 = computeCompositeCacheKey({
        canonicalTrackId: 'ab',
        sourceFingerprint: 'c',
        modelArtifactId: 'm',
        modelVersion: '1',
    });
    const k2 = computeCompositeCacheKey({
        canonicalTrackId: 'a',
        sourceFingerprint: 'bc',
        modelArtifactId: 'm',
        modelVersion: '1',
    });
    assert.match(k1, /^[a-f0-9]{64}$/);
    assert.match(k2, /^[a-f0-9]{64}$/);
    assert.notEqual(k1, k2);

    const k3 = computeCompositeCacheKey({
        canonicalTrackId: 't|x',
        sourceFingerprint: 'fp',
        modelArtifactId: 'm1',
        modelVersion: '1.0',
    });
    const k4 = computeCompositeCacheKey({
        canonicalTrackId: 't',
        sourceFingerprint: 'x|fp',
        modelArtifactId: 'm1',
        modelVersion: '1.0',
    });
    assert.notEqual(k3, k4);
    assert.throws(() => computeCompositeCacheKey({
        canonicalTrackId: '',
        sourceFingerprint: 'fp',
        modelArtifactId: 'm1',
        modelVersion: '1.0',
    }));
});

test('eclipse-stem:// protocol: HTTP 200, 206, 416, OPTIONS, HEAD, CORS, and zero full-file readFileSync', async () => {
    const cacheRoot = makeTempDir('eclipse-stem-range-');
    try {
        const cache = new StemCacheManager({ cacheRoot });
        const cacheKey = computeCompositeCacheKey({
            canonicalTrackId: 'track_1',
            sourceFingerprint: 'fp_1',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
        });
        const payload = createValidWavBuffer({ pcmData: Buffer.from('0123456789abcdef') });
        cache.commitStems({
            cacheKey,
            canonicalTrackId: 'track_1',
            sourceFingerprint: 'fp_1',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
            vocalsBuffer: payload,
            instrumentalBuffer: payload,
        });

        // OPTIONS preflight -> 204 + CORS
        const resOpt = handleStemProtocolRequest(
            { url: `eclipse-stem://${cacheKey}/vocals.wav`, method: 'OPTIONS' },
            { cacheRoot }
        );
        assert.equal(resOpt.status, 204);
        assert.equal(resOpt.headers['Access-Control-Allow-Origin'], '*');
        assert.match(resOpt.headers['Access-Control-Expose-Headers'], /Content-Range/);

        // Block full-file readFileSync on stem WAV files
        const origReadFileSync = fs.readFileSync;
        fs.readFileSync = function patchedReadFileSync(target, ...rest) {
            if (typeof target === 'string' && /vocals\.wav|instrumental\.wav/i.test(target)) {
                throw new Error('Unexpected full-file readFileSync on stem audio!');
            }
            return origReadFileSync.call(fs, target, ...rest);
        };

        try {
            // 200 OK
            const res200 = handleStemProtocolRequest(
                { url: `eclipse-stem://${cacheKey}/vocals.wav` },
                { cacheRoot }
            );
            assert.equal(res200.status, 200);
            assert.equal(res200.headers['Content-Length'], String(payload.length));
            assert.equal(res200.headers['Accept-Ranges'], 'bytes');
            assert.equal(res200.headers['Access-Control-Allow-Origin'], '*');
            assert.deepEqual(await readStreamToBuffer(res200.body), payload);

            // HEAD -> 200, null body
            const resHead = handleStemProtocolRequest(
                { url: `eclipse-stem://${cacheKey}/vocals.wav`, method: 'HEAD' },
                { cacheRoot }
            );
            assert.equal(resHead.status, 200);
            assert.equal(resHead.body, null);
            assert.equal(resHead.headers['Content-Length'], String(payload.length));

            // 206 Partial Content with Fetch Headers.get('range')
            const fetchHeaders = new Headers({ Range: 'bytes=4-7' });
            const res206 = handleStemProtocolRequest(
                { url: `eclipse-stem://${cacheKey}/vocals.wav`, headers: fetchHeaders },
                { cacheRoot }
            );
            assert.equal(res206.status, 206);
            assert.equal(res206.headers['Content-Range'], `bytes 4-7/${payload.length}`);
            assert.equal(res206.headers['Content-Length'], '4');
            assert.match(res206.headers['Access-Control-Expose-Headers'], /Content-Range/);
            assert.deepEqual(await readStreamToBuffer(res206.body), payload.subarray(4, 8));

            // 416 Range Not Satisfiable with Fetch Headers.get('range')
            const badHeaders = new Headers({ Range: 'bytes=999-1200' });
            const res416 = handleStemProtocolRequest(
                { url: `eclipse-stem://${cacheKey}/vocals.wav`, headers: badHeaders },
                { cacheRoot }
            );
            assert.equal(res416.status, 416);
            assert.equal(res416.headers['Content-Range'], `bytes */${payload.length}`);
        } finally {
            fs.readFileSync = origReadFileSync;
        }
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});

test('eclipse-stem:// protocol: traversal, .part, manifest, and symlink escape guards', () => {
    const cacheRoot = makeTempDir('eclipse-stem-guard-');
    const outsideDir = makeTempDir('eclipse-stem-outside-');
    try {
        const cache = new StemCacheManager({ cacheRoot });
        const cacheKey = computeCompositeCacheKey({
            canonicalTrackId: 'track_sec',
            sourceFingerprint: 'fp_sec',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
        });
        cache.commitStems({
            cacheKey,
            canonicalTrackId: 'track_sec',
            sourceFingerprint: 'fp_sec',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
            vocalsBuffer: createValidWavBuffer({ pcmData: Buffer.from('vocals12') }),
            instrumentalBuffer: createValidWavBuffer({ pcmData: Buffer.from('inst') }),
        });

        // Traversal & .part guards
        assert.equal(
            handleStemProtocolRequest({ url: `eclipse-stem://${cacheKey}/../secret.wav` }, { cacheRoot }).status,
            403
        );
        assert.equal(
            handleStemProtocolRequest({ url: `eclipse-stem://${cacheKey}/%2e%2e/secret.wav` }, { cacheRoot }).status,
            403
        );
        assert.equal(
            handleStemProtocolRequest({ url: `eclipse-stem://${cacheKey}/vocals.wav.part` }, { cacheRoot }).status,
            403
        );

        // Symlink escape guard
        const outsideFile = path.join(outsideDir, 'secret.wav');
        fs.writeFileSync(outsideFile, 'secret');
        const linkPath = path.join(cacheRoot, cacheKey, 'vocals.wav');
        fs.rmSync(linkPath);
        try {
            fs.symlinkSync(outsideFile, linkPath);
            const resSymlink = handleStemProtocolRequest(
                { url: `eclipse-stem://${cacheKey}/vocals.wav` },
                { cacheRoot }
            );
            assert.equal(resSymlink.status, 403);
        } catch (err) {
            // On Windows without Developer Mode/admin, symlinkSync may throw EPERM
            if (err.code !== 'EPERM') throw err;
        }

        // Manifest mismatch guard
        const manifestPath = path.join(cacheRoot, cacheKey, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        manifest.cacheKey = '0'.repeat(64);
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        assert.equal(
            handleStemProtocolRequest({ url: `eclipse-stem://${cacheKey}/instrumental.wav` }, { cacheRoot }).status,
            403
        );
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});

test('StemCacheManager: atomic commit, manifest size accounting, reconcileIndex, active protection, and allowlist guards', async () => {
    const cacheRoot = makeTempDir('eclipse-stem-lru-');
    try {
        // Commit key1 while cache budget fits it, then mark active and tighten budget to 25 bytes
        // so overwrite, LRU eviction, deleteByTrackId, and deleteAll are all verified
        const cache = new StemCacheManager({ cacheRoot, maxCacheBytes: 1024 * 1024 });
        const key1 = computeCompositeCacheKey({
            canonicalTrackId: 't1',
            sourceFingerprint: 'f1',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
        });
        const key2 = computeCompositeCacheKey({
            canonicalTrackId: 't2',
            sourceFingerprint: 'f2',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
        });
        const wav1 = createValidWavBuffer({ pcmData: Buffer.alloc(16, 1) });
        const wav2 = createValidWavBuffer({ pcmData: Buffer.alloc(16, 2) });

        // Commit key1 first, then mark it active so overwrite, LRU eviction, deleteByTrackId, and deleteAll are blocked
        const manifest1 = cache.commitStems({
            cacheKey: key1,
            canonicalTrackId: 't1',
            sourceFingerprint: 'f1',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            executionProvider: 'cpu',
            vocalsBuffer: wav1,
            instrumentalBuffer: wav1,
        });
        cache.markActive(key1);
        cache.maxCacheBytes = 25;
        assert.throws(() => cache.commitStems({
            cacheKey: key1,
            canonicalTrackId: 't1',
            sourceFingerprint: 'f1',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            executionProvider: 'cpu',
            vocalsBuffer: wav1,
            instrumentalBuffer: wav1,
        }), { code: 'CACHE_ENTRY_ACTIVE' });

        // Atomic commit leaves no .tmp-* staging dirs
        assert.deepEqual(
            fs.readdirSync(cacheRoot).filter((name) => name.startsWith('.tmp-')),
            []
        );

        // manifest.json included in sizeBytes
        const manifestBytes = fs.statSync(path.join(cacheRoot, key1, 'manifest.json')).size;
        assert.equal(manifest1.sizeBytes.manifest, manifestBytes);
        assert.equal(manifest1.sizeBytes.total, wav1.length * 2 + manifestBytes);

        // Verify hashes on committed entry
        const verified1 = await cache.verifyEntry(key1, { validateHashes: true });
        assert.equal(verified1.valid, true);
        assert.equal(verified1.sizeBytes, wav1.length * 2 + manifestBytes);

        // Inactive key2 gets evicted immediately while active key1 stays
        cache.commitStems({
            cacheKey: key2,
            canonicalTrackId: 't2',
            sourceFingerprint: 'f2',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: wav2,
            instrumentalBuffer: wav2,
        });

        let index = cache.readIndex();
        assert.ok(index[key1], 'Active stem key1 must be protected from eviction');
        assert.equal(index[key1].sizeBytes, wav1.length * 2 + manifestBytes);
        assert.equal(index[key2], undefined, 'Inactive key2 should be evicted');

        // deleteByTrackId and deleteAll respect activeCacheKeys
        const delTrack = cache.deleteByTrackId('t1');
        assert.equal(delTrack.deletedCount, 0);
        assert.equal(delTrack.skippedActiveCount, 1);

        const delAll = cache.deleteAll();
        assert.equal(delAll.deletedCount, 0);
        assert.equal(delAll.skippedActiveCount, 1);

        // Format allowlist, traversal, and identity mismatch rejection
        assert.throws(() => cache.commitStems({
            cacheKey: '../evil',
            canonicalTrackId: 't3',
            sourceFingerprint: 'f3',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: wav1,
            instrumentalBuffer: wav1,
        }), /Invalid cacheKey/);

        assert.throws(() => cache.commitStems({
            cacheKey: key2,
            canonicalTrackId: 't2',
            sourceFingerprint: 'f2',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            format: 'mp3',
            vocalsBuffer: wav1,
            instrumentalBuffer: wav1,
        }), /Unsupported stem format/);

        assert.throws(() => cache.commitStems({
            cacheKey: key2,
            canonicalTrackId: 'different-track',
            sourceFingerprint: 'f2',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: wav1,
            instrumentalBuffer: wav1,
        }), /does not match composite key/);

        // reconcileIndex repairs drifted index size and drops phantom keys
        index = cache.readIndex();
        index[key1].sizeBytes = 1;
        index['f'.repeat(64)] = { canonicalTrackId: 'ghost', sizeBytes: 123 };
        cache.writeIndex(index);
        const rec = cache.reconcileIndex();
        assert.equal(rec.entryCount, 1);
        assert.ok(rec.droppedKeys.includes('f'.repeat(64)));
        assert.equal(cache.readIndex()[key1].sizeBytes, wav1.length * 2 + manifestBytes);

        // .part files and .tmp-* dirs purge
        fs.writeFileSync(path.join(cacheRoot, 'orphan.wav.part'), 'partial');
        fs.mkdirSync(path.join(cacheRoot, '.tmp-stale-dir'));
        fs.writeFileSync(path.join(cacheRoot, '.tmp-stale-dir', 'partial.wav'), 'x');
        const purged = purgeIncompletePartFiles(cacheRoot);
        assert.equal(purged, 2);

        // Unmark active allows deletion
        cache.unmarkActive(key1);
        const delNow = cache.deleteAll();
        assert.equal(delNow.deletedCount, 1);
        assert.equal(delNow.skippedActiveCount, 0);
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});

test('StemIPC: fail-closed start, download/import gates, exact modelId lookup, and double-register safety', async () => {
    const modelsDir = makeTempDir('eclipse-ipc-models-');
    const cacheRoot = makeTempDir('eclipse-ipc-cache-');
    try {
        // Place fake blocked model file on disk
        fs.writeFileSync(path.join(modelsDir, 'UVR-MDX-NET-Voc_FT.onnx'), 'fake-onnx-bytes');
        const userFixture = createUserModelFixture(modelsDir);

        const modelManager = new ModelManager({ modelsDir, platform: 'linux', arch: 'x64', cpuCount: 4 });
        const cacheManager = new StemCacheManager({ cacheRoot });
        const ipcMain = createMockIpcMain();
        const protocol = createMockProtocol();

        let dialogCalls = 0;
        let dialogResponse = { canceled: true, filePaths: [] };
        let importArgs = null;
        modelManager.inspectAndImportUserModel = async (pickedPath, opts) => {
            importArgs = { pickedPath, opts };
            return { ok: true, model: userFixture.model };
        };

        const dialog = {
            showOpenDialog: async () => {
                dialogCalls += 1;
                return dialogResponse;
            },
        };

        const reg1 = registerStemIpc({ ipcMain, protocol, dialog, modelManager, cacheManager });
        assert.equal(reg1.stemProtocolRegistered, true);

        // Double-register must succeed safely without throwing
        const reg2 = registerStemIpc({ ipcMain, protocol, dialog, modelManager, cacheManager });
        assert.equal(reg2.stemProtocolRegistered, true);
        assert.deepEqual(reg2.channels, STEM_IPC_CHANNELS);

        // Fail-closed separation:start on BLOCKED model even when file exists on disk
        const startBlocked = await ipcMain.invoke('separation:start', 'track_1', 'uvr-mdx-net-voc-ft', {});
        assert.equal(startBlocked.accepted, false);
        assert.equal(startBlocked.code, 'MODEL_BLOCKED');

        // download-model blocked for both BLOCKED and USER_VERIFIED
        const dlBlocked = await ipcMain.invoke('separation:download-model', 'uvr-mdx-net-voc-ft');
        assert.equal(dlBlocked.allowed, false);
        assert.equal(dlBlocked.code, 'MODEL_BLOCKED');

        const dlUser = await ipcMain.invoke('separation:download-model', userFixture.model.id);
        assert.equal(dlUser.allowed, false);
        assert.equal(dlUser.code, 'USER_MODEL_LOCAL_ONLY');

        // import-model rejects raw renderer paths
        for (const key of ['path', 'filePath', 'sourcePath']) {
            const res = await ipcMain.invoke('separation:import-model', {
                acknowledgedLicense: true,
                [key]: '/tmp/evil.onnx',
            });
            assert.equal(res.ok, false);
            assert.equal(res.code, 'PATH_NOT_ALLOWED');
        }
        assert.equal(dialogCalls, 0);

        // import-model requires acknowledgedLicense: true
        const noAck = await ipcMain.invoke('separation:import-model', { acknowledgedLicense: false });
        assert.equal(noAck.ok, false);
        assert.equal(noAck.code, 'LICENSE_NOT_ACKNOWLEDGED');
        assert.equal(dialogCalls, 0);

        // import-model opens native dialog and forwards picked path
        dialogResponse = { canceled: true, filePaths: [] };
        const cancelled = await ipcMain.invoke('separation:import-model', { acknowledgedLicense: true });
        assert.equal(cancelled.cancelled, true);
        assert.equal(dialogCalls, 1);

        dialogResponse = { canceled: false, filePaths: ['/safe/picker/model.onnx'] };
        const imported = await ipcMain.invoke('separation:import-model', {
            acknowledgedLicense: true,
            label: 'Picked Model',
            spec: { nFft: 256 },
        });
        assert.equal(imported.ok, true);
        assert.equal(dialogCalls, 2);
        assert.equal(importArgs.pickedPath, '/safe/picker/model.onnx');
        assert.equal(importArgs.opts.acknowledgedLicense, true);

        // get-stem-files requires exact modelId match and reports actual sampleRate/durationSec/activeProvider
        const wav48 = createValidWavBuffer({ sampleRate: 48000, pcmData: Buffer.alloc(96, 3) });
        const cacheKey = computeCompositeCacheKey({
            canonicalTrackId: 'track_meta',
            sourceFingerprint: 'fp_meta',
            modelArtifactId: userFixture.model.id,
            modelVersion: userFixture.model.version,
        });
        cacheManager.commitStems({
            cacheKey,
            canonicalTrackId: 'track_meta',
            sourceFingerprint: 'fp_meta',
            modelArtifactId: userFixture.model.id,
            modelVersion: userFixture.model.version,
            executionProvider: 'dml',
            sampleRate: 48000,
            durationSec: 12.34,
            vocalsBuffer: wav48,
            instrumentalBuffer: wav48,
        });

        const wrongModel = await ipcMain.invoke('separation:get-stem-files', {
            trackId: 'track_meta',
            modelId: 'other-model-id',
        });
        assert.equal(wrongModel, null);

        const rightModel = await ipcMain.invoke('separation:get-stem-files', {
            trackId: 'track_meta',
            modelId: userFixture.model.id,
        });
        assert.ok(rightModel);
        assert.equal(rightModel.modelId, userFixture.model.id);
        assert.equal(rightModel.sampleRate, 48000);
        assert.equal(rightModel.durationSec, 12.34);
        assert.equal(rightModel.activeProvider, 'dml');
        assert.equal(rightModel.stems.vocals, `eclipse-stem://${cacheKey}/vocals.wav`);

        // dispose cleans up handlers and protocol
        reg2.dispose();
        assert.equal(ipcMain.handlers.size, 0);
        assert.equal(protocol.handlers.size, 0);
    } finally {
        fs.rmSync(modelsDir, { recursive: true, force: true });
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});

test('preload.js <-> stem-ipc.js contract parity', () => {
    const preloadPath = path.join(__dirname, '..', 'src', 'main', 'preload.js');
    const preloadSrc = fs.readFileSync(preloadPath, 'utf8');

    let exposedApi = null;
    const invoked = [];
    const listeners = new Map();
    const removed = [];

    const mockElectron = {
        contextBridge: {
            exposeInMainWorld(name, api) {
                if (name === 'electronAPI') exposedApi = api;
            },
        },
        ipcRenderer: {
            invoke(channel, ...args) {
                invoked.push({ channel, args });
                return Promise.resolve(null);
            },
            send() {},
            sendSync() { return ''; },
            on(channel, fn) {
                if (!listeners.has(channel)) listeners.set(channel, new Set());
                listeners.get(channel).add(fn);
            },
            removeListener(channel, fn) {
                removed.push(channel);
                listeners.get(channel)?.delete(fn);
            },
        },
        webFrame: { setZoomFactor() {}, getZoomFactor() { return 1; }, clearCache() {} },
    };

    const sandbox = {
        require: (mod) => {
            if (mod === 'electron') return mockElectron;
            throw new Error(`Unexpected require in preload: ${mod}`);
        },
        process: { argv: [], platform: process.platform },
    };
    vm.runInNewContext(preloadSrc, sandbox, { filename: preloadPath });

    assert.ok(exposedApi && exposedApi.separation, 'electronAPI.separation must be exposed');
    const sep = exposedApi.separation;

    for (const method of [
        'getCapabilities',
        'getModels',
        'getCacheStats',
        'getInitStatus',
        'importModel',
        'downloadModel',
        'getStatus',
        'start',
        'cancel',
        'getStemFiles',
        'setActiveMode',
        'deleteCache',
        'onProgress',
    ]) {
        assert.equal(typeof sep[method], 'function', `Missing separation.${method} in preload.js`);
    }

    sep.getCapabilities();
    sep.getModels();
    sep.getCacheStats();
    sep.getInitStatus();
    sep.importModel({ acknowledgedLicense: true });
    sep.downloadModel('uvr-mdx-net-voc-ft');
    sep.getStatus('track_1');
    sep.start('track_1', 'uvr-mdx-net-voc-ft', { preferCpu: true });
    sep.cancel({ jobId: 'stem_12345678' });
    sep.getStemFiles({ trackId: 'track_1', modelId: 'm1' });
    sep.setActiveMode('track_1', 'vocals', { vocals: 1, instrumental: 0 });
    sep.deleteCache({ all: true });

    const ipcChannelSet = new Set(STEM_IPC_CHANNELS);
    for (const call of invoked) {
        assert.ok(ipcChannelSet.has(call.channel), `preload invokes unregistered channel: ${call.channel}`);
    }
    assert.equal(new Set(invoked.map((c) => c.channel)).size, STEM_IPC_CHANNELS.length);

    // onProgress must return a working unsubscribe function
    const received = [];
    const unsubscribe = sep.onProgress((payload) => received.push(payload));
    assert.equal(typeof unsubscribe, 'function');
    const progSet = listeners.get('separation:progress');
    assert.equal(progSet.size, 1);
    for (const fn of progSet) fn({}, { stage: 'separating', progress: 0.5 });
    assert.deepEqual(received, [{ stage: 'separating', progress: 0.5 }]);
    unsubscribe();
    assert.equal(progSet.size, 0);
    assert.ok(removed.includes('separation:progress'));
});

test('ModelManager: BLOCKED never allows inference even if file exists on disk', () => {
    const modelsDir = makeTempDir('eclipse-model-blocked-');
    try {
        fs.writeFileSync(path.join(modelsDir, 'UVR-MDX-NET-Voc_FT.onnx'), 'fake-onnx-bytes');

        const mgr = new ModelManager({ modelsDir, platform: 'win32', arch: 'x64', cpuCount: 8 });
        const caps = mgr.getCapabilities();
        const modelCap = caps.models.find((m) => m.id === 'uvr-mdx-net-voc-ft');

        assert.equal(modelCap.installed, true);
        assert.equal(modelCap.verified, false);
        assert.equal(modelCap.ready, false);

        const gate = mgr.checkInferenceGate('uvr-mdx-net-voc-ft');
        assert.equal(gate.allowed, false);
        assert.match(gate.reason, /BLOCKED/);

        assert.equal(isModelVerified(mgr.getModel('uvr-mdx-net-voc-ft')), false);
        assert.equal(isInferenceAllowed(mgr.getModel('uvr-mdx-net-voc-ft'), { installed: true }).allowed, false);
    } finally {
        fs.rmSync(modelsDir, { recursive: true, force: true });
    }
});

test('RIFF/WAVE parser: accepts non-44-byte headers & chunk alignment, rejects malformed/truncated WAVs', () => {
    const non44Wav = createValidWavBuffer({
        extraChunks: [{ id: 'JUNK', data: Buffer.from('abc') }], // 3 bytes + 1 pad byte
        pcmData: Buffer.from('12345678'),
    });
    assert.ok(non44Wav.length > 44);
    const parsed = parseWav(non44Wav);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.sampleRate, 44100);
    assert.equal(parsed.channels, 2);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(parsed.dataSize, 8);
    assert.deepEqual(parsed.chunks.map((c) => c.id), ['fmt ', 'JUNK', 'data']);

    assert.throws(() => parseWav(Buffer.from('NOT_RIFF_1234')), /RIFF/);
    assert.throws(() => parseWav(non44Wav.subarray(0, 10)), /truncated/i);
    assert.throws(() => parseWav(non44Wav.subarray(0, non44Wav.length - 4)), /truncated/i);
    assert.throws(
        () => parseWav(createValidWavBuffer({ pcmData: Buffer.from('vocals') })),
        /blockAlign/i
    );

    const cacheRoot = makeTempDir('eclipse-wav-reject-');
    try {
        const cache = new StemCacheManager({ cacheRoot });
        const cacheKey = computeCompositeCacheKey({
            canonicalTrackId: 'bad_wav',
            sourceFingerprint: 'fp',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
        });
        assert.throws(() => {
            cache.commitStems({
                cacheKey,
                canonicalTrackId: 'bad_wav',
                sourceFingerprint: 'fp',
                modelArtifactId: 'm1',
                modelVersion: '1.0.0',
                vocalsBuffer: Buffer.from('corrupt-wav-data'),
                instrumentalBuffer: non44Wav,
            });
        }, /RIFF/);
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});

test('P0 #2: server.js resolveContainedRegularFile runs lstat symlink check before realpath', async () => {
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'server.js'), 'utf8').replace(/\r\n/g, '\n');
    const startIdx = serverSrc.indexOf('async function resolveContainedRegularFile(');
    assert.ok(startIdx >= 0, 'resolveContainedRegularFile must exist in server.js');
    const endIdx = serverSrc.indexOf('\n}\n', startIdx);
    assert.ok(endIdx > startIdx, 'Could not slice resolveContainedRegularFile');
    const fnSrc = serverSrc.slice(startIdx, endIdx + 2);

    const callOrder = [];
    const wrappedFs = {
        promises: {
            realpath: async (p) => {
                callOrder.push(['realpath', p]);
                return fs.promises.realpath(p);
            },
            lstat: async (p) => {
                callOrder.push(['lstat', p]);
                return fs.promises.lstat(p);
            },
            stat: async (p) => fs.promises.stat(p),
        },
    };
    const sandbox = { fs: wrappedFs, path };
    const resolveContainedRegularFile = vm.runInNewContext(`(${fnSrc})`, sandbox);

    const rootDir = makeTempDir('eclipse-p02-root-');
    try {
        const realFile = path.join(rootDir, 'track.wav');
        fs.writeFileSync(realFile, 'audio');
        const resolved = await resolveContainedRegularFile(realFile, rootDir);
        assert.equal(resolved, await fs.promises.realpath(realFile));

        const lstatIdx = callOrder.findIndex(([op, p]) => op === 'lstat' && p === path.resolve(realFile));
        const realIdx = callOrder.findIndex(([op, p]) => op === 'realpath' && p === path.resolve(realFile));
        assert.ok(lstatIdx >= 0 && realIdx > lstatIdx, 'lstat must run on candidate before realpath');

        const linkInside = path.join(rootDir, 'link.wav');
        const subDir = path.join(rootDir, 'sub');
        fs.mkdirSync(subDir);
        const linkDir = path.join(rootDir, 'sublink');
        try {
            fs.symlinkSync(realFile, linkInside);
            callOrder.length = 0;
            const resFileLink = await resolveContainedRegularFile(linkInside, rootDir);
            assert.equal(resFileLink, null);
            assert.equal(
                callOrder.some(([op, p]) => op === 'realpath' && p === path.resolve(linkInside)),
                false,
                'realpath must not be called on symlinked candidate'
            );

            fs.symlinkSync(subDir, linkDir, 'dir');
            const subFile = path.join(subDir, 'nested.wav');
            fs.writeFileSync(subFile, 'nested');
            const resDirLink = await resolveContainedRegularFile(path.join(linkDir, 'nested.wav'), rootDir);
            assert.equal(resDirLink, null);
        } catch (err) {
            if (err.code !== 'EPERM') throw err;
        }
    } finally {
        fs.rmSync(rootDir, { recursive: true, force: true });
    }
});

test('P0 #3: separation:set-active-mode rejects cacheKey missing from index or belonging to another track', async () => {
    const modelsDir = makeTempDir('eclipse-p03-models-');
    const cacheRoot = makeTempDir('eclipse-p03-cache-');
    try {
        const modelManager = new ModelManager({ modelsDir, platform: 'linux', arch: 'x64', cpuCount: 4 });
        const cacheManager = new StemCacheManager({ cacheRoot });
        const ipcMain = createMockIpcMain();
        const protocol = createMockProtocol();
        const reg = registerStemIpc({ ipcMain, protocol, modelManager, cacheManager });

        const keyA = computeCompositeCacheKey({
            canonicalTrackId: 'track_a',
            sourceFingerprint: 'fp_a',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
        });
        const wav = createValidWavBuffer({ pcmData: Buffer.alloc(16, 4) });
        cacheManager.commitStems({
            cacheKey: keyA,
            canonicalTrackId: 'track_a',
            sourceFingerprint: 'fp_a',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: wav,
            instrumentalBuffer: wav,
        });

        await assert.rejects(
            () => ipcMain.invoke('separation:set-active-mode', {
                trackId: 'track_b',
                mode: 'vocals',
                cacheKey: keyA,
            }),
            /does not belong to track/i
        );
        assert.equal(cacheManager.activeCacheKeys.has(keyA), false);

        const missingKey = 'a'.repeat(64);
        await assert.rejects(
            () => ipcMain.invoke('separation:set-active-mode', {
                trackId: 'track_a',
                mode: 'vocals',
                cacheKey: missingKey,
            }),
            /not found|does not belong to track/i
        );
        assert.equal(cacheManager.activeCacheKeys.has(missingKey), false);

        const ok = await ipcMain.invoke('separation:set-active-mode', {
            trackId: 'track_a',
            mode: 'vocals',
            cacheKey: keyA,
        });
        assert.equal(ok.ok, true);
        assert.equal(ok.cacheKey, keyA);
        assert.equal(cacheManager.activeCacheKeys.has(keyA), true);

        reg.clearAllActivePins();
        assert.equal(cacheManager.activeCacheKeys.has(keyA), false);
        reg.dispose();
    } finally {
        fs.rmSync(modelsDir, { recursive: true, force: true });
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});

test('P0 #4 & P0 #5: attachWorkerPort returns WORKER_BUSY on concurrent start and skipIndexUpdate defers index.json to Main', async () => {
    const cacheRoot = makeTempDir('eclipse-p04-cache-');
    const workDir = makeTempDir('eclipse-p04-input-');
    try {
        const inputPath = path.join(workDir, 'input.wav');
        const wav = createValidWavBuffer({ pcmData: Buffer.alloc(32, 7) });
        fs.writeFileSync(inputPath, wav);

        const messages = [];
        const listeners = new Set();
        const port = {
            on(ev, fn) { if (ev === 'message') listeners.add(fn); },
            off(ev, fn) { if (ev === 'message') listeners.delete(fn); },
            postMessage(payload) { messages.push(payload); },
        };
        const dispatch = (data) => {
            for (const fn of [...listeners]) fn(data);
        };

        let releaseJob1;
        let job1Started;
        const startedPromise = new Promise((resolve) => { job1Started = resolve; });
        const blockPromise = new Promise((resolve) => { releaseJob1 = resolve; });

        const attached = attachWorkerPort(port, {
            inferFn: async () => {
                job1Started();
                await blockPromise;
                return {
                    sampleRate: 44100,
                    channels: 2,
                    durationSec: 1.5,
                    vocalsBuffer: wav,
                    instrumentalBuffer: wav,
                    activeProvider: 'cpu',
                };
            },
        });

        dispatch({ type: 'init', cacheDir: cacheRoot, skipIndexUpdate: true });
        await new Promise((r) => setImmediate(r));
        assert.equal(messages[0].type, 'ready');

        const job1 = {
            type: 'start',
            jobId: 'job-1',
            trackId: 'trk_1',
            inputPath,
            sourceFingerprint: 'fp_1',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
        };
        dispatch(job1);
        await startedPromise;

        // Duplicate jobId and concurrent second job while job-1 is running
        dispatch({ ...job1 });
        dispatch({
            ...job1,
            jobId: 'job-2',
            trackId: 'trk_2',
        });
        await new Promise((r) => setImmediate(r));

        const dupErr = messages.find((m) => m.type === 'error' && m.code === 'DUPLICATE_JOB_ID');
        const busyErr = messages.find((m) => m.type === 'error' && m.code === 'WORKER_BUSY' && m.jobId === 'job-2');
        assert.ok(dupErr, 'Expected DUPLICATE_JOB_ID for duplicate active job');
        assert.ok(busyErr, 'Expected WORKER_BUSY for concurrent start');

        releaseJob1();
        await new Promise((resolve) => {
            const tick = () => {
                if (messages.some((m) => m.type === 'complete' && m.jobId === 'job-1')) resolve();
                else setTimeout(tick, 5);
            };
            tick();
        });

        const completeMsg = messages.find((m) => m.type === 'complete' && m.jobId === 'job-1');
        assert.ok(completeMsg);
        assert.ok(completeMsg.entrySizeBytes > 0);
        assert.equal(completeMsg.entrySizeBytes, completeMsg.manifest.sizeBytes.total);

        // P0 #5: worker committed files on disk without mutating index.json
        const mainCache = new StemCacheManager({ cacheRoot });
        assert.equal(
            mainCache.readIndex()[completeMsg.cacheKey],
            undefined,
            'skipIndexUpdate: true must leave index.json untouched on worker commit'
        );
        assert.equal(fs.existsSync(path.join(cacheRoot, completeMsg.cacheKey, 'manifest.json')), true);

        mainCache.recordCommittedEntry(completeMsg.manifest, completeMsg.entrySizeBytes);
        const recorded = mainCache.readIndex()[completeMsg.cacheKey];
        assert.ok(recorded, 'recordCommittedEntry must add worker-committed entry to index.json');
        assert.equal(recorded.sizeBytes, completeMsg.entrySizeBytes);
        assert.equal(recorded.canonicalTrackId, 'trk_1');

        dispatch({ type: 'shutdown' });
        await new Promise((r) => setImmediate(r));
        attached.detach();
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
        fs.rmSync(workDir, { recursive: true, force: true });
    }
});

test('P0 #6: BYOM validateOrtTensorMetadata rejects rank-2, float16, and wrong dimF/dimT', async () => {
    const modelsDir = makeTempDir('eclipse-p06-models-');
    const sourceDir = makeTempDir('eclipse-p06-src-');
    try {
        const sourcePath = path.join(sourceDir, 'candidate.onnx');
        fs.writeFileSync(sourcePath, Buffer.from('onnx-bytes-fixture'));
        const spec = {
            nFft: 256,
            hopLength: 64,
            dimF: 128,
            dimT: 64,
            sampleRate: 44100,
            compensate: 1.0,
            overlap: 0.25,
            inputName: 'input',
            outputName: 'output',
            primaryStem: 'vocals',
        };

        const runImport = async (inputMeta, outputMeta) => {
            const mgr = new ModelManager({
                modelsDir,
                platform: 'linux',
                arch: 'x64',
                cpuCount: 4,
                ortLoader: () => ({
                    InferenceSession: {
                        create: async () => ({
                            inputNames: ['input'],
                            outputNames: ['output'],
                            inputMetadata: { input: inputMeta },
                            outputMetadata: { output: outputMeta },
                            release: async () => {},
                        }),
                    },
                    Tensor: function Tensor() {},
                }),
            });
            return mgr.inspectAndImportUserModel(sourcePath, { acknowledgedLicense: true, spec });
        };

        const validMeta = { isTensor: true, type: 'float32', shape: ['batch', 4, 128, 64] };

        const rank2 = await runImport({ isTensor: true, type: 'float32', shape: [1, 4] }, validMeta);
        assert.equal(rank2.ok, false);
        assert.equal(rank2.code, 'INPUT_RANK_MISMATCH');

        const fp16 = await runImport({ isTensor: true, type: 'float16', shape: [1, 4, 128, 64] }, validMeta);
        assert.equal(fp16.ok, false);
        assert.equal(fp16.code, 'INPUT_DTYPE_MISMATCH');

        const badDimF = await runImport({ isTensor: true, type: 'float32', shape: [1, 4, 64, 64] }, validMeta);
        assert.equal(badDimF.ok, false);
        assert.equal(badDimF.code, 'INPUT_SHAPE_MISMATCH');

        const badOutDimT = await runImport(validMeta, { isTensor: true, type: 'float32', shape: [1, 4, 128, 32] });
        assert.equal(badOutDimT.ok, false);
        assert.equal(badOutDimT.code, 'OUTPUT_SHAPE_MISMATCH');

        assert.deepEqual(
            fs.existsSync(modelsDir) ? fs.readdirSync(modelsDir) : [],
            [],
            'Rejected imports must leave no orphan .onnx or .part files'
        );

        const ok = await runImport(validMeta, validMeta);
        assert.equal(ok.ok, true);
    } finally {
        fs.rmSync(modelsDir, { recursive: true, force: true });
        fs.rmSync(sourceDir, { recursive: true, force: true });
    }
});

test('afterPack pruneOnnxRuntimeBinaries keeps only target platform/arch and removes unsupported bin/napi-v6', async () => {
    const populateTree = (resourcesDir) => {
        const napiDir = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');
        for (const rel of ['win32/x64', 'win32/arm64', 'darwin/x64', 'darwin/arm64', 'linux/x64', 'linux/arm64']) {
            const dir = path.join(napiDir, rel);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'ort.node'), 'stub');
        }
        return napiDir;
    };

    const tempRoot = makeTempDir('eclipse-afterpack-');
    try {
        // win32/x64 keeps only win32/x64
        const winX64Out = path.join(tempRoot, 'win-x64');
        const winX64Napi = populateTree(path.join(winX64Out, 'resources'));
        await afterPack({ electronPlatformName: 'win32', arch: 1, appOutDir: winX64Out, packager: { appInfo: { productFilename: 'Eclipse' } } });
        assert.equal(fs.existsSync(path.join(winX64Napi, 'win32', 'x64', 'ort.node')), true);
        assert.equal(fs.existsSync(path.join(winX64Napi, 'win32', 'arm64')), false);
        assert.equal(fs.existsSync(path.join(winX64Napi, 'darwin')), false);
        assert.equal(fs.existsSync(path.join(winX64Napi, 'linux')), false);

        // win32/ia32 deletes entire bin/napi-v6
        const winIa32Out = path.join(tempRoot, 'win-ia32');
        const winIa32Napi = populateTree(path.join(winIa32Out, 'resources'));
        await afterPack({ electronPlatformName: 'win32', arch: 0, appOutDir: winIa32Out, packager: { appInfo: { productFilename: 'Eclipse' } } });
        assert.equal(fs.existsSync(winIa32Napi), false);

        // darwin/arm64 keeps only darwin/arm64 inside .app/Contents/Resources
        const macArmOut = path.join(tempRoot, 'darwin-arm64');
        const macArmNapi = populateTree(path.join(macArmOut, 'Eclipse.app', 'Contents', 'Resources'));
        await afterPack({ electronPlatformName: 'darwin', arch: 3, appOutDir: macArmOut, packager: { appInfo: { productFilename: 'Eclipse' } } });
        assert.equal(fs.existsSync(path.join(macArmNapi, 'darwin', 'arm64', 'ort.node')), true);
        assert.equal(fs.existsSync(path.join(macArmNapi, 'darwin', 'x64')), false);
        assert.equal(fs.existsSync(path.join(macArmNapi, 'win32')), false);

        // darwin/x64 deletes entire bin/napi-v6
        const macX64Out = path.join(tempRoot, 'darwin-x64');
        const macX64Napi = populateTree(path.join(macX64Out, 'Eclipse.app', 'Contents', 'Resources'));
        await afterPack({ electronPlatformName: 'darwin', arch: 1, appOutDir: macX64Out, packager: { appInfo: { productFilename: 'Eclipse' } } });
        assert.equal(fs.existsSync(macX64Napi), false);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
