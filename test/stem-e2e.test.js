// test/stem-e2e.test.js
// Real connected end-to-end stem separation pipeline test with zero mocked inference.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ModelManager } = require('../src/main/model-manager');
const { StemSourceResolver } = require('../src/main/stem-source-resolver');
const { StemJobManager } = require('../src/main/stem-job-manager');
const { handleStemProtocolRequest } = require('../src/main/stem-ipc');
const { StemCacheManager, computeCompositeCacheKey } = require('../src/server/stem-worker');
const { readWavPcm, encodeWavPcm16 } = require('../src/server/mdx-stft');
const { StemMixer, STEM_MODES } = require('../src/renderer/audio/stem-mixer');
const { resolveBinary } = require('../src/shared/platform');

const SYNTH_SPEC = Object.freeze({
    sampleRate: 44100,
    nFft: 256,
    hopLength: 64,
    dimF: 128,
    dimT: 64,
    compensate: 1.0,
    overlap: 0.25,
    inputName: 'input',
    outputName: 'output',
    primaryStem: 'vocals',
});

// Minimal protobuf wire encoder for an original 1-node ONNX Mul model: output = input * 0.5
function encodeVarint(value) {
    let v = BigInt(value);
    const bytes = [];
    while (v >= 0x80n) {
        bytes.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
    }
    bytes.push(Number(v));
    return Buffer.from(bytes);
}

function pbTag(fieldNumber, wireType) {
    return encodeVarint((fieldNumber << 3) | wireType);
}

function pbVarint(fieldNumber, value) {
    return Buffer.concat([pbTag(fieldNumber, 0), encodeVarint(value)]);
}

function pbBytes(fieldNumber, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    return Buffer.concat([pbTag(fieldNumber, 2), encodeVarint(buf.length), buf]);
}

function buildTensorTypeValueInfo(name, dims, elemType = 1 /* FLOAT */) {
    const dimMsgs = dims.map((d) => pbBytes(1, pbVarint(1, d)));
    const tensorShape = Buffer.concat(dimMsgs);
    const tensorType = Buffer.concat([pbVarint(1, elemType), pbBytes(2, tensorShape)]);
    const typeProto = pbBytes(1, tensorType);
    return pbBytes(1, name).length
        ? Buffer.concat([pbBytes(1, name), pbBytes(2, typeProto)])
        : typeProto;
}

function buildScalarFloatInitializer(name, value) {
    const rawData = Buffer.alloc(4);
    rawData.writeFloatLE(value, 0);
    // TensorProto: data_type=2 (FLOAT=1), name=8, raw_data=9 (no dims -> scalar)
    return Buffer.concat([
        pbVarint(2, 1),
        pbBytes(8, name),
        pbBytes(9, rawData),
    ]);
}

function buildSyntheticMulOnnxModel({ dimF = 128, dimT = 64, scale = 0.5 } = {}) {
    const dims = [1, 4, dimF, dimT];
    // NodeProto: input=1, output=2, name=3, op_type=4
    const mulNode = Buffer.concat([
        pbBytes(1, 'input'),
        pbBytes(1, 'scale'),
        pbBytes(2, 'output'),
        pbBytes(3, 'mul_half'),
        pbBytes(4, 'Mul'),
    ]);
    // GraphProto: node=1, name=2, initializer=5, input=11, output=12
    const graph = Buffer.concat([
        pbBytes(1, mulNode),
        pbBytes(2, 'synthetic_half_scale'),
        pbBytes(5, buildScalarFloatInitializer('scale', scale)),
        pbBytes(11, buildTensorTypeValueInfo('input', dims, 1)),
        pbBytes(12, buildTensorTypeValueInfo('output', dims, 1)),
    ]);
    // OperatorSetIdProto: domain=1 (''), version=2 (13)
    const opset = pbVarint(2, 13);
    // ModelProto: ir_version=1 (7), graph=7, opset_import=8
    return Buffer.concat([
        pbVarint(1, 7),
        pbBytes(7, graph),
        pbBytes(8, opset),
    ]);
}

function buildSyntheticStereoWav({ durationSec = 0.5, sampleRate = 44100, leftHz = 440, rightHz = 660 } = {}) {
    const numFrames = Math.round(durationSec * sampleRate);
    const left = new Float32Array(numFrames);
    const right = new Float32Array(numFrames);
    const amp = 0.4;
    for (let i = 0; i < numFrames; i += 1) {
        const t = i / sampleRate;
        left[i] = amp * Math.sin(2 * Math.PI * leftHz * t);
        right[i] = amp * Math.sin(2 * Math.PI * rightHz * t);
    }
    return { buffer: encodeWavPcm16([left, right], sampleRate), left, right, numFrames, sampleRate };
}

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readStreamToBuffer(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

function computeRms(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) {
        sum += samples[i] * samples[i];
    }
    return Math.sqrt(sum / Math.max(1, samples.length));
}

async function waitForDirEmpty(dirPath, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.readdirSync(dirPath).length === 0) return;
        await new Promise((r) => setTimeout(r, 15));
    }
}

function createForkAdapter(workerPath, onChildCreated) {
    const child = fork(workerPath, [], { silent: true, execArgv: [] });
    if (onChildCreated) onChildCreated(child);
    return {
        get pid() {
            return child.pid;
        },
        postMessage(msg) {
            if (child.connected) child.send(msg);
        },
        on(ev, fn) {
            child.on(ev, fn);
            return this;
        },
        once(ev, fn) {
            child.once(ev, fn);
            return this;
        },
        off(ev, fn) {
            child.off(ev, fn);
            return this;
        },
        kill(sig) {
            return child.kill(sig);
        },
    };
}

function waitForJobEvent(tracker, jobId, timeoutMs = 60000) {
    const existing = tracker.outcomes.get(jobId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            tracker.waiters.delete(jobId);
            reject(new Error(`Timed out waiting for terminal event on job ${jobId}`));
        }, timeoutMs);
        tracker.waiters.set(jobId, (outcome) => {
            clearTimeout(timer);
            resolve(outcome);
        });
    });
}

function createEventTracker() {
    const outcomes = new Map();
    const waiters = new Map();
    const progressEvents = [];
    const onEvent = (type, payload) => {
        if (type === 'progress' || type === 'stage') {
            progressEvents.push({ type, ...payload });
            return;
        }
        if (type === 'complete' || type === 'cancelled' || type === 'error') {
            const outcome = { type, ...payload };
            outcomes.set(payload.jobId, outcome);
            const w = waiters.get(payload.jobId);
            if (w) {
                waiters.delete(payload.jobId);
                w(outcome);
            }
        }
    };
    return { outcomes, waiters, progressEvents, onEvent };
}

function createMockMediaElement() {
    const listeners = new Map();
    let paused = true;
    return {
        currentTime: 0,
        playbackRate: 1,
        readyState: 3,
        volume: 1,
        muted: false,
        preservesPitch: true,
        webkitPreservesPitch: true,
        mozPreservesPitch: true,
        src: '',
        error: null,
        get paused() { return paused; },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
        load() {},
        removeAttribute(attr) { if (attr === 'src') this.src = ''; },
        play() { paused = false; return Promise.resolve(); },
        pause() { paused = true; },
    };
}

function createMockGainNode(initialValue = 0) {
    return {
        gain: {
            value: initialValue,
            cancelScheduledValues() {},
            setValueAtTime(v) { this.value = v; },
            linearRampToValueAtTime(v) { this.value = v; },
        },
    };
}

test('E2E bootstrap integrity: main.js resolves exact stem module paths with no stale requires', () => {
    const mainDir = path.join(__dirname, '..', 'src', 'main');
    const mainPath = path.join(mainDir, 'main.js');
    const mainSrc = fs.readFileSync(mainPath, 'utf8');

    const expectedRequires = [
        './model-manager',
        '../server/stem-worker',
        './stem-source-resolver',
        './stem-job-manager',
        './stem-ipc',
    ];
    for (const rel of expectedRequires) {
        assert.ok(mainSrc.includes(`require('${rel}')`), `main.js must require('${rel}')`);
        const resolved = require.resolve(rel, { paths: [mainDir] });
        assert.ok(fs.existsSync(resolved), `Resolved path must exist: ${resolved}`);
    }

    assert.ok(!mainSrc.includes('./stem-model-manager'), 'Stale require ./stem-model-manager found in main.js');
    assert.ok(!mainSrc.includes('./stem-cache'), 'Stale require ./stem-cache found in main.js');
});

test('E2E real source staging via ffmpeg', async (t) => {
    const ffmpegBin = resolveBinary('ffmpeg');
    if (!ffmpegBin) {
        t.skip('ffmpeg binary not available on host');
        return;
    }

    const workDir = makeTempDir('eclipse-stem-e2e-stage-');
    try {
        const sourceDir = path.join(workDir, 'sources');
        const stagingDir = path.join(workDir, 'staging');
        fs.mkdirSync(sourceDir, { recursive: true });
        const inputFile = path.join(sourceDir, 'tone.wav');
        const synth = buildSyntheticStereoWav({ durationSec: 0.5 });
        fs.writeFileSync(inputFile, synth.buffer);

        const resolver = new StemSourceResolver({
            stagingDir,
            allowedLocalRoots: [sourceDir],
            ffmpegPath: ffmpegBin,
            resolveLocalPathById: async (trackId) => (trackId === 'stage_trk' ? inputFile : null),
        });

        const staged = await resolver.resolveAndStage({
            jobId: 'stage_job_0001',
            trackId: 'stage_trk',
            targetSampleRate: 44100,
            targetChannels: 2,
        });

        assert.equal(staged.sampleRate, 44100);
        assert.equal(staged.channels, 2);
        assert.match(staged.sourceFingerprint, /^[a-f0-9]{64}$/);
        assert.ok(Math.abs(staged.durationSec - 0.5) < 0.02, `Unexpected staged duration: ${staged.durationSec}`);
        assert.equal(fs.existsSync(staged.stagedPath), true);

        const decoded = readWavPcm(staged.stagedPath);
        assert.equal(decoded.sampleRate, 44100);
        assert.equal(decoded.channels, 2);

        await staged.cleanup();
        assert.equal(fs.existsSync(staged.stagedPath), false);
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
});

test('E2E real BYOM import, tamper gates, child-process ONNX inference, cache v2, protocol Range/CORS, mixer handoff, cancel, and crash recovery', async () => {
    const workDir = makeTempDir('eclipse-stem-e2e-full-');
    const modelsDir = path.join(workDir, 'models');
    const cacheRoot = path.join(workDir, 'stem-cache');
    const sourceDir = path.join(workDir, 'sources');
    const stagingDir = path.join(workDir, 'staging');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    let jobManager = null;
    try {
        // Generate original synthetic ONNX Mul model (x * 0.5) & WAVs at runtime
        const onnxPath = path.join(workDir, 'synthetic-mul-half.onnx');
        const onnxBytes = buildSyntheticMulOnnxModel({ dimF: SYNTH_SPEC.dimF, dimT: SYNTH_SPEC.dimT, scale: 0.5 });
        fs.writeFileSync(onnxPath, onnxBytes);
        const expectedSha256 = crypto.createHash('sha256').update(onnxBytes).digest('hex');

        const shortWavPath = path.join(sourceDir, 'short.wav');
        const shortWav = buildSyntheticStereoWav({ durationSec: 0.5 });
        fs.writeFileSync(shortWavPath, shortWav.buffer);

        const longWavPath = path.join(sourceDir, 'long.wav');
        const longWav = buildSyntheticStereoWav({ durationSec: 2.5 });
        fs.writeFileSync(longWavPath, longWav.buffer);

        // 1. Real BYOM import & tamper gates via real onnxruntime-node
        const modelManager = new ModelManager({ modelsDir });

        // Default model remains BLOCKED even if a fake file exists on disk
        fs.writeFileSync(path.join(modelsDir, 'UVR-MDX-NET-Voc_FT.onnx'), 'fake-bytes');
        const blockedGate = await modelManager.verifyAndCheckInference('uvr-mdx-net-voc-ft');
        assert.equal(blockedGate.allowed, false);
        assert.equal(blockedGate.code, 'MODEL_BLOCKED');

        // Reject missing license acknowledgment
        const noAck = await modelManager.inspectAndImportUserModel(onnxPath, {
            acknowledgedLicense: false,
            spec: SYNTH_SPEC,
        });
        assert.equal(noAck.ok, false);
        assert.equal(noAck.code, 'LICENSE_NOT_ACKNOWLEDGED');

        // Reject wrong inputName (real ORT load inspects graph inputNames)
        const badInput = await modelManager.inspectAndImportUserModel(onnxPath, {
            acknowledgedLicense: true,
            spec: { ...SYNTH_SPEC, inputName: 'wrong_input' },
        });
        assert.equal(badInput.ok, false);
        assert.equal(badInput.code, 'INPUT_NAME_MISMATCH');

        // Real valid BYOM import
        const imported = await modelManager.inspectAndImportUserModel(onnxPath, {
            acknowledgedLicense: true,
            spec: SYNTH_SPEC,
            label: 'Synthetic Half-Scale',
        });
        assert.equal(imported.ok, true, `Import failed: ${imported.error || ''}`);
        const modelId = imported.model.id;
        assert.equal(imported.model.artifact.sha256, expectedSha256);
        assert.equal(imported.model.artifact.sizeBytes, onnxBytes.length);
        assert.equal((await modelManager.verifyAndCheckInference(modelId)).allowed, true);

        // Tamper gates: wrong SHA-256 and wrong size
        const installedModelPath = modelManager.getModelArtifactPath(modelId);
        const origInstalledBytes = fs.readFileSync(installedModelPath);
        const sameSizeTampered = Buffer.from(origInstalledBytes);
        sameSizeTampered[sameSizeTampered.length - 1] ^= 0xff;
        fs.writeFileSync(installedModelPath, sameSizeTampered);
        const tamperSha = await modelManager.verifyAndCheckInference(modelId);
        assert.equal(tamperSha.allowed, false);
        assert.equal(tamperSha.code, 'MODEL_HASH_MISMATCH');

        fs.writeFileSync(installedModelPath, origInstalledBytes.subarray(0, 16));
        const tamperSize = await modelManager.verifyAndCheckInference(modelId);
        assert.equal(tamperSize.allowed, false);
        assert.equal(tamperSize.code, 'MODEL_SIZE_MISMATCH');

        // Restore valid imported model bytes
        fs.writeFileSync(installedModelPath, origInstalledBytes);
        assert.equal((await modelManager.verifyAndCheckInference(modelId)).allowed, true);

        // 2. Real StemJobManager + forked child-process stem-worker.js + real ORT inference
        const ffmpegBin = resolveBinary('ffmpeg');
        const sourceResolver = ffmpegBin
            ? new StemSourceResolver({
                stagingDir,
                allowedLocalRoots: [sourceDir],
                ffmpegPath: ffmpegBin,
                resolveLocalPathById: async (trackId) => {
                    if (trackId === 'e2e_short') return shortWavPath;
                    if (trackId === 'e2e_long_cancel' || trackId === 'e2e_long_crash') return longWavPath;
                    return null;
                },
            })
            : {
                // Fallback only if ffmpeg is absent in an unexpected environment
                resolveAndStage: async ({ jobId, trackId }) => {
                    const src = trackId === 'e2e_short' ? shortWavPath : longWavPath;
                    const stagedPath = path.join(stagingDir, `${jobId}.wav`);
                    fs.copyFileSync(src, stagedPath);
                    const data = fs.readFileSync(stagedPath);
                    return {
                        stagedPath,
                        sourceFingerprint: crypto.createHash('sha256').update(data).digest('hex'),
                        durationSec: trackId === 'e2e_short' ? 0.5 : 2.5,
                        sampleRate: 44100,
                        channels: 2,
                        sizeBytes: data.length,
                        sourceKind: 'local',
                        cleanup: async () => {
                            if (fs.existsSync(stagedPath)) fs.rmSync(stagedPath, { force: true });
                        },
                    };
                },
            };

        const cacheManager = new StemCacheManager({ cacheRoot });
        cacheManager.initialize();

        const tracker = createEventTracker();
        const spawnedChildren = [];
        let forkCount = 0;

        jobManager = new StemJobManager({
            modelManager,
            cacheManager,
            sourceResolver,
            cacheDir: cacheRoot,
            maxCacheBytes: 64 * 1024 * 1024,
            idleShutdownMs: 60000,
            forkFn: (workerPath) => {
                forkCount += 1;
                return createForkAdapter(workerPath, (child) => spawnedChildren.push(child));
            },
            onEvent: tracker.onEvent,
        });

        const start1 = await jobManager.startJob({ trackId: 'e2e_short', modelId });
        assert.equal(start1.accepted, true);
        const done1 = await waitForJobEvent(tracker, start1.jobId);
        assert.equal(done1.type, 'complete', `Job failed: ${JSON.stringify(done1)}`);
        assert.equal(forkCount, 1);
        assert.ok(['dml', 'cpu'].includes(done1.activeProvider), `Unexpected provider: ${done1.activeProvider}`);

        const cacheKey = done1.cacheKey;
        const verifiedEntry = await cacheManager.verifyEntry(cacheKey, { validateHashes: true });
        assert.equal(verifiedEntry.valid, true);
        assert.equal(verifiedEntry.manifest.executionProvider, done1.activeProvider);
        assert.equal(verifiedEntry.manifest.schemaVersion, 2);

        const vocalsDecoded = readWavPcm(verifiedEntry.vocalsPath);
        const instDecoded = readWavPcm(verifiedEntry.instrumentalPath);
        assert.equal(vocalsDecoded.sampleRate, 44100);
        assert.equal(vocalsDecoded.channels, 2);
        assert.equal(instDecoded.sampleRate, 44100);
        assert.equal(instDecoded.channels, 2);
        assert.ok(Math.abs(vocalsDecoded.numFrames - shortWav.numFrames) <= 1);
        assert.ok(Math.abs(instDecoded.numFrames - shortWav.numFrames) <= 1);
        assert.ok(computeRms(vocalsDecoded.channelData[0]) > 0.05, 'vocals stem must be non-silent');
        assert.ok(computeRms(instDecoded.channelData[0]) > 0.05, 'instrumental stem must be non-silent');

        // Verify secondary ~= mix - compensate * primary (within 16-bit PCM quantization tolerance)
        let maxErr = 0;
        for (let ch = 0; ch < 2; ch += 1) {
            const mix = ch === 0 ? shortWav.left : shortWav.right;
            const pri = vocalsDecoded.channelData[ch];
            const sec = instDecoded.channelData[ch];
            for (let i = 0; i < mix.length; i += 1) {
                const expectedSec = mix[i] - SYNTH_SPEC.compensate * pri[i];
                const err = Math.abs(sec[i] - expectedSec);
                if (err > maxErr) maxErr = err;
            }
        }
        assert.ok(maxErr < 0.002, `Expected secondary ~= mix - compensate * primary, got maxErr=${maxErr}`);

        const chunksProcessed = tracker.progressEvents
            .filter((e) => e.jobId === start1.jobId && Number.isFinite(e.completedChunks))
            .reduce((max, e) => Math.max(max, e.completedChunks), 0);
        assert.ok(chunksProcessed > 0, 'Expected real chunk progress events');

        // 3. Second startJob is an instant cache hit (no new inference / no new fork)
        const start2 = await jobManager.startJob({ trackId: 'e2e_short', modelId });
        assert.equal(start2.accepted, true);
        const done2 = await waitForJobEvent(tracker, start2.jobId);
        assert.equal(done2.type, 'complete');
        assert.equal(done2.cached, true);
        assert.equal(done2.cacheKey, cacheKey);
        assert.equal(forkCount, 1);

        // 4. eclipse-stem:// protocol serves 206 Partial Content + Content-Range + CORS
        const vocalsRaw = fs.readFileSync(verifiedEntry.vocalsPath);
        const protoRes = handleStemProtocolRequest(
            {
                url: `eclipse-stem://${cacheKey}/vocals.wav`,
                headers: new Headers({ Range: 'bytes=0-127' }),
            },
            { cacheRoot }
        );
        assert.equal(protoRes.status, 206);
        assert.equal(protoRes.headers['Content-Range'], `bytes 0-127/${vocalsRaw.length}`);
        assert.equal(protoRes.headers['Access-Control-Allow-Origin'], '*');
        assert.match(protoRes.headers['Access-Control-Expose-Headers'], /Content-Range/);
        assert.deepEqual(await readStreamToBuffer(protoRes.body), vocalsRaw.subarray(0, 128));

        // 5. WebAudio StemMixer handoff with real eclipse-stem:// URLs
        const originalGainNode = createMockGainNode(1);
        const vocalsGainNode = createMockGainNode(0);
        const instrumentalGainNode = createMockGainNode(0);
        const mixer = new StemMixer({
            audioContext: { currentTime: 1.0 },
            originalGainNode,
            vocalsGainNode,
            instrumentalGainNode,
            createAudioElement: createMockMediaElement,
        });
        const loadRes = await mixer.loadStems({
            vocalsUrl: `eclipse-stem://${cacheKey}/vocals.wav`,
            instrumentalUrl: `eclipse-stem://${cacheKey}/instrumental.wav`,
            trackId: 'e2e_short',
            cacheKey,
            duration: verifiedEntry.manifest.durationSec,
            sampleRate: verifiedEntry.manifest.sampleRate,
        });
        assert.equal(loadRes.ok, true);
        mixer.setMode(STEM_MODES.VOCALS);
        assert.deepEqual(mixer.getTargetGains(), { original: 1, vocals: 0, instrumental: 0 });
        const playRes = await mixer.playStems(0, 1.0);
        assert.equal(playRes.ok, true);
        assert.deepEqual(mixer.getTargetGains(), { original: 0, vocals: 1, instrumental: 0 });
        mixer.dispose();

        // 6. Real cancel test: cancel mid-inference on CPU and verify zero corrupt cache entries
        const cancelTracker = createEventTracker();
        let cancelRequested = false;
        const cancelOrigOnEvent = tracker.onEvent;
        jobManager.onEvent = (type, payload) => {
            cancelOrigOnEvent(type, payload);
            cancelTracker.onEvent(type, payload);
            if (!cancelRequested && payload.trackId === 'e2e_long_cancel' && payload.stage === 'separating') {
                cancelRequested = true;
                jobManager.cancelJob({ jobId: payload.jobId });
            }
        };
        const cancelStart = await jobManager.startJob({
            trackId: 'e2e_long_cancel',
            modelId,
            options: { preferCpu: true },
        });
        const cancelOutcome = await waitForJobEvent(cancelTracker, cancelStart.jobId);
        assert.ok(cancelOutcome.type === 'cancelled' || cancelOutcome.type === 'complete');
        assert.deepEqual(fs.readdirSync(cacheRoot).filter((n) => n.startsWith('.tmp-')), []);
        assert.deepEqual(fs.readdirSync(cacheRoot).filter((n) => n.endsWith('.part')), []);
        await waitForDirEmpty(stagingDir);
        assert.deepEqual(fs.readdirSync(stagingDir), []);

        // 7. Real worker crash recovery: kill child during active job -> WORKER_CRASHED -> next job restarts worker
        const crashTracker = createEventTracker();
        let killTriggered = false;
        const crashedPid = spawnedChildren[spawnedChildren.length - 1].pid;
        jobManager.onEvent = (type, payload) => {
            cancelOrigOnEvent(type, payload);
            crashTracker.onEvent(type, payload);
            if (!killTriggered && payload.trackId === 'e2e_long_crash' && payload.stage === 'separating') {
                killTriggered = true;
                spawnedChildren[spawnedChildren.length - 1].kill('SIGKILL');
            }
        };
        const crashStart = await jobManager.startJob({
            trackId: 'e2e_long_crash',
            modelId,
            options: { preferCpu: true },
        });
        const crashOutcome = await waitForJobEvent(crashTracker, crashStart.jobId);
        if (killTriggered) {
            assert.equal(crashOutcome.type, 'error');
            assert.equal(crashOutcome.code, 'WORKER_CRASHED');
        }
        await waitForDirEmpty(stagingDir);
        assert.deepEqual(fs.readdirSync(stagingDir), []);

        // Force fresh job after crash (different configVersion to force real worker execution)
        jobManager.onEvent = tracker.onEvent;
        const recoverStart = await jobManager.startJob({
            trackId: 'e2e_short',
            modelId,
            configVersion: '1.0.1-recovery',
        });
        const recoverOutcome = await waitForJobEvent(tracker, recoverStart.jobId);
        assert.equal(recoverOutcome.type, 'complete');
        assert.equal(recoverOutcome.cached, false);
        const restartedPid = spawnedChildren[spawnedChildren.length - 1].pid;
        if (killTriggered) {
            assert.notEqual(restartedPid, crashedPid);
        }
        assert.equal((await cacheManager.verifyEntry(recoverOutcome.cacheKey, { validateHashes: true })).valid, true);

        console.log(
            `[stem-e2e] activeProvider=${done1.activeProvider} durationSec=${verifiedEntry.manifest.durationSec.toFixed(4)} `
            + `chunksProcessed=${chunksProcessed} maxErr=${maxErr.toFixed(6)} `
            + `cancelOutcome=${cancelOutcome.type} crashKilled=${killTriggered} `
            + `crashedPid=${crashedPid} restartedPid=${restartedPid}`
        );
    } finally {
        if (jobManager) {
            try { await jobManager.shutdown(); } catch (_) {}
        }
        fs.rmSync(workDir, { recursive: true, force: true });
    }
});
