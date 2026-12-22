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
    parseWav,
} = require('../src/server/stem-worker');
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
    assert.equal(ia32Caps.reason, '64-bit OS required');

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
            vocalsBuffer: createValidWavBuffer({ pcmData: Buffer.from('vocals') }),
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
        const cache = new StemCacheManager({ cacheRoot, maxCacheBytes: 25 });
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

        // Mark key1 active so it is protected from LRU eviction, deleteByTrackId, and deleteAll
        cache.markActive(key1);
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
    assert.throws(() => parseWav(non44Wav.subarray(0, 10)), /truncated/);
    assert.throws(() => parseWav(non44Wav.subarray(0, non44Wav.length - 4)), /truncated/);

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
                vocalsBuffer: Buffer.from('corrupt-wav'),
                instrumentalBuffer: non44Wav,
            });
        }, /RIFF/);
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});
