const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { handleAudioProxy } = require('../src/server/server');

function createWavBuffer(durationSec = 0.5, sampleRate = 8000) {
    const numSamples = Math.floor(durationSec * sampleRate);
    const dataSize = numSamples * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < numSamples; i++) {
        const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
        buf.writeInt16LE(sample, 44 + i * 2);
    }
    return buf;
}

test('Electron HTMLAudioElement: real decodable WAV playback through handleAudioProxy emits playing', async (t) => {
    let electronPath = null;
    try {
        electronPath = require('electron');
    } catch (_) {
        electronPath = null;
    }
    if (!electronPath || typeof electronPath !== 'string' || !fs.existsSync(electronPath)) {
        t.skip('Electron binary not available in this environment');
        return;
    }
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        t.skip('Headless Linux CI without display server');
        return;
    }

    const proxyStats = {
        htmlHits: 0,
        audioHits: 0,
        audioErrors: 0,
        upstreamHits: 0,
    };

    const wav = createWavBuffer(0.6, 8000);
    const upstream = http.createServer((req, res) => {
        proxyStats.upstreamHits++;
        const range = req.headers.range;
        if (range) {
            const m = /bytes=(\d+)-(\d*)/.exec(range);
            const start = m ? Number(m[1]) : 0;
            const end = m && m[2] ? Math.min(Number(m[2]), wav.length - 1) : wav.length - 1;
            const slice = wav.subarray(start, end + 1);
            res.writeHead(206, {
                'Content-Type': 'audio/wav',
                'Content-Range': `bytes ${start}-${end}/${wav.length}`,
                'Content-Length': String(slice.length),
                'Accept-Ranges': 'bytes',
            });
            res.end(slice);
            return;
        }
        res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': String(wav.length),
            'Accept-Ranges': 'bytes',
        });
        res.end(wav);
    });

    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = upstream.address().port;

    const proxyServer = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname === '/player.html') {
            proxyStats.htmlHits++;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html><html><body><audio id="a" preload="auto"></audio><script>
                const a = document.getElementById('a');
                const t0 = performance.now();
                const events = [];
                let playRejected = null;
                const record = (name) => {
                    events.push({ name, t: Math.round(performance.now() - t0), rs: a.readyState, ns: a.networkState });
                };
                for (const ev of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'playing', 'waiting', 'stalled', 'suspend', 'abort', 'error']) {
                    a.addEventListener(ev, () => record(ev));
                }
                window.__eclipseAudioDiag = () => ({
                    elapsedMs: Math.round(performance.now() - t0),
                    readyState: a.readyState,
                    networkState: a.networkState,
                    paused: a.paused,
                    ended: a.ended,
                    currentTime: a.currentTime,
                    duration: Number.isFinite(a.duration) ? a.duration : null,
                    error: a.error ? { code: a.error.code, message: a.error.message || '' } : null,
                    src: a.currentSrc || a.src || '',
                    playRejected,
                    events,
                });
                a.muted = true;
                a.addEventListener('playing', () => {
                    const payload = {
                        firstPlayingMs: Math.round(performance.now() - t0),
                        readyState: a.readyState,
                        duration: Number.isFinite(a.duration) ? a.duration : null,
                        error: a.error ? { code: a.error.code, message: a.error.message || '' } : null,
                    };
                    console.log('ECLIPSE_AUDIO_PLAYING:' + JSON.stringify(payload));
                }, { once: true });
                a.addEventListener('error', () => {
                    console.log('ECLIPSE_AUDIO_ERROR:' + JSON.stringify(window.__eclipseAudioDiag()));
                }, { once: true });
                a.src = '/api/audio-proxy?url=' + encodeURIComponent('http://media.example.com:${upstreamPort}/test.wav');
                console.log('ECLIPSE_AUDIO_PLAY_STARTED:' + Math.round(performance.now() - t0));
                a.play().catch((err) => {
                    playRejected = err && err.message ? err.message : String(err);
                    console.log('ECLIPSE_AUDIO_PLAY_REJECT:' + JSON.stringify(window.__eclipseAudioDiag()));
                });
            </script></body></html>`);
            return;
        }
        if (u.pathname === '/api/audio-proxy') {
            proxyStats.audioHits++;
            handleAudioProxy(req, res, u.searchParams.get('url'), 5, null, {
                lookup: async () => [{ address: '93.184.216.34', family: 4 }],
                httpClient: {
                    request(urlOrOpts, optsOrCb, maybeCb) {
                        const hasUrl = typeof urlOrOpts === 'string' || urlOrOpts instanceof URL;
                        const opts = hasUrl ? (optsOrCb || {}) : (urlOrOpts || {});
                        const cb = hasUrl ? maybeCb : optsOrCb;
                        const parsedTarget = hasUrl ? new URL(String(urlOrOpts)) : null;
                        return http.request({
                            hostname: '127.0.0.1',
                            port: upstreamPort,
                            path: parsedTarget ? (parsedTarget.pathname + parsedTarget.search) : opts.path,
                            method: opts.method || 'GET',
                            headers: opts.headers,
                        }, cb);
                    },
                },
            }).catch((err) => {
                proxyStats.audioErrors++;
                if (!res.headersSent) {
                    res.writeHead(500);
                    res.end(err && err.message ? err.message : String(err));
                } else {
                    res.destroy(err);
                }
            });
            return;
        }
        res.writeHead(404);
        res.end();
    });

    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxyServer.address().port;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-audio-test-'));
    const userDataDir = path.join(tmpDir, 'userData');
    const appDataDir = path.join(tmpDir, 'appData');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });

    const LOAD_TIMEOUT_MS = 30000;
    const PLAYBACK_TIMEOUT_MS = 15000;
    const CHILD_HARD_TIMEOUT_MS = 60000;

    const mainScript = path.join(tmpDir, 'main.js');
    fs.writeFileSync(mainScript, `
const { app, BrowserWindow } = require('electron');

const USER_DATA_DIR = ${JSON.stringify(userDataDir)};
const APP_DATA_DIR = ${JSON.stringify(appDataDir)};
const PLAYER_URL = ${JSON.stringify(`http://127.0.0.1:${proxyPort}/player.html`)};
const LOAD_TIMEOUT_MS = ${LOAD_TIMEOUT_MS};
const PLAYBACK_TIMEOUT_MS = ${PLAYBACK_TIMEOUT_MS};

app.setPath('userData', USER_DATA_DIR);
app.setPath('appData', APP_DATA_DIR);
app.setPath('sessionData', USER_DATA_DIR);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('mute-audio');
app.commandLine.appendSwitch('disable-background-timer-throttling');

const bootAt = Date.now();
let readyAt = null;
let loadFinishAt = null;
let playStartAt = null;
let phase = 'boot';
let settled = false;
let loadTimer = null;
let playbackTimer = null;
let win = null;

function clearTimers() {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    if (playbackTimer) { clearTimeout(playbackTimer); playbackTimer = null; }
}

function finish(code, line) {
    if (settled) return;
    settled = true;
    clearTimers();
    process.stdout.write(line + '\\n');
    app.exit(code);
}

async function reportTimeout(reason) {
    if (settled) return;
    const timing = {
        reason,
        phase,
        elapsedSinceBootMs: Date.now() - bootAt,
        elapsedSinceReadyMs: readyAt !== null ? Date.now() - readyAt : null,
        elapsedSinceLoadFinishMs: loadFinishAt !== null ? Date.now() - loadFinishAt : null,
        elapsedSincePlayStartMs: playStartAt !== null ? Date.now() - playStartAt : null,
    };
    let audioState = null;
    if (win && !win.isDestroyed()) {
        try {
            audioState = await Promise.race([
                win.webContents.executeJavaScript('window.__eclipseAudioDiag ? window.__eclipseAudioDiag() : null', true),
                new Promise((resolve) => setTimeout(() => resolve({ diagTimedOut: true }), 2000)),
            ]);
        } catch (err) {
            audioState = { diagError: err && err.message ? err.message : String(err) };
        }
    }
    const payload = { timing, audioState };
    process.stderr.write('ECLIPSE_AUDIO_TIMEOUT_DIAG:' + JSON.stringify(payload) + '\\n');
    finish(2, 'ECLIPSE_AUDIO_TIMEOUT:' + JSON.stringify(payload));
}

function armPlaybackTimer() {
    if (settled || playbackTimer) return;
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    playbackTimer = setTimeout(() => {
        reportTimeout('playback-readiness-timeout');
    }, PLAYBACK_TIMEOUT_MS);
}

app.on('child-process-gone', (_e, details) => {
    process.stderr.write('child-process-gone:' + JSON.stringify(details) + '\\n');
});

app.whenReady().then(() => {
    readyAt = Date.now();
    phase = 'window-created';
    win = new BrowserWindow({
        show: false,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
        },
    });
    win.webContents.on('did-fail-load', (_e, code, desc, url) => {
        const payload = { code, desc, url, phase };
        process.stderr.write('did-fail-load:' + JSON.stringify(payload) + '\\n');
        finish(1, 'ECLIPSE_AUDIO_LOAD_FAIL:' + JSON.stringify(payload));
    });
    win.webContents.on('render-process-gone', (_e, details) => {
        const payload = { details, phase };
        process.stderr.write('render-process-gone:' + JSON.stringify(payload) + '\\n');
        finish(1, 'ECLIPSE_AUDIO_RENDER_GONE:' + JSON.stringify(payload));
    });
    win.webContents.on('unresponsive', () => {
        process.stderr.write('renderer-unresponsive:' + JSON.stringify({ phase, elapsedSinceBootMs: Date.now() - bootAt }) + '\\n');
    });
    win.webContents.on('did-finish-load', () => {
        loadFinishAt = Date.now();
        if (phase === 'loading') phase = 'page-loaded';
        armPlaybackTimer();
    });
    win.webContents.on('console-message', (details, _level, legacyMessage) => {
        const message = (details && typeof details.message === 'string')
            ? details.message
            : (typeof legacyMessage === 'string' ? legacyMessage : '');
        if (!message.startsWith('ECLIPSE_AUDIO_')) return;
        if (message.startsWith('ECLIPSE_AUDIO_PLAY_STARTED:')) {
            playStartAt = Date.now();
            phase = 'play-started';
            armPlaybackTimer();
            return;
        }
        if (message.startsWith('ECLIPSE_AUDIO_PLAYING:')) {
            phase = 'playing';
            finish(0, message);
            return;
        }
        finish(1, message);
    });
    phase = 'loading';
    loadTimer = setTimeout(() => {
        reportTimeout('load-timeout');
    }, LOAD_TIMEOUT_MS);
    win.loadURL(PLAYER_URL).catch((err) => {
        if (settled) return;
        const msg = err && err.message ? err.message : String(err);
        process.stderr.write('loadURL-rejected:' + msg + '\\n');
        finish(1, 'ECLIPSE_AUDIO_LOAD_FAIL:' + JSON.stringify({ msg, phase }));
    });
}).catch((err) => {
    const msg = err && err.stack ? err.stack : String(err);
    process.stderr.write('whenReady-failed:' + msg + '\\n');
    finish(1, 'ECLIPSE_AUDIO_BOOT_FAIL:' + JSON.stringify({ msg, phase }));
});
`);

    try {
        const result = await new Promise((resolve, reject) => {
            const child = spawn(electronPath, [mainScript], {
                stdio: ['ignore', 'pipe', 'pipe'],
                windowsHide: true,
            });
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let forceKillTimer = null;
            const killTimer = setTimeout(() => {
                timedOut = true;
                try { child.kill('SIGTERM'); } catch (_) {}
                forceKillTimer = setTimeout(() => {
                    try { child.kill('SIGKILL'); } catch (_) {}
                }, 3000);
            }, CHILD_HARD_TIMEOUT_MS);
            child.stdout.on('data', (d) => { stdout += d.toString(); });
            child.stderr.on('data', (d) => { stderr += d.toString(); });
            child.on('error', (err) => {
                clearTimeout(killTimer);
                if (forceKillTimer) clearTimeout(forceKillTimer);
                reject(err);
            });
            child.on('close', (code, signal) => {
                clearTimeout(killTimer);
                if (forceKillTimer) clearTimeout(forceKillTimer);
                resolve({ code, signal, timedOut, stdout, stderr });
            });
        });

        const match = /ECLIPSE_AUDIO_PLAYING:(\{[^\r\n]+\})/.exec(result.stdout);
        const contextStr = `code=${result.code} signal=${result.signal} timedOut=${result.timedOut} proxyStats=${JSON.stringify(proxyStats)} stdout=${result.stdout} stderr=${result.stderr}`;
        assert.equal(result.timedOut, false, `Electron audio test exceeded parent hard timeout (${CHILD_HARD_TIMEOUT_MS}ms): ${contextStr}`);
        assert.equal(result.code, 0, `Electron audio test failed: ${contextStr}`);
        assert.ok(match, `Expected ECLIPSE_AUDIO_PLAYING marker: ${contextStr}`);
        const playing = JSON.parse(match[1]);
        assert.ok(Number.isFinite(playing.firstPlayingMs) && playing.firstPlayingMs >= 0, `Invalid firstPlayingMs: ${match[1]}`);
        assert.ok(playing.readyState >= 2, `Expected readyState >= HAVE_CURRENT_DATA (2), got ${playing.readyState}`);
        assert.ok(Number.isFinite(playing.duration) && playing.duration > 0.3 && playing.duration < 1.2, `Unexpected decoded WAV duration: ${playing.duration}`);
        assert.equal(playing.error, null, `Expected no HTMLMediaElement error: ${JSON.stringify(playing.error)}`);
        assert.ok(proxyStats.audioHits >= 1, `Expected handleAudioProxy to serve audio, stats=${JSON.stringify(proxyStats)}`);
        assert.ok(proxyStats.upstreamHits >= 1, `Expected upstream WAV server hit, stats=${JSON.stringify(proxyStats)}`);
        assert.equal(proxyStats.audioErrors, 0, `Unexpected handleAudioProxy errors, stats=${JSON.stringify(proxyStats)}`);
        console.log(JSON.stringify({ electronRealAudioPlayback: { firstPlayingMs: playing.firstPlayingMs, readyState: playing.readyState, duration: playing.duration, proxyStats } }));
    } finally {
        proxyServer.closeAllConnections?.();
        upstream.closeAllConnections?.();
        await Promise.all([
            new Promise((resolve) => proxyServer.close(resolve)),
            new Promise((resolve) => upstream.close(resolve)),
        ]);
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});
