// src/main/stem-job-manager.js
// JavaScript / src/main/stem-job-manager.js / Node.js / Electron Main Process
'use strict';

const path = require('path');
const crypto = require('crypto');
const { computeCompositeCacheKey, SEPARATION_CONFIG_VERSION } = require('../server/stem-worker');

const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const DEFAULT_IDLE_SHUTDOWN_MS = 120000;
const DEFAULT_JOB_TIMEOUT_MS = 600000;
const DEFAULT_WORKER_INIT_TIMEOUT_MS = 15000;
const WORKER_KILL_GRACE_MS = 1500;
const MAX_STATUS_HISTORY = 200;
const TERMINAL_STATES = new Set(['complete', 'cancelled', 'error']);

function generateJobId() {
    return `stem_${crypto.randomBytes(12).toString('hex')}`;
}

function normalizeWorkerMessage(event) {
    if (event && typeof event === 'object' && 'data' in event && !event.type) {
        return event.data;
    }
    return event;
}

function normalizeJobError(err, defaultCode = 'JOB_ERROR', recoverable = true) {
    if (err && typeof err === 'object') {
        const code = typeof err.code === 'string' && err.code ? err.code : defaultCode;
        const message = typeof err.message === 'string' && err.message ? err.message : String(err);
        return {
            code,
            message,
            recoverable: typeof err.recoverable === 'boolean' ? err.recoverable : recoverable,
        };
    }
    return {
        code: defaultCode,
        message: String(err || 'Unknown stem job error'),
        recoverable,
    };
}

function extractWorkerSpec(model) {
    const raw = (model && (model.spec || model.preprocessing)) || null;
    if (!raw || typeof raw !== 'object') return null;
    const spec = {
        sampleRate: raw.sampleRate,
        channels: raw.channels,
        nFft: raw.nFft,
        hopLength: raw.hopLength,
        dimF: raw.dimF,
        dimT: raw.dimT,
        window: raw.window || 'hann',
        compensate: raw.compensate,
        overlap: raw.overlap,
        inputName: raw.inputName || raw.inputTensorName,
        outputName: raw.outputName || raw.outputTensorName,
        primaryStem: raw.primaryStem || (Array.isArray(model.stems) && model.stems[0]) || 'vocals',
    };
    return spec;
}

function defaultForkFn(workerPath) {
    const { utilityProcess } = require('electron');
    if (!utilityProcess || typeof utilityProcess.fork !== 'function') {
        throw new Error('Electron utilityProcess.fork is unavailable');
    }
    return utilityProcess.fork(workerPath, [], {
        serviceName: 'Eclipse Stem Worker',
    });
}

function trimBoundedMap(map, maxEntries) {
    while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
}

class StemJobManager {
    /**
     * @param {object} options
     * @param {string} [options.workerPath]
     * @param {(workerPath: string) => any} [options.forkFn]
     * @param {object} options.modelManager
     * @param {object} options.cacheManager
     * @param {object} options.sourceResolver
     * @param {string} [options.cacheDir]
     * @param {number} [options.maxCacheBytes]
     * @param {string} [options.preferredProvider]
     * @param {(eventName: string, payload: object) => void} [options.onEvent]
     * @param {number} [options.idleShutdownMs]
     * @param {number} [options.jobTimeoutMs]
     * @param {number} [options.workerInitTimeoutMs]
     * @param {object} [options.logger]
     */
    constructor({
        workerPath,
        forkFn,
        modelManager,
        cacheManager,
        sourceResolver,
        cacheDir,
        maxCacheBytes,
        preferredProvider = 'dml',
        onEvent,
        idleShutdownMs = DEFAULT_IDLE_SHUTDOWN_MS,
        jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
        workerInitTimeoutMs = DEFAULT_WORKER_INIT_TIMEOUT_MS,
        logger,
    } = {}) {
        this.workerPath = workerPath || path.join(__dirname, '..', 'server', 'stem-worker.js');
        this.forkFn = typeof forkFn === 'function' ? forkFn : defaultForkFn;
        this.modelManager = modelManager || null;
        this.cacheManager = cacheManager || null;
        this.sourceResolver = sourceResolver || null;
        this.cacheDir = cacheDir || (cacheManager && cacheManager.cacheRoot) || '';
        this.maxCacheBytes = Number.isFinite(maxCacheBytes) && maxCacheBytes > 0
            ? maxCacheBytes
            : (cacheManager && cacheManager.maxCacheBytes) || (2 * 1024 * 1024 * 1024);
        this.preferredProvider = preferredProvider;
        this.onEvent = typeof onEvent === 'function' ? onEvent : () => {};
        this.idleShutdownMs = Number.isFinite(idleShutdownMs) && idleShutdownMs >= 0
            ? idleShutdownMs
            : DEFAULT_IDLE_SHUTDOWN_MS;
        this.jobTimeoutMs = Number.isFinite(jobTimeoutMs) && jobTimeoutMs > 0
            ? jobTimeoutMs
            : DEFAULT_JOB_TIMEOUT_MS;
        this.workerInitTimeoutMs = Number.isFinite(workerInitTimeoutMs) && workerInitTimeoutMs > 0
            ? workerInitTimeoutMs
            : DEFAULT_WORKER_INIT_TIMEOUT_MS;
        this.logger = logger || console;

        this._worker = null;
        this._workerReady = false;
        this._workerInitInfo = null;
        this._workerLastError = null;
        this._workerInitPromise = null;
        this._workerInitReject = null;
        this._workerExitWaiters = [];
        this._idleTimer = null;
        this._shuttingDown = false;
        this._intentionalKill = false;

        this._queue = [];
        this._activeJob = null;
        this._statusByJobId = new Map();
        this._statusByTrackId = new Map();
    }

    _logWarn(msg, err) {
        try {
            if (this.logger && typeof this.logger.warn === 'function') {
                this.logger.warn(msg, err || '');
            } else if (this.logger && typeof this.logger.error === 'function') {
                this.logger.error(msg, err || '');
            }
        } catch (_) {}
    }

    _emit(type, payload) {
        try {
            this.onEvent(type, payload);
        } catch (err) {
            this._logWarn('[stem-job-manager] onEvent threw:', err && err.message ? err.message : err);
        }
    }

    _clearIdleTimer() {
        if (this._idleTimer) {
            clearTimeout(this._idleTimer);
            this._idleTimer = null;
        }
    }

    _scheduleIdleShutdown() {
        this._clearIdleTimer();
        if (this._shuttingDown || !this._worker || this._activeJob || this._queue.length > 0) {
            return;
        }
        if (this.idleShutdownMs <= 0) return;
        this._idleTimer = setTimeout(() => {
            this._idleTimer = null;
            if (!this._activeJob && this._queue.length === 0 && this._worker) {
                this._stopWorkerGracefully().catch(() => {});
            }
        }, this.idleShutdownMs);
        if (typeof this._idleTimer.unref === 'function') {
            this._idleTimer.unref();
        }
    }

    isWorkerReady() {
        return Boolean(this._worker && this._workerReady);
    }

    getWorkerStatus() {
        return {
            ready: this.isWorkerReady(),
            running: Boolean(this._worker),
            pid: this._worker && typeof this._worker.pid === 'number' ? this._worker.pid : null,
            initInfo: this._workerInitInfo,
            lastError: this._workerLastError,
            activeJobId: this._activeJob ? this._activeJob.jobId : null,
            queueLength: this._queue.length,
        };
    }

    _setJobStatus(job, patch) {
        const prev = this._statusByJobId.get(job.jobId) || {
            jobId: job.jobId,
            trackId: job.trackId,
            modelId: job.modelId,
            state: 'queued',
            stage: 'queued',
            progress: 0,
            cached: false,
            activeMode: 'original',
            error: null,
            code: null,
            activeProvider: null,
            fallbackReason: null,
            updatedAt: Date.now(),
        };
        const next = { ...prev, ...patch, updatedAt: Date.now() };
        this._statusByJobId.set(job.jobId, next);
        this._statusByTrackId.set(job.trackId, next);
        trimBoundedMap(this._statusByJobId, MAX_STATUS_HISTORY);
        trimBoundedMap(this._statusByTrackId, MAX_STATUS_HISTORY);
        return next;
    }

    getJobStatus(trackIdOrJobId) {
        if (typeof trackIdOrJobId !== 'string' || !trackIdOrJobId) {
            return { trackId: '', state: 'idle', stage: 'idle', progress: 0, activeMode: 'original', cached: false };
        }
        const byJob = this._statusByJobId.get(trackIdOrJobId);
        if (byJob) return { ...byJob };
        const byTrack = this._statusByTrackId.get(trackIdOrJobId);
        if (byTrack) return { ...byTrack };
        if (this.cacheManager && typeof this.cacheManager.findEntryByTrackId === 'function') {
            try {
                const cachedEntry = this.cacheManager.findEntryByTrackId(trackIdOrJobId);
                if (cachedEntry && cachedEntry.cacheKey) {
                    return {
                        trackId: trackIdOrJobId,
                        jobId: '',
                        modelId: cachedEntry.modelArtifactId || cachedEntry.modelId || null,
                        state: 'idle',
                        stage: 'idle',
                        progress: 1,
                        activeMode: 'original',
                        cached: true,
                        cacheKey: cachedEntry.cacheKey,
                        activeProvider: cachedEntry.executionProvider || null,
                    };
                }
            } catch (_) {}
        }
        return {
            trackId: trackIdOrJobId,
            jobId: '',
            state: 'idle',
            stage: 'idle',
            progress: 0,
            activeMode: 'original',
            cached: false,
        };
    }

    async ensureWorker() {
        if (this._shuttingDown) {
            const err = new Error('StemJobManager is shutting down');
            err.code = 'SHUTTING_DOWN';
            err.recoverable = false;
            throw err;
        }
        this._clearIdleTimer();
        if (this._worker && this._workerReady) {
            return this._worker;
        }
        if (this._workerInitPromise) {
            return this._workerInitPromise;
        }

        const initPromise = new Promise((resolve, reject) => {
            let settled = false;
            let worker = null;
            let initTimer = null;

            const settleOk = () => {
                if (settled) return;
                settled = true;
                if (initTimer) clearTimeout(initTimer);
                this._workerInitReject = null;
                this._workerReady = true;
                this._workerInitPromise = null;
                resolve(worker);
            };

            const settleErr = (rawErr) => {
                if (settled) return;
                settled = true;
                if (initTimer) clearTimeout(initTimer);
                this._workerInitReject = null;
                this._workerReady = false;
                this._workerInitPromise = null;
                const norm = normalizeJobError(rawErr, 'WORKER_INIT_FAILED', true);
                this._workerLastError = norm.message;
                const err = new Error(norm.message);
                err.code = norm.code;
                err.recoverable = norm.recoverable;
                reject(err);
            };

            this._workerInitReject = settleErr;

            try {
                this._intentionalKill = false;
                worker = this.forkFn(this.workerPath);
            } catch (forkErr) {
                return settleErr({
                    code: 'WORKER_FORK_FAILED',
                    message: forkErr && forkErr.message ? forkErr.message : String(forkErr),
                    recoverable: true,
                });
            }

            if (!worker || typeof worker.postMessage !== 'function' || typeof worker.on !== 'function') {
                return settleErr({
                    code: 'WORKER_INVALID_HANDLE',
                    message: 'Forked worker does not expose utilityProcess interface',
                    recoverable: false,
                });
            }

            this._worker = worker;
            this._workerReady = false;
            this._workerInitInfo = null;

            const onMessage = (rawEvent) => {
                const msg = normalizeWorkerMessage(rawEvent);
                if (!msg || typeof msg !== 'object') return;
                if (msg.type === 'ready') {
                    this._workerInitInfo = {
                        runtimeAvailable: msg.runtimeAvailable !== false,
                        executionProviders: Array.isArray(msg.executionProviders) ? [...msg.executionProviders] : [],
                        activeError: msg.activeError || null,
                    };
                    if (msg.activeError) {
                        this._workerLastError = msg.activeError;
                    } else {
                        this._workerLastError = null;
                    }
                    settleOk();
                    return;
                }
                this._handleWorkerMessage(msg);
            };

            const onExit = (code) => {
                const wasCurrent = this._worker === worker;
                const wasIntentional = this._intentionalKill;
                if (wasCurrent) {
                    this._worker = null;
                    this._workerReady = false;
                    this._workerInitPromise = null;
                }
                const waiters = this._workerExitWaiters.splice(0, this._workerExitWaiters.length);
                for (const fn of waiters) {
                    try { fn(code); } catch (_) {}
                }
                if (!settled) {
                    settleErr({
                        code: wasIntentional ? 'WORKER_SHUTDOWN' : 'WORKER_CRASHED',
                        message: wasIntentional
                            ? `Stem worker exited during init (code ${code})`
                            : `Stem worker exited unexpectedly during init (code ${code})`,
                        recoverable: !wasIntentional,
                    });
                    return;
                }
                if (wasCurrent && !wasIntentional) {
                    this._handleWorkerCrash(code);
                }
            };

            worker.on('message', onMessage);
            worker.on('exit', onExit);
            if (typeof worker.once === 'function') {
                worker.once('error', (err) => {
                    if (!settled) {
                        settleErr({
                            code: 'WORKER_CRASHED',
                            message: err && err.message ? err.message : String(err),
                            recoverable: true,
                        });
                    }
                });
            }

            initTimer = setTimeout(() => {
                this._killWorkerImmediate(worker);
                settleErr({
                    code: 'WORKER_INIT_TIMEOUT',
                    message: `Stem worker did not become ready within ${this.workerInitTimeoutMs}ms`,
                    recoverable: true,
                });
            }, this.workerInitTimeoutMs);
            if (typeof initTimer.unref === 'function') initTimer.unref();

            try {
                worker.postMessage({
                    type: 'init',
                    cacheDir: this.cacheDir,
                    cacheRoot: this.cacheDir,
                    maxCacheBytes: this.maxCacheBytes,
                    preferredProvider: this.preferredProvider,
                    skipIndexUpdate: true,
                });
            } catch (sendErr) {
                this._killWorkerImmediate(worker);
                settleErr({
                    code: 'WORKER_INIT_FAILED',
                    message: sendErr && sendErr.message ? sendErr.message : String(sendErr),
                    recoverable: true,
                });
            }
        });

        this._workerInitPromise = initPromise;
        return initPromise;
    }

    _killWorkerImmediate(worker) {
        if (!worker) return;
        this._intentionalKill = true;
        try {
            if (typeof worker.kill === 'function') worker.kill();
        } catch (_) {}
        if (this._worker === worker) {
            this._worker = null;
            this._workerReady = false;
            this._workerInitPromise = null;
        }
    }

    async _stopWorkerGracefully() {
        const worker = this._worker;
        if (!worker) return;
        this._clearIdleTimer();
        this._intentionalKill = true;

        const exitPromise = new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(() => {
                if (this._worker === worker) {
                    try {
                        if (typeof worker.kill === 'function') worker.kill();
                    } catch (_) {}
                }
                finish();
            }, WORKER_KILL_GRACE_MS);
            if (typeof timer.unref === 'function') timer.unref();
            this._workerExitWaiters.push(finish);
        });

        try {
            worker.postMessage({ type: 'shutdown' });
        } catch (_) {
            try {
                if (typeof worker.kill === 'function') worker.kill();
            } catch (__) {}
            this._worker = null;
            this._workerReady = false;
            return;
        }

        await exitPromise;
        if (this._worker === worker) {
            this._worker = null;
            this._workerReady = false;
        }
        this._workerInitPromise = null;
    }

    _handleWorkerCrash(code) {
        const message = `Stem worker exited unexpectedly (code ${code})`;
        this._workerLastError = message;
        this._logWarn(`[stem-job-manager] ${message}`);
        const active = this._activeJob;
        if (active && active.dispatchedToWorker && typeof active.settleWorker === 'function') {
            active.settleWorker({
                ok: false,
                error: {
                    code: 'WORKER_CRASHED',
                    message,
                    recoverable: true,
                },
            });
        }
    }

    _handleWorkerMessage(msg) {
        const active = this._activeJob;
        if (!active || !active.dispatchedToWorker) return;
        if (msg.jobId && msg.jobId !== active.jobId) return;

        if (msg.type === 'stage') {
            const stage = msg.stage || 'processing';
            const status = this._setJobStatus(active, {
                state: 'processing',
                stage,
            });
            this._emit('progress', {
                jobId: active.jobId,
                trackId: active.trackId,
                modelId: active.modelId,
                state: 'processing',
                stage,
                progress: status.progress,
            });
            return;
        }

        if (msg.type === 'progress') {
            const stage = msg.stage || 'separating';
            const progress = Number.isFinite(msg.progress) ? Math.max(0, Math.min(1, msg.progress)) : 0;
            this._setJobStatus(active, {
                state: 'processing',
                stage,
                progress,
            });
            this._emit('progress', {
                jobId: active.jobId,
                trackId: active.trackId,
                modelId: active.modelId,
                state: 'processing',
                stage,
                progress,
                completedChunks: msg.completedChunks,
                totalChunks: msg.totalChunks,
                etaSec: msg.etaSec,
            });
            return;
        }

        if (msg.type === 'complete') {
            if (typeof active.settleWorker === 'function') {
                active.settleWorker({
                    ok: true,
                    msg,
                });
            }
            return;
        }

        if (msg.type === 'cancelled') {
            if (typeof active.settleWorker === 'function') {
                active.settleWorker({
                    ok: false,
                    cancelled: true,
                    msg,
                });
            }
            return;
        }

        if (msg.type === 'error') {
            if (msg.code === 'CANCELLED') {
                if (typeof active.settleWorker === 'function') {
                    active.settleWorker({
                        ok: false,
                        cancelled: true,
                        msg,
                    });
                }
                return;
            }
            if (typeof active.settleWorker === 'function') {
                active.settleWorker({
                    ok: false,
                    error: {
                        code: msg.code || 'WORKER_ERROR',
                        message: msg.message || 'Worker inference error',
                        recoverable: typeof msg.recoverable === 'boolean' ? msg.recoverable : true,
                    },
                });
            }
        }
    }

    _findExistingJobByDedupeKey(dedupeKey) {
        if (this._activeJob && this._activeJob.dedupeKey === dedupeKey && !this._activeJob.cancelled) {
            return this._activeJob;
        }
        for (const item of this._queue) {
            if (item.dedupeKey === dedupeKey && !item.cancelled) {
                return item;
            }
        }
        return null;
    }

    async startJob({
        trackId,
        modelId = 'uvr-mdx-net-voc-ft',
        configVersion = SEPARATION_CONFIG_VERSION,
        options = {},
        force = false,
    } = {}) {
        if (this._shuttingDown) {
            return {
                jobId: '',
                trackId: trackId || '',
                accepted: false,
                state: 'error',
                code: 'SHUTTING_DOWN',
                error: 'StemJobManager is shutting down',
            };
        }

        if (!this.modelManager || typeof this.modelManager.verifyAndCheckInference !== 'function') {
            return {
                jobId: '',
                trackId: trackId || '',
                accepted: false,
                state: 'error',
                code: 'MODEL_MANAGER_MISSING',
                error: 'Model manager is unavailable',
            };
        }

        const effectiveConfigVersion = typeof configVersion === 'string' && configVersion
            ? configVersion
            : SEPARATION_CONFIG_VERSION;
        const dedupeKey = `${trackId}\0${modelId}\0${effectiveConfigVersion}`;

        if (!force) {
            const existing = this._findExistingJobByDedupeKey(dedupeKey);
            if (existing) {
                const status = this.getJobStatus(existing.jobId);
                return {
                    jobId: existing.jobId,
                    trackId: existing.trackId,
                    modelId: existing.modelId,
                    accepted: true,
                    deduplicated: true,
                    state: status.state || 'queued',
                };
            }
        }

        // Fail-closed gate before accepting any job into the queue
        let gate;
        try {
            gate = await this.modelManager.verifyAndCheckInference(modelId);
        } catch (err) {
            gate = { allowed: false, code: 'MODEL_VERIFY_ERROR', reason: err && err.message ? err.message : String(err) };
        }
        if (!gate || !gate.allowed) {
            return {
                jobId: '',
                trackId,
                modelId,
                accepted: false,
                state: 'error',
                code: (gate && gate.code) || 'MODEL_BLOCKED',
                error: (gate && gate.reason) || `Model ${modelId} is not permitted for inference`,
            };
        }

        const jobId = generateJobId();
        const job = {
            jobId,
            trackId,
            modelId,
            configVersion: effectiveConfigVersion,
            options: options && typeof options === 'object' ? { preferCpu: Boolean(options.preferCpu) } : { preferCpu: false },
            dedupeKey,
            cancelled: false,
            dispatchedToWorker: false,
            abortController: new AbortController(),
            settleWorker: null,
            staged: null,
            cleanupPromise: null,
            finalizing: false,
            terminalEmitted: false,
        };

        this._clearIdleTimer();
        const initialState = this._activeJob ? 'queued' : 'staging';
        this._setJobStatus(job, {
            state: initialState,
            stage: initialState,
            progress: 0,
            cached: false,
            error: null,
            code: null,
        });

        this._queue.push(job);
        if (this._activeJob) {
            this._emit('progress', {
                jobId: job.jobId,
                trackId: job.trackId,
                modelId: job.modelId,
                state: 'queued',
                stage: 'queued',
                progress: 0,
            });
        }

        this._drainQueue();

        return {
            jobId: job.jobId,
            trackId: job.trackId,
            modelId: job.modelId,
            accepted: true,
            deduplicated: false,
            state: initialState,
        };
    }

    _drainQueue() {
        if (this._activeJob || this._shuttingDown) return;
        const nextJob = this._queue.shift();
        if (!nextJob) {
            this._scheduleIdleShutdown();
            return;
        }
        this._activeJob = nextJob;
        this._runJob(nextJob)
            .catch((err) => {
                this._logWarn('[stem-job-manager] unhandled job error:', err && err.message ? err.message : err);
            })
            .finally(() => {
                if (this._activeJob === nextJob) {
                    this._activeJob = null;
                }
                this._drainQueue();
            });
    }

    async _cleanupJobStaging(job, stagedRef = null) {
        if (job && job.cleanupPromise) {
            return job.cleanupPromise;
        }
        const target = (job && job.staged) || stagedRef;
        if (!target || typeof target.cleanup !== 'function') {
            if (job) job.staged = null;
            return true;
        }
        const promise = (async () => {
            try {
                await target.cleanup();
                return true;
            } catch (cleanupErr) {
                this._logWarn(
                    `[stem-job-manager] staging cleanup failed for ${job ? job.jobId : 'unknown'}:`,
                    cleanupErr && cleanupErr.message ? cleanupErr.message : cleanupErr
                );
                return false;
            } finally {
                if (job && job.staged === target) {
                    job.staged = null;
                }
            }
        })();
        if (job) {
            job.cleanupPromise = promise;
        }
        return promise;
    }

    async _runJob(job) {
        let staged = null;
        let pinnedCacheKey = null;
        let jobTimer = null;
        let forceKillTimer = null;
        let timedOut = false;
        let terminalOutcome = null;
        const startedAt = Date.now();

        const abortForTimeout = () => {
            timedOut = true;
            const timeoutErr = new Error(`Stem separation timed out after ${this.jobTimeoutMs}ms`);
            timeoutErr.code = 'JOB_TIMEOUT';
            timeoutErr.recoverable = true;
            try { job.abortController.abort(timeoutErr); } catch (_) {}
            if (job.dispatchedToWorker && this._worker) {
                const workerRef = this._worker;
                try {
                    workerRef.postMessage({ type: 'cancel', jobId: job.jobId });
                } catch (_) {}
                if (forceKillTimer) clearTimeout(forceKillTimer);
                forceKillTimer = setTimeout(() => {
                    forceKillTimer = null;
                    if (job.settleWorker) {
                        this._killWorkerImmediate(workerRef);
                        if (job.settleWorker) {
                            job.settleWorker({
                                ok: false,
                                error: {
                                    code: 'JOB_TIMEOUT',
                                    message: timeoutErr.message,
                                    recoverable: true,
                                },
                            });
                        }
                    }
                }, WORKER_KILL_GRACE_MS);
                if (typeof forceKillTimer.unref === 'function') forceKillTimer.unref();
            }
        };

        try {
            if (job.cancelled || job.abortController.signal.aborted) {
                terminalOutcome = { type: 'cancelled' };
                return;
            }

            jobTimer = setTimeout(abortForTimeout, this.jobTimeoutMs);
            if (typeof jobTimer.unref === 'function') jobTimer.unref();

            // 1. Re-verify model fail-closed gate right before inference
            const gate = await this.modelManager.verifyAndCheckInference(job.modelId);
            if (!gate || !gate.allowed) {
                terminalOutcome = {
                    type: 'error',
                    error: {
                        code: (gate && gate.code) || 'MODEL_BLOCKED',
                        message: (gate && gate.reason) || `Model ${job.modelId} verification failed`,
                        recoverable: false,
                    },
                };
                return;
            }

            const model = typeof this.modelManager.getModel === 'function'
                ? this.modelManager.getModel(job.modelId)
                : gate.model;
            if (!model) {
                terminalOutcome = {
                    type: 'error',
                    error: {
                        code: 'MODEL_NOT_FOUND',
                        message: `Model entry ${job.modelId} not found`,
                        recoverable: false,
                    },
                };
                return;
            }

            const spec = extractWorkerSpec(model);
            const targetSampleRate = (spec && Number.isInteger(spec.sampleRate) && spec.sampleRate > 0)
                ? spec.sampleRate
                : 44100;
            const targetChannels = (spec && Number.isInteger(spec.channels) && (spec.channels === 1 || spec.channels === 2))
                ? spec.channels
                : 2;
            const modelPath = gate.modelPath || path.join(this.modelManager.modelsDir, model.artifact.filename);
            const modelVersion = String(model.version || '1.0.0');

            // 2. Stage canonical track in main process (no cookies/tokens/renderer paths ever leave main)
            if (!this.sourceResolver || typeof this.sourceResolver.resolveAndStage !== 'function') {
                terminalOutcome = {
                    type: 'error',
                    error: {
                        code: 'SOURCE_RESOLVER_MISSING',
                        message: 'Track source resolver is unavailable',
                        recoverable: false,
                    },
                };
                return;
            }

            this._setJobStatus(job, { state: 'processing', stage: 'staging', progress: 0 });
            this._emit('progress', {
                jobId: job.jobId,
                trackId: job.trackId,
                modelId: job.modelId,
                state: 'processing',
                stage: 'staging',
                progress: 0,
            });

            staged = await this.sourceResolver.resolveAndStage({
                jobId: job.jobId,
                trackId: job.trackId,
                targetSampleRate,
                targetChannels,
                signal: job.abortController.signal,
            });
            job.staged = staged;

            if (job.cancelled || job.abortController.signal.aborted) {
                terminalOutcome = timedOut
                    ? {
                        type: 'error',
                        error: {
                            code: 'JOB_TIMEOUT',
                            message: `Stem separation timed out after ${this.jobTimeoutMs}ms`,
                            recoverable: true,
                        },
                    }
                    : { type: 'cancelled' };
                return;
            }

            // 3. Compute composite cacheKey & short-circuit on verified cache hit
            const cacheKey = computeCompositeCacheKey({
                canonicalTrackId: job.trackId,
                sourceFingerprint: staged.sourceFingerprint,
                modelArtifactId: job.modelId,
                modelVersion,
                separationConfigVersion: job.configVersion,
            });

            if (this.cacheManager && typeof this.cacheManager.verifyEntry === 'function') {
                const hit = await this.cacheManager.verifyEntry(cacheKey);
                if (hit && hit.valid) {
                    const manifest = hit.manifest || null;
                    if (typeof this.cacheManager.touchEntry === 'function') {
                        try { this.cacheManager.touchEntry(cacheKey); } catch (_) {}
                    }
                    const activeProvider = (manifest && manifest.executionProvider) || null;
                    terminalOutcome = {
                        type: 'complete',
                        statusPatch: {
                            state: 'complete',
                            stage: 'complete',
                            progress: 1,
                            cached: true,
                            cacheKey,
                            activeProvider,
                            error: null,
                            code: null,
                        },
                        payload: {
                            jobId: job.jobId,
                            trackId: job.trackId,
                            modelId: job.modelId,
                            cacheKey,
                            cached: true,
                            state: 'complete',
                            stage: 'complete',
                            progress: 1,
                            manifest,
                            activeProvider,
                            fallbackReason: null,
                            durationMs: Date.now() - startedAt,
                        },
                    };
                    return;
                }
            }

            // 4. Mark cacheKey active only while writing/running to guard against LRU eviction
            if (this.cacheManager && typeof this.cacheManager.markActive === 'function') {
                const alreadyPinned = this.cacheManager.activeCacheKeys && this.cacheManager.activeCacheKeys.has(cacheKey);
                if (!alreadyPinned) {
                    this.cacheManager.markActive(cacheKey);
                    pinnedCacheKey = cacheKey;
                }
            }

            this._setJobStatus(job, { state: 'processing', stage: 'loading_model', progress: 0 });
            this._emit('progress', {
                jobId: job.jobId,
                trackId: job.trackId,
                modelId: job.modelId,
                state: 'processing',
                stage: 'loading_model',
                progress: 0,
            });

            const worker = await this.ensureWorker();
            if (job.cancelled || job.abortController.signal.aborted) {
                terminalOutcome = timedOut
                    ? {
                        type: 'error',
                        error: {
                            code: 'JOB_TIMEOUT',
                            message: `Stem separation timed out after ${this.jobTimeoutMs}ms`,
                            recoverable: true,
                        },
                    }
                    : { type: 'cancelled' };
                return;
            }

            const preferredProvider = job.options.preferCpu ? 'cpu' : this.preferredProvider;
            const intraOpNumThreads = typeof this.modelManager.getIntraOpNumThreads === 'function'
                ? this.modelManager.getIntraOpNumThreads()
                : 0;

            const workerResult = await new Promise((resolve) => {
                job.settleWorker = (outcome) => {
                    job.settleWorker = null;
                    resolve(outcome);
                };
                job.dispatchedToWorker = true;
                try {
                    worker.postMessage({
                        type: 'start',
                        jobId: job.jobId,
                        trackId: job.trackId,
                        cacheKey,
                        inputPath: staged.stagedPath,
                        inputSha256: staged.sourceFingerprint,
                        sourceFingerprint: staged.sourceFingerprint,
                        modelPath,
                        modelId: job.modelId,
                        modelArtifactId: job.modelId,
                        modelVersion,
                        separationConfigVersion: job.configVersion,
                        spec,
                        preferredProvider,
                        executionProvider: preferredProvider,
                        intraOpNumThreads,
                    });
                } catch (postErr) {
                    job.dispatchedToWorker = false;
                    job.settleWorker = null;
                    resolve({
                        ok: false,
                        error: {
                            code: 'WORKER_CRASHED',
                            message: postErr && postErr.message ? postErr.message : String(postErr),
                            recoverable: true,
                        },
                    });
                }
            });

            job.dispatchedToWorker = false;

            if (workerResult && workerResult.ok) {
                const msg = workerResult.msg || {};
                const resolvedCacheKey = msg.cacheKey || cacheKey;
                const activeProvider = msg.activeProvider || (msg.manifest && msg.manifest.executionProvider) || null;
                const fallbackReason = msg.fallbackReason || null;
                // Main is the single writer of index.json and runs LRU eviction while cacheKey is still pinned.
                if (msg.manifest && this.cacheManager) {
                    try {
                        this.cacheManager.recordCommittedEntry?.(msg.manifest, msg.entrySizeBytes);
                    } catch (idxErr) {
                        this._logWarn(
                            `[stem-job-manager] recordCommittedEntry failed for ${job.jobId}:`,
                            idxErr && idxErr.message ? idxErr.message : idxErr
                        );
                    }
                    try {
                        this.cacheManager.evictIfNeeded?.();
                    } catch (evictErr) {
                        this._logWarn(
                            `[stem-job-manager] evictIfNeeded failed for ${job.jobId}:`,
                            evictErr && evictErr.message ? evictErr.message : evictErr
                        );
                    }
                }
                terminalOutcome = {
                    type: 'complete',
                    statusPatch: {
                        state: 'complete',
                        stage: 'complete',
                        progress: 1,
                        cached: false,
                        cacheKey: resolvedCacheKey,
                        activeProvider,
                        fallbackReason,
                        error: null,
                        code: null,
                    },
                    payload: {
                        jobId: job.jobId,
                        trackId: job.trackId,
                        modelId: job.modelId,
                        cacheKey: resolvedCacheKey,
                        cached: false,
                        state: 'complete',
                        stage: 'complete',
                        progress: 1,
                        manifest: msg.manifest || null,
                        activeProvider,
                        fallbackReason,
                        durationMs: Number.isFinite(msg.durationMs) ? msg.durationMs : (Date.now() - startedAt),
                    },
                };
                return;
            }

            if (workerResult && workerResult.cancelled) {
                terminalOutcome = timedOut
                    ? {
                        type: 'error',
                        error: {
                            code: 'JOB_TIMEOUT',
                            message: `Stem separation timed out after ${this.jobTimeoutMs}ms`,
                            recoverable: true,
                        },
                    }
                    : { type: 'cancelled' };
                return;
            }

            if (timedOut) {
                terminalOutcome = {
                    type: 'error',
                    error: {
                        code: 'JOB_TIMEOUT',
                        message: `Stem separation timed out after ${this.jobTimeoutMs}ms`,
                        recoverable: true,
                    },
                };
                return;
            }

            terminalOutcome = {
                type: 'error',
                error: (workerResult && workerResult.error) || {
                    code: 'WORKER_ERROR',
                    message: 'Stem worker failed without details',
                    recoverable: true,
                },
            };
        } catch (err) {
            if (timedOut) {
                terminalOutcome = {
                    type: 'error',
                    error: {
                        code: 'JOB_TIMEOUT',
                        message: `Stem separation timed out after ${this.jobTimeoutMs}ms`,
                        recoverable: true,
                    },
                };
            } else if (job.cancelled || (err && (err.code === 'ABORTED' || err.name === 'AbortError'))) {
                terminalOutcome = { type: 'cancelled' };
            } else {
                terminalOutcome = {
                    type: 'error',
                    error: normalizeJobError(err, 'JOB_ERROR', true),
                };
            }
        } finally {
            job.finalizing = true;
            if (jobTimer) clearTimeout(jobTimer);
            if (forceKillTimer) clearTimeout(forceKillTimer);
            job.settleWorker = null;
            job.dispatchedToWorker = false;
            if (pinnedCacheKey && this.cacheManager && typeof this.cacheManager.unmarkActive === 'function') {
                try {
                    this.cacheManager.unmarkActive(pinnedCacheKey);
                } catch (unmarkErr) {
                    this._logWarn(
                        `[stem-job-manager] unmarkActive failed for ${job.jobId}:`,
                        unmarkErr && unmarkErr.message ? unmarkErr.message : unmarkErr
                    );
                }
                pinnedCacheKey = null;
            }
            const stagingCleanupOk = await this._cleanupJobStaging(job, staged);
            staged = null;

            if (!terminalOutcome) {
                terminalOutcome = job.cancelled
                    ? { type: 'cancelled' }
                    : {
                        type: 'error',
                        error: {
                            code: 'JOB_ERROR',
                            message: 'Stem job exited without a terminal outcome',
                            recoverable: true,
                        },
                    };
            }

            if (terminalOutcome.type === 'complete') {
                this._finishComplete(job, terminalOutcome, { stagingCleanupOk });
            } else if (terminalOutcome.type === 'cancelled') {
                this._finishCancelled(job, { stagingCleanupOk });
            } else {
                this._finishError(job, terminalOutcome.error, { stagingCleanupOk });
            }
        }
    }

    _emitTerminalOnce(job, type, statusPatch, eventPayload) {
        if (job.terminalEmitted) return false;
        const prev = this._statusByJobId.get(job.jobId);
        if (prev && TERMINAL_STATES.has(prev.state)) {
            job.terminalEmitted = true;
            return false;
        }
        job.terminalEmitted = true;
        this._setJobStatus(job, statusPatch);
        if (this._activeJob === job) {
            this._activeJob = null;
        }
        this._emit(type, eventPayload);
        return true;
    }

    _finishComplete(job, completeData, { stagingCleanupOk = true } = {}) {
        return this._emitTerminalOnce(
            job,
            'complete',
            {
                ...completeData.statusPatch,
                stagingCleanupOk,
            },
            {
                ...completeData.payload,
                stagingCleanupOk,
            }
        );
    }

    _finishCancelled(job, { stagingCleanupOk = true } = {}) {
        return this._emitTerminalOnce(
            job,
            'cancelled',
            {
                state: 'cancelled',
                stage: 'cancelled',
                error: null,
                code: 'CANCELLED',
                stagingCleanupOk,
            },
            {
                jobId: job.jobId,
                trackId: job.trackId,
                modelId: job.modelId,
                state: 'cancelled',
                stage: 'cancelled',
                stagingCleanupOk,
            }
        );
    }

    _finishError(job, errInfo, { stagingCleanupOk = true } = {}) {
        const norm = normalizeJobError(errInfo, 'JOB_ERROR', true);
        return this._emitTerminalOnce(
            job,
            'error',
            {
                state: 'error',
                stage: 'error',
                error: norm.message,
                code: norm.code,
                stagingCleanupOk,
            },
            {
                jobId: job.jobId,
                trackId: job.trackId,
                modelId: job.modelId,
                state: 'error',
                stage: 'error',
                code: norm.code,
                message: norm.message,
                error: norm.message,
                recoverable: norm.recoverable,
                stagingCleanupOk,
            }
        );
    }

    cancelJob(payloadOrJobId) {
        let jobId = '';
        let trackId = '';
        if (typeof payloadOrJobId === 'string') {
            jobId = payloadOrJobId;
        } else if (payloadOrJobId && typeof payloadOrJobId === 'object') {
            if (typeof payloadOrJobId.jobId === 'string') jobId = payloadOrJobId.jobId;
            if (typeof payloadOrJobId.trackId === 'string') trackId = payloadOrJobId.trackId;
        }

        // Check queued jobs first
        const qIndex = this._queue.findIndex((item) => (jobId && item.jobId === jobId) || (trackId && item.trackId === trackId));
        if (qIndex >= 0) {
            const [removed] = this._queue.splice(qIndex, 1);
            removed.cancelled = true;
            try { removed.abortController.abort(); } catch (_) {}
            this._finishCancelled(removed);
            return { cancelled: true, jobId: removed.jobId };
        }

        // Check active job
        const active = this._activeJob;
        if (active && !active.finalizing && !active.terminalEmitted && ((jobId && active.jobId === jobId) || (trackId && active.trackId === trackId))) {
            active.cancelled = true;
            try { active.abortController.abort(); } catch (_) {}
            if (active.dispatchedToWorker && this._worker) {
                try {
                    this._worker.postMessage({ type: 'cancel', jobId: active.jobId });
                } catch (_) {}
            }
            return { cancelled: true, jobId: active.jobId };
        }

        return { cancelled: false, jobId: jobId || '' };
    }

    async shutdown() {
        this._shuttingDown = true;
        this._clearIdleTimer();

        const queued = this._queue.splice(0, this._queue.length);
        for (const item of queued) {
            item.cancelled = true;
            try { item.abortController.abort(); } catch (_) {}
            this._finishCancelled(item);
        }

        const active = this._activeJob;
        if (active) {
            active.cancelled = true;
            try { active.abortController.abort(); } catch (_) {}
            if (active.dispatchedToWorker && this._worker) {
                try {
                    this._worker.postMessage({ type: 'cancel', jobId: active.jobId });
                } catch (_) {}
            }
            if (typeof active.settleWorker === 'function') {
                active.settleWorker({ ok: false, cancelled: true });
            }
            await this._cleanupJobStaging(active, active.staged);
        }

        await this._stopWorkerGracefully();
    }
}

module.exports = {
    StemJobManager,
    generateJobId,
    extractWorkerSpec,
    JOB_ID_RE,
    DEFAULT_IDLE_SHUTDOWN_MS,
    DEFAULT_JOB_TIMEOUT_MS,
    DEFAULT_WORKER_INIT_TIMEOUT_MS,
};
