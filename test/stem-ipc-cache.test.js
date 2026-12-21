// test/stem-ipc-cache.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    DEFAULT_MODEL_MANIFEST,
    ModelManager,
    validateManifest,
    isDownloadAllowed,
} = require('../src/main/model-manager');
const {
    computeCompositeCacheKey,
    purgeIncompletePartFiles,
    StemCacheManager,
} = require('../src/server/stem-worker');
const {
    validateTrackId,
    validateStartOptions,
    handleStemProtocolRequest,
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

test('ModelManager: UVR-MDX-NET-Voc_FT download is BLOCKED and manifest validates', () => {
    const validation = validateManifest(DEFAULT_MODEL_MANIFEST);
    assert.equal(validation.valid, true);

    const mgr = new ModelManager({ platform: 'win32', arch: 'x64', cpuCount: 8 });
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

test('IPC validation: rejects arbitrary paths, URLs, and unknown options', () => {
    assert.equal(validateTrackId('ytm_abc-123'), 'ytm_abc-123');
    assert.throws(() => validateTrackId('../etc/passwd'));
    assert.throws(() => validateTrackId('https://evil.example/a.wav'));

    assert.deepEqual(validateStartOptions({ preferCpu: true }), { preferCpu: true });
    assert.throws(() => validateStartOptions({ inputPath: 'C:\\secret.wav' }));
    assert.throws(() => validateStartOptions({ cookies: 'SAPISID=123' }));
});

test('eclipse-stem:// protocol: HTTP 200, 206, and 416 Range handling', async () => {
    const cacheRoot = makeTempDir('eclipse-stem-range-');
    try {
        const cache = new StemCacheManager({ cacheRoot });
        const cacheKey = computeCompositeCacheKey({
            canonicalTrackId: 'track_1',
            sourceFingerprint: 'fp_1',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
        });
        const payload = Buffer.from('0123456789abcdef');
        cache.commitStems({
            cacheKey,
            canonicalTrackId: 'track_1',
            sourceFingerprint: 'fp_1',
            modelArtifactId: 'uvr-mdx-net-voc-ft',
            modelVersion: '1.0.0',
            vocalsBuffer: payload,
            instrumentalBuffer: payload,
        });

        // 200 OK
        const res200 = handleStemProtocolRequest(
            { url: `eclipse-stem://${cacheKey}/vocals.wav` },
            { cacheRoot }
        );
        assert.equal(res200.status, 200);
        assert.equal(res200.headers['Content-Length'], '16');
        assert.equal(res200.headers['Accept-Ranges'], 'bytes');
        assert.deepEqual(await readStreamToBuffer(res200.body), payload);

        // 206 Partial Content
        const res206 = handleStemProtocolRequest(
            { url: `eclipse-stem://${cacheKey}/vocals.wav`, headers: { range: 'bytes=4-7' } },
            { cacheRoot }
        );
        assert.equal(res206.status, 206);
        assert.equal(res206.headers['Content-Range'], 'bytes 4-7/16');
        assert.equal(res206.headers['Content-Length'], '4');
        assert.equal((await readStreamToBuffer(res206.body)).toString(), '4567');

        // 416 Range Not Satisfiable
        const res416 = handleStemProtocolRequest(
            { url: `eclipse-stem://${cacheKey}/vocals.wav`, headers: { range: 'bytes=99-120' } },
            { cacheRoot }
        );
        assert.equal(res416.status, 416);
        assert.equal(res416.headers['Content-Range'], 'bytes */16');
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
            vocalsBuffer: Buffer.from('vocals'),
            instrumentalBuffer: Buffer.from('inst'),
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

test('StemCacheManager: LRU eviction protects active stems and purges .part files', () => {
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

        // Mark key1 active so it is protected from LRU eviction
        cache.markActive(key1);
        cache.commitStems({
            cacheKey: key1,
            canonicalTrackId: 't1',
            sourceFingerprint: 'f1',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: Buffer.alloc(10, 1),
            instrumentalBuffer: Buffer.alloc(10, 1),
        });

        cache.commitStems({
            cacheKey: key2,
            canonicalTrackId: 't2',
            sourceFingerprint: 'f2',
            modelArtifactId: 'm1',
            modelVersion: '1.0.0',
            vocalsBuffer: Buffer.alloc(10, 2),
            instrumentalBuffer: Buffer.alloc(10, 2),
        });

        const index = cache.readIndex();
        assert.ok(index[key1], 'Active stem key1 must be protected from eviction');
        assert.equal(index[key2], undefined, 'Inactive key2 should be evicted');

        // .part purge
        fs.writeFileSync(path.join(cacheRoot, 'orphan.wav.part'), 'partial');
        const purged = purgeIncompletePartFiles(cacheRoot);
        assert.equal(purged, 1);
    } finally {
        fs.rmSync(cacheRoot, { recursive: true, force: true });
    }
});
