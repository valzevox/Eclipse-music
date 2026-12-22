// JavaScript / src/main/stem-source-resolver.js / Node.js / Electron Main Process
// Secure canonical track source resolver and isolated ffmpeg WAV staging for stem separation.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { CACHE_DIR, LIBRARY_DIR, resolveBinary } = require('../shared/platform');

const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const TRACK_ID_FORBIDDEN_RE = /[\x00-\x1f\x7f/\\:?#]/;
const URL_SCHEME_RE = /^(?:https?|file|ftp|data|blob):/i;
const STAGING_SWEEP_RE = /\.(?:wav|wav\.part|part)$/i;

const DEFAULT_MAX_DURATION_SEC = 900;
const DEFAULT_MAX_INPUT_BYTES = 300 * 1024 * 1024;
const DEFAULT_FFMPEG_TIMEOUT_MS = 120000;
const MIN_DURATION_SEC = 0.05;
const MAX_STDERR_BYTES = 4096;
const MAX_WAV_SCAN_BYTES = 1024 * 1024;
const MAX_WAV_CHUNKS = 64;

function createStemError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function validateJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw createStemError('INVALID_JOB_ID', 'Invalid jobId format');
  }
  return jobId;
}

function validateTrackId(trackId) {
  if (typeof trackId !== 'string') {
    throw createStemError('INVALID_TRACK_ID', 'trackId must be a string');
  }
  if (trackId.length < 1 || trackId.length > 128) {
    throw createStemError('INVALID_TRACK_ID', 'trackId length out of bounds');
  }
  if (trackId !== trackId.trim()) {
    throw createStemError('INVALID_TRACK_ID', 'trackId must not have surrounding whitespace');
  }
  if (TRACK_ID_FORBIDDEN_RE.test(trackId) || URL_SCHEME_RE.test(trackId)) {
    throw createStemError('INVALID_TRACK_ID', 'trackId contains forbidden characters');
  }
  if (trackId === '.' || trackId.includes('..')) {
    throw createStemError('INVALID_TRACK_ID', 'trackId contains path traversal sequence');
  }
  return trackId;
}

function isPathContained(targetReal, rootReal) {
  if (!targetReal || !rootReal) return false;
  const rel = path.relative(rootReal, targetReal);
  return rel.length > 0 && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function redactDiagnostics(rawText, sensitivePaths = []) {
  let out = String(rawText || '');
  for (const p of sensitivePaths) {
    if (p && typeof p === 'string') {
      out = out.split(p).join('[path]');
    }
  }
  out = out
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
    .replace(/\b(SAPISIDHASH|Bearer)\s+[^\s;,"']+/gi, '$1 [REDACTED]')
    .replace(
      /\b(SAPISID|__Secure-1PAPISID|__Secure-3PAPISID|__Secure-1PSID|__Secure-3PSID|SID|SSID|HSID|APISID|LOGIN_INFO|Cookie|Set-Cookie|Authorization|token|sig|signature|expire|lsig|pot)=([^;\s&"']+)/gi,
      '$1=[REDACTED]'
    );
  if (out.length > MAX_STDERR_BYTES) {
    out = out.slice(0, MAX_STDERR_BYTES);
  }
  return out.trim();
}

async function readExact(fh, buffer, offset, length, position) {
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buffer, offset + total, length - total, position + total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

async function parseWavHeader(filePath) {
  let fh = null;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size < 44) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV file is empty or truncated');
    }
    fh = await fs.promises.open(filePath, 'r');
    const riff = Buffer.alloc(12);
    const riffRead = await readExact(fh, riff, 0, 12, 0);
    if (riffRead < 12) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV header truncated');
    }
    if (riff.toString('ascii', 0, 4) !== 'RIFF' || riff.toString('ascii', 8, 12) !== 'WAVE') {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged output is not a valid RIFF/WAVE file');
    }

    let pos = 12;
    let chunksSeen = 0;
    let fmt = null;
    let dataSize = -1;
    let dataOffset = -1;
    const chunkHdr = Buffer.alloc(8);

    while (pos + 8 <= stat.size && pos <= MAX_WAV_SCAN_BYTES && chunksSeen < MAX_WAV_CHUNKS) {
      chunksSeen++;
      const hdrRead = await readExact(fh, chunkHdr, 0, 8, pos);
      if (hdrRead < 8) break;
      const chunkId = chunkHdr.toString('ascii', 0, 4);
      const chunkSize = chunkHdr.readUInt32LE(4);
      const payloadPos = pos + 8;

      if (chunkId === 'fmt ') {
        if (chunkSize < 16 || payloadPos + 16 > stat.size) {
          throw createStemError('INVALID_AUDIO_OUTPUT', 'Malformed WAV fmt chunk');
        }
        const fmtBuf = Buffer.alloc(16);
        const fmtRead = await readExact(fh, fmtBuf, 0, 16, payloadPos);
        if (fmtRead < 16) {
          throw createStemError('INVALID_AUDIO_OUTPUT', 'Truncated WAV fmt chunk');
        }
        fmt = {
          audioFormat: fmtBuf.readUInt16LE(0),
          channels: fmtBuf.readUInt16LE(2),
          sampleRate: fmtBuf.readUInt32LE(4),
          byteRate: fmtBuf.readUInt32LE(8),
          blockAlign: fmtBuf.readUInt16LE(12),
          bitsPerSample: fmtBuf.readUInt16LE(14)
        };
      } else if (chunkId === 'data') {
        dataOffset = payloadPos;
        dataSize = chunkSize;
        if (fmt) break;
      }

      const paddedSize = chunkSize + (chunkSize & 1);
      if (paddedSize < 0 || payloadPos + paddedSize <= pos) break;
      pos = payloadPos + paddedSize;
    }

    if (!fmt || dataOffset < 0 || dataSize <= 0) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV missing fmt or data chunk');
    }
    if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV is not 16-bit PCM');
    }
    const bytesPerFrame = fmt.channels * (fmt.bitsPerSample / 8);
    if (!bytesPerFrame || !fmt.sampleRate) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV has invalid sample layout');
    }
    const availableBytes = Math.max(0, stat.size - dataOffset);
    const effectiveDataBytes = Math.min(dataSize, availableBytes);
    if (effectiveDataBytes < bytesPerFrame) {
      throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV contains no audio frames');
    }
    const durationSec = effectiveDataBytes / (fmt.sampleRate * bytesPerFrame);
    return {
      audioFormat: fmt.audioFormat,
      channels: fmt.channels,
      sampleRate: fmt.sampleRate,
      bitsPerSample: fmt.bitsPerSample,
      dataOffset,
      dataSize: effectiveDataBytes,
      fileSize: stat.size,
      durationSec
    };
  } finally {
    if (fh) {
      try { await fh.close(); } catch (_) {}
    }
  }
}

async function computeFileSha256(filePath, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(createStemError('ABORTED', 'Source staging aborted'));
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    let done = false;
    const finish = (err, digest) => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(digest);
    };
    const onAbort = () => {
      stream.destroy(createStemError('ABORTED', 'Source staging aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (err) => finish(err));
    stream.on('end', () => finish(null, hash.digest('hex')));
  });
}

async function safeUnlinkContained(targetPath, rootReal) {
  if (!targetPath || !rootReal) return false;
  if (!isPathContained(path.resolve(targetPath), rootReal)) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const lst = await fs.promises.lstat(targetPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return false;
      const parentReal = await fs.promises.realpath(path.dirname(targetPath));
      if (parentReal !== rootReal && !isPathContained(parentReal, rootReal)) return false;
      await fs.promises.unlink(targetPath);
      return true;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return false;
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM') && attempt < 2) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      return false;
    }
  }
  return false;
}

class StemSourceResolver {
  constructor({
    stagingDir,
    serverHelpers = {},
    resolveLocalPathById = null,
    allowedLocalRoots = null,
    ffmpegPath = null,
    cacheDir = CACHE_DIR,
    libraryDir = LIBRARY_DIR,
    downloadsDir = null,
    maxDurationSec = DEFAULT_MAX_DURATION_SEC,
    maxInputBytes = DEFAULT_MAX_INPUT_BYTES,
    ffmpegTimeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS
  } = {}) {
    if (typeof stagingDir !== 'string' || !stagingDir.trim()) {
      throw createStemError('INVALID_CONFIG', 'stagingDir is required');
    }
    this.stagingDir = path.resolve(stagingDir);
    this.serverHelpers = serverHelpers && typeof serverHelpers === 'object' ? serverHelpers : {};
    this.resolveLocalPathById = typeof resolveLocalPathById === 'function' ? resolveLocalPathById : null;
    this.allowedLocalRoots = Array.isArray(allowedLocalRoots) && allowedLocalRoots.length > 0
      ? allowedLocalRoots.filter((r) => typeof r === 'string' && r.trim())
      : null;
    this.ffmpegPath = typeof ffmpegPath === 'string' && ffmpegPath.trim() ? ffmpegPath : null;
    this.cacheDir = cacheDir;
    this.libraryDir = libraryDir;
    this.downloadsDir = downloadsDir;
    this.maxDurationSec = Number.isFinite(maxDurationSec) && maxDurationSec > 0 ? maxDurationSec : DEFAULT_MAX_DURATION_SEC;
    this.maxInputBytes = Number.isFinite(maxInputBytes) && maxInputBytes > 0 ? maxInputBytes : DEFAULT_MAX_INPUT_BYTES;
    this.ffmpegTimeoutMs = Number.isFinite(ffmpegTimeoutMs) && ffmpegTimeoutMs > 0 ? ffmpegTimeoutMs : DEFAULT_FFMPEG_TIMEOUT_MS;
  }

  _throwIfAborted(signal) {
    if (signal && signal.aborted) {
      throw createStemError('ABORTED', 'Source staging aborted');
    }
  }

  async _ensureStagingDirReal() {
    await fs.promises.mkdir(this.stagingDir, { recursive: true });
    return await fs.promises.realpath(this.stagingDir);
  }

  async _validateCandidateFile(candidatePath, { allowedRoots = null, rejectSymlink = false, sourceKind }) {
    if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
      return null;
    }
    let lst;
    try {
      lst = await fs.promises.lstat(candidatePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
      throw createStemError('INVALID_SOURCE_PATH', 'Source path is inaccessible');
    }
    if (rejectSymlink && lst.isSymbolicLink()) {
      throw createStemError('INVALID_SOURCE_PATH', 'Symlink source files are not allowed in managed directories');
    }

    let realPath;
    try {
      realPath = await fs.promises.realpath(candidatePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
      throw createStemError('INVALID_SOURCE_PATH', 'Failed to resolve real source path');
    }

    if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
      const realRoots = [];
      for (const root of allowedRoots) {
        if (typeof root !== 'string' || !root.trim()) continue;
        try {
          realRoots.push(await fs.promises.realpath(root));
        } catch (_) {}
      }
      if (realRoots.length === 0 || !realRoots.some((rootReal) => isPathContained(realPath, rootReal))) {
        throw createStemError('INVALID_SOURCE_PATH', 'Source path escapes allowed directory');
      }
    }

    let stat;
    try {
      stat = await fs.promises.stat(realPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
      throw createStemError('INVALID_SOURCE_PATH', 'Source file cannot be stated');
    }
    if (!stat.isFile()) {
      throw createStemError('INVALID_SOURCE_PATH', 'Source path is not a regular file');
    }
    if (stat.size <= 0) {
      return null;
    }
    if (stat.size > this.maxInputBytes) {
      throw createStemError('INPUT_TOO_LARGE', `Source file exceeds maxInputBytes (${this.maxInputBytes})`);
    }
    return { realPath, sizeBytes: stat.size, sourceKind };
  }

  async _resolveDownloadsRoot() {
    if (typeof this.downloadsDir === 'string' && this.downloadsDir.trim()) {
      return this.downloadsDir;
    }
    if (typeof this.serverHelpers.getDownloadsDir === 'function') {
      const dir = await this.serverHelpers.getDownloadsDir();
      if (typeof dir === 'string' && dir.trim()) return dir;
    }
    return null;
  }

  async _resolveCanonicalSource(trackId, signal) {
    // 1. Local imported track (main-owned lookup or library index)
    if (this.resolveLocalPathById) {
      const localEntry = await this.resolveLocalPathById(trackId);
      this._throwIfAborted(signal);
      if (typeof localEntry === 'string' && localEntry.trim()) {
        const validated = await this._validateCandidateFile(localEntry, {
          allowedRoots: this.allowedLocalRoots,
          sourceKind: 'local'
        });
        if (validated) return validated;
      } else if (localEntry && typeof localEntry === 'object' && typeof localEntry.path === 'string') {
        const roots = typeof localEntry.allowedRoot === 'string' && localEntry.allowedRoot.trim()
          ? [localEntry.allowedRoot]
          : this.allowedLocalRoots;
        const validated = await this._validateCandidateFile(localEntry.path, {
          allowedRoots: roots,
          sourceKind: 'local'
        });
        if (validated) return validated;
      }
    }

    if (typeof this.serverHelpers.getLibraryItemPath === 'function') {
      const libPath = await this.serverHelpers.getLibraryItemPath(trackId);
      this._throwIfAborted(signal);
      if (libPath) {
        const validated = await this._validateCandidateFile(libPath, {
          allowedRoots: [this.libraryDir],
          rejectSymlink: true,
          sourceKind: 'library'
        });
        if (validated) return validated;
      }
    }

    // 2. Cached track
    if (typeof this.serverHelpers.findCachedFile === 'function') {
      const cachedPath = await this.serverHelpers.findCachedFile(trackId);
      this._throwIfAborted(signal);
      if (cachedPath) {
        const validated = await this._validateCandidateFile(cachedPath, {
          allowedRoots: [this.cacheDir],
          rejectSymlink: true,
          sourceKind: 'cache'
        });
        if (validated) return validated;
      }
    }

    // 3. Downloaded track
    const downloadsRoot = await this._resolveDownloadsRoot();
    if (downloadsRoot) {
      if (typeof this.serverHelpers.findDownloadedFileById === 'function') {
        const dlPath = await this.serverHelpers.findDownloadedFileById(trackId);
        this._throwIfAborted(signal);
        if (dlPath) {
          const validated = await this._validateCandidateFile(dlPath, {
            allowedRoots: [downloadsRoot],
            sourceKind: 'download'
          });
          if (validated) return validated;
        }
      } else if (
        typeof this.serverHelpers.findDownloadedFile === 'function' &&
        typeof this.serverHelpers.getTrackMeta === 'function'
      ) {
        const meta = await this.serverHelpers.getTrackMeta(trackId);
        this._throwIfAborted(signal);
        if (meta && (meta.title || meta.artist)) {
          const filename = await this.serverHelpers.findDownloadedFile(meta.title, meta.artist);
          this._throwIfAborted(signal);
          if (filename && typeof filename === 'string' && !filename.includes('\0') && path.basename(filename) === filename) {
            const validated = await this._validateCandidateFile(path.join(downloadsRoot, filename), {
              allowedRoots: [downloadsRoot],
              sourceKind: 'download'
            });
            if (validated) return validated;
          }
        }
      }
    }

    // 4. Remote canonical track (all credentials/cookies stay inside server.js)
    if (typeof this.serverHelpers.resolveAndDownloadTrack === 'function') {
      const remotePath = await this.serverHelpers.resolveAndDownloadTrack(trackId, {
        signal,
        maxInputBytes: this.maxInputBytes
      });
      this._throwIfAborted(signal);
      if (remotePath) {
        const validated = await this._validateCandidateFile(remotePath, {
          allowedRoots: [this.cacheDir],
          rejectSymlink: true,
          sourceKind: 'remote'
        });
        if (validated) return validated;
      }
    }

    throw createStemError('SOURCE_NOT_FOUND', 'No canonical audio source found for track');
  }

  async _runFfmpeg({ ffmpegBin, inputPath, outputPath, sampleRate, channels, signal }) {
    const durationCapSec = Math.ceil(this.maxDurationSec) + 1;
    const args = [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-protocol_whitelist', 'file',
      '-i', inputPath,
      '-t', String(durationCapSec),
      '-vn', '-sn', '-dn',
      '-ac', String(channels),
      '-ar', String(sampleRate),
      '-f', 'wav',
      '-acodec', 'pcm_s16le',
      outputPath
    ];

    await new Promise((resolve, reject) => {
      this._throwIfAborted(signal);
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let stderrBuf = '';
      let proc;

      try {
        proc = spawn(ffmpegBin, args, {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe']
        });
      } catch (err) {
        return reject(createStemError('FFMPEG_SPAWN_FAILED', redactDiagnostics(err.message, [inputPath, outputPath])));
      }

      const killProc = () => {
        if (!proc || proc.exitCode !== null) return;
        try { proc.kill('SIGTERM'); } catch (_) {}
        const hardKill = setTimeout(() => {
          if (proc && proc.exitCode === null) {
            try { proc.kill('SIGKILL'); } catch (_) {}
          }
        }, 1500);
        if (typeof hardKill.unref === 'function') hardKill.unref();
      };

      const onAbort = () => {
        aborted = true;
        killProc();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killProc();
      }, this.ffmpegTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => {
          if (stderrBuf.length < MAX_STDERR_BYTES) {
            stderrBuf += chunk.toString('utf8', 0, MAX_STDERR_BYTES - stderrBuf.length);
          }
        });
      }

      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(createStemError('FFMPEG_SPAWN_FAILED', redactDiagnostics(err.message, [inputPath, outputPath])));
      });

      proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (aborted) {
          return reject(createStemError('ABORTED', 'Source staging aborted'));
        }
        if (timedOut) {
          return reject(createStemError('FFMPEG_TIMEOUT', 'ffmpeg staging timed out'));
        }
        if (code !== 0) {
          const detail = redactDiagnostics(stderrBuf, [inputPath, outputPath]);
          return reject(createStemError(
            'FFMPEG_FAILED',
            detail ? `ffmpeg exited with code ${code}: ${detail}` : `ffmpeg exited with code ${code}`
          ));
        }
        resolve();
      });
    });
  }

  async sweepStagingDir() {
    const stagingReal = await this._ensureStagingDirReal();
    let removedCount = 0;
    let freedBytes = 0;
    let entries = [];
    try {
      entries = await fs.promises.readdir(stagingReal);
    } catch (_) {
      return { removedCount, freedBytes };
    }
    for (const name of entries) {
      if (!STAGING_SWEEP_RE.test(name)) continue;
      if (path.basename(name) !== name || name.includes('\0')) continue;
      const candidate = path.join(stagingReal, name);
      if (!isPathContained(candidate, stagingReal)) continue;
      try {
        const lst = await fs.promises.lstat(candidate);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        const size = lst.size || 0;
        await fs.promises.unlink(candidate);
        removedCount++;
        freedBytes += size;
      } catch (_) {}
    }
    return { removedCount, freedBytes };
  }

  async resolveAndStage({
    jobId,
    trackId,
    targetSampleRate = 44100,
    targetChannels = 2,
    signal
  } = {}) {
    validateJobId(jobId);
    validateTrackId(trackId);

    if (!Number.isInteger(targetSampleRate) || targetSampleRate < 8000 || targetSampleRate > 192000) {
      throw createStemError('INVALID_AUDIO_PARAMS', 'Invalid targetSampleRate');
    }
    if (!Number.isInteger(targetChannels) || (targetChannels !== 1 && targetChannels !== 2)) {
      throw createStemError('INVALID_AUDIO_PARAMS', 'Invalid targetChannels');
    }

    this._throwIfAborted(signal);
    const stagingReal = await this._ensureStagingDirReal();
    const stagedPath = path.join(stagingReal, `${jobId}.wav`);
    const partPath = path.join(stagingReal, `${jobId}.wav.part`);

    if (!isPathContained(stagedPath, stagingReal) || !isPathContained(partPath, stagingReal)) {
      throw createStemError('INVALID_STAGING_PATH', 'Computed staging path escapes stagingDir');
    }

    for (const p of [partPath, stagedPath]) {
      try {
        const lst = await fs.promises.lstat(p);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw createStemError('INVALID_STAGING_PATH', 'Staging target exists and is not a regular file');
        }
      } catch (err) {
        if (err && err.code === 'INVALID_STAGING_PATH') throw err;
        if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
          throw createStemError('INVALID_STAGING_PATH', 'Staging target check failed');
        }
      }
    }

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      await safeUnlinkContained(partPath, stagingReal);
      await safeUnlinkContained(stagedPath, stagingReal);
    };

    try {
      const resolved = await this._resolveCanonicalSource(trackId, signal);
      this._throwIfAborted(signal);

      const ffmpegBin = this.ffmpegPath || resolveBinary('ffmpeg');
      if (!ffmpegBin) {
        throw createStemError('FFMPEG_NOT_FOUND', 'ffmpeg binary not found');
      }

      await safeUnlinkContained(partPath, stagingReal);
      await this._runFfmpeg({
        ffmpegBin,
        inputPath: resolved.realPath,
        outputPath: partPath,
        sampleRate: targetSampleRate,
        channels: targetChannels,
        signal
      });
      this._throwIfAborted(signal);

      const partLstat = await fs.promises.lstat(partPath);
      if (partLstat.isSymbolicLink() || !partLstat.isFile()) {
        throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged part output is not a regular file');
      }

      const wav = await parseWavHeader(partPath);
      if (wav.channels !== targetChannels || wav.sampleRate !== targetSampleRate) {
        throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged WAV format does not match target layout');
      }
      if (wav.durationSec <= MIN_DURATION_SEC) {
        throw createStemError('INVALID_AUDIO_OUTPUT', 'Staged audio duration is too short');
      }
      if (wav.durationSec > this.maxDurationSec) {
        throw createStemError('DURATION_EXCEEDED', `Track duration exceeds maxDurationSec (${this.maxDurationSec})`);
      }

      await fs.promises.rename(partPath, stagedPath);
      this._throwIfAborted(signal);

      const sourceFingerprint = await computeFileSha256(stagedPath, signal);
      this._throwIfAborted(signal);

      const finalStat = await fs.promises.stat(stagedPath);
      return {
        stagedPath,
        sourceFingerprint,
        durationSec: wav.durationSec,
        sampleRate: targetSampleRate,
        channels: targetChannels,
        sizeBytes: finalStat.size,
        sourceKind: resolved.sourceKind,
        cleanup
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}

module.exports = {
  StemSourceResolver,
  validateJobId,
  validateTrackId,
  isPathContained,
  parseWavHeader,
  redactDiagnostics
};
