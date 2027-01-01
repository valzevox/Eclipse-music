// src/renderer/features/sync-transport.js
// JavaScript (UMD) / src/renderer/features/sync-transport.js / Chromium & Node / Eclipse PC
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/sync-core'));
  } else {
    root.EclipseSyncTransport = factory(root.EclipseSyncCore);
  }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function (syncCore) {
  'use strict';

  const CHUNK_THRESHOLD_BYTES = 32 * 1024;
  const CHUNK_TTL_MS = 15 * 1000;
  const MAX_PENDING_CHUNKS = 8;
  const MAX_RECONNECT_MS = 60 * 1000;
  const BASE_RECONNECT_MS = 1000;
  const DEFAULT_ICE_SERVERS = Object.freeze([]);
  const PAIR_TYPES = new Set(['hello', 'pair-challenge', 'pair-proof', 'pair-accept', 'bye']);

  function validateSignalingUrl(rawUrl, opts) {
    const allowInsecureWs = Boolean(opts && opts.allowInsecureWs);
    if (typeof rawUrl !== 'string') return { ok: false, value: '', error: 'Signaling URL must be a string' };
    const trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, value: '', error: 'Signaling URL is empty' };
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_) {
      return { ok: false, value: '', error: 'Invalid signaling URL' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, value: '', error: 'Signaling URL must not contain credentials' };
    }
    if (parsed.protocol === 'wss:') {
      return { ok: true, value: parsed.toString(), error: null };
    }
    if (allowInsecureWs && parsed.protocol === 'ws:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return { ok: true, value: parsed.toString(), error: null };
    }
    return { ok: false, value: '', error: 'Signaling URL must use wss://' };
  }

  function safeDeviceIdFromPeerId(peerId) {
    if (typeof peerId !== 'string') return null;
    if (!peerId.startsWith('eclipse-')) return null;
    const suffix = peerId.slice('eclipse-'.length);
    return syncCore.isValidDeviceId(suffix) ? suffix : null;
  }

  function computeGroupTag(groupId) {
    if (!groupId || !syncCore.isValidGroupId(groupId)) return null;
    return syncCore.sha256(groupId).slice(0, 16);
  }

  function createChunkDecoder(maxBytes, nowFn) {
    const pending = new Map();

    function prune() {
      const now = nowFn();
      for (const [cid, entry] of pending.entries()) {
        if (now - entry.createdAt > CHUNK_TTL_MS) pending.delete(cid);
      }
    }

    return {
      decode(obj) {
        prune();
        if (!obj || typeof obj !== 'object' || obj.type !== '__chunk' || obj.v !== syncCore.SCHEMA_VERSION) {
          return { ready: false, error: 'bad_chunk' };
        }
        const { cid, idx, total, data } = obj;
        if (typeof cid !== 'string' || !cid || cid.length > 64) return { ready: false, error: 'bad_chunk_id' };
        if (!Number.isInteger(idx) || !Number.isInteger(total) || total < 1 || total > 128 || idx < 0 || idx >= total) {
          return { ready: false, error: 'bad_chunk_bounds' };
        }
        if (typeof data !== 'string') return { ready: false, error: 'bad_chunk_data' };

        let entry = pending.get(cid);
        if (!entry) {
          if (pending.size >= MAX_PENDING_CHUNKS) {
            const oldest = pending.keys().next().value;
            if (oldest !== undefined) pending.delete(oldest);
          }
          entry = {
            total,
            parts: new Array(total),
            received: 0,
            bytes: 0,
            createdAt: nowFn()
          };
          pending.set(cid, entry);
        }
        if (entry.total !== total) {
          pending.delete(cid);
          return { ready: false, error: 'chunk_total_mismatch' };
        }
        if (entry.parts[idx] === undefined) {
          entry.bytes += syncCore.utf8ByteLength(data);
          if (entry.bytes > maxBytes) {
            pending.delete(cid);
            return { ready: false, error: 'message_too_large' };
          }
          entry.parts[idx] = data;
          entry.received += 1;
        }
        if (entry.received === entry.total) {
          pending.delete(cid);
          return { ready: true, raw: entry.parts.join(''), error: null };
        }
        return { ready: false, error: null };
      },
      clear() {
        pending.clear();
      }
    };
  }

  function chunkString(raw, cid, chunkSize) {
    const out = [];
    const total = Math.ceil(raw.length / chunkSize);
    for (let i = 0; i < total; i++) {
      out.push(JSON.stringify({
        v: syncCore.SCHEMA_VERSION,
        type: '__chunk',
        cid,
        idx: i,
        total,
        data: raw.slice(i * chunkSize, (i + 1) * chunkSize)
      }));
    }
    return out;
  }

  function createTransport(opts) {
    const o = opts || {};
    const cryptoProvider = o.cryptoProvider;
    if (!cryptoProvider) throw new TypeError('cryptoProvider is required');

    const WebSocketImpl = o.WebSocketImpl || (typeof globalThis !== 'undefined' ? globalThis.WebSocket : undefined);
    const RTCPeerConnectionImpl = o.RTCPeerConnectionImpl || (typeof globalThis !== 'undefined' ? globalThis.RTCPeerConnection : undefined);
    const iceServers = Array.isArray(o.iceServers) ? o.iceServers : DEFAULT_ICE_SERVERS;
    const setTimer = o.setTimeoutImpl || ((fn, ms) => setTimeout(fn, ms));
    const clearTimer = o.clearTimeoutImpl || ((id) => clearTimeout(id));
    const nowFn = o.now || (() => Date.now());
    const rng = o.rng;
    const allowInsecureWs = Boolean(o.allowInsecureWs);
    const maxMessageBytes = Number.isInteger(o.maxMessageBytes) && o.maxMessageBytes > 0
      ? Math.min(o.maxMessageBytes, syncCore.MAX_MESSAGE_BYTES)
      : syncCore.MAX_MESSAGE_BYTES;
    const baseReconnectMs = Number.isFinite(o.baseReconnectMs) && o.baseReconnectMs > 0 ? o.baseReconnectMs : BASE_RECONNECT_MS;
    const maxReconnectMs = Number.isFinite(o.maxReconnectMs) && o.maxReconnectMs > 0 ? o.maxReconnectMs : MAX_RECONNECT_MS;
    const chunkSize = Number.isInteger(o.chunkSize) && o.chunkSize > 256 ? o.chunkSize : CHUNK_THRESHOLD_BYTES;
    const logFn = typeof o.logger === 'function' ? o.logger : () => {};

    const handlers = {
      onStateChange: typeof o.onStateChange === 'function' ? o.onStateChange : () => {},
      onPeerAuthenticated: typeof o.onPeerAuthenticated === 'function' ? o.onPeerAuthenticated : () => {},
      onPeerDisconnected: typeof o.onPeerDisconnected === 'function' ? o.onPeerDisconnected : () => {},
      onMessage: typeof o.onMessage === 'function' ? o.onMessage : () => {},
      onPaired: typeof o.onPaired === 'function' ? o.onPaired : () => {},
      onPairingError: typeof o.onPairingError === 'function' ? o.onPairingError : () => {},
      onRejected: typeof o.onRejected === 'function' ? o.onRejected : () => {}
    };

    let running = false;
    let signalingUrl = '';
    let socket = null;
    let reconnectTimer = null;
    let reconnectAttempt = 0;
    let authState = null;
    let localPeerId = null;
    let state = 'stopped';
    let pairingHost = null; // { code, expiresAt, peerId, timer }
    let pairingJoin = null; // { code, localPeerId, targetPeerId, nonceB, nonceA, hostDeviceId, timer }
    let msgSeq = 0;

    // key: remotePeerId -> session object
    const sessions = new Map();

    function safeLog(level, msg, meta) {
      try {
        const clean = meta !== undefined ? syncCore.redactForLog(meta) : undefined;
        logFn(level, msg, clean);
      } catch (_) {}
    }

    function setState(next) {
      if (state === next) return;
      state = next;
      handlers.onStateChange({ state, signalingConnected: Boolean(socket && socket.readyState === 1), connectedPeers: getAuthenticatedPeerIds() });
    }

    function getAuthenticatedPeerIds() {
      const out = [];
      for (const s of sessions.values()) {
        if (s.state === 'authenticated' && s.remoteDeviceId) out.push(s.remoteDeviceId);
      }
      return out;
    }

    function sendSignal(from, to, signal) {
      if (!socket || socket.readyState !== 1) return false;
      try {
        socket.send(JSON.stringify({ type: 'signal', from, to, signal }));
        return true;
      } catch (_) {
        return false;
      }
    }

    function registerPeerOnSocket(peerId, groupTag) {
      if (!socket || socket.readyState !== 1 || !peerId) return;
      const payload = { type: 'register', peerId };
      if (groupTag) payload.groupTag = groupTag;
      try {
        socket.send(JSON.stringify(payload));
      } catch (_) {}
    }

    function sendRawOnChannel(session, obj) {
      if (!session || !session.dc || session.dc.readyState !== 'open') return false;
      let serialized;
      try {
        serialized = JSON.stringify(obj);
      } catch (_) {
        return false;
      }
      const byteLen = syncCore.utf8ByteLength(serialized);
      if (byteLen > maxMessageBytes) {
        safeLog('warn', 'Dropped outgoing message exceeding max bytes', { byteLen, maxMessageBytes, type: obj && obj.type });
        return false;
      }
      try {
        if (byteLen <= chunkSize) {
          session.dc.send(serialized);
        } else {
          const cid = `c${++msgSeq}-${syncCore.generateNonce({ rng }).slice(0, 8)}`;
          const frames = chunkString(serialized, cid, chunkSize);
          for (let i = 0; i < frames.length; i++) {
            session.dc.send(frames[i]);
          }
        }
        return true;
      } catch (err) {
        safeLog('warn', 'DataChannel send failed', { err });
        return false;
      }
    }

    function closeSession(remotePeerId, reason, sendBye) {
      const session = sessions.get(remotePeerId);
      if (!session) return;
      if (sendBye && session.dc && session.dc.readyState === 'open') {
        try {
          const byePayload = session.isPairing
            ? { v: syncCore.SCHEMA_VERSION, mode: 'pair', type: 'bye', reason: String(reason || 'closed'), ts: nowFn() }
            : {
                v: syncCore.SCHEMA_VERSION,
                type: 'bye',
                groupId: authState ? authState.groupId : '',
                deviceId: authState ? authState.deviceId : '',
                ts: nowFn(),
                reason: String(reason || 'closed')
              };
          if (byePayload.groupId || session.isPairing) {
            session.dc.send(JSON.stringify(byePayload));
          }
        } catch (_) {}
      }
      sessions.delete(remotePeerId);
      session.state = 'closed';
      session.decoder.clear();
      try { if (session.dc && typeof session.dc.close === 'function') session.dc.close(); } catch (_) {}
      try { if (session.pc && typeof session.pc.close === 'function') session.pc.close(); } catch (_) {}
      if (session.wasAuthenticated && session.remoteDeviceId) {
        handlers.onPeerDisconnected({ deviceId: session.remoteDeviceId, peerId: remotePeerId, reason: reason || 'closed' });
      }
      if (running && state !== 'pairing') {
        setState(getAuthenticatedPeerIds().length > 0 ? 'connected' : (socket && socket.readyState === 1 ? 'online' : 'reconnecting'));
      }
    }

    function rejectSession(session, reason) {
      safeLog('warn', 'Rejected peer session', { remotePeerId: session.remotePeerId, remoteDeviceId: session.remoteDeviceId, reason });
      handlers.onRejected({ remotePeerId: session.remotePeerId, remoteDeviceId: session.remoteDeviceId, reason });
      if (session.isPairing && pairingJoin && session.remotePeerId === pairingJoin.targetPeerId) {
        handlers.onPairingError({ reason });
        clearPairingJoin();
      }
      closeSession(session.remotePeerId, reason, true);
    }

    function clearPairingHost() {
      if (!pairingHost) return;
      if (pairingHost.timer) {
        clearTimer(pairingHost.timer);
        pairingHost.timer = null;
      }
      const oldPeerId = pairingHost.peerId;
      pairingHost = null;
      for (const s of Array.from(sessions.values())) {
        if (s.isPairing && s.localPeerId === oldPeerId) {
          closeSession(s.remotePeerId, 'pairing_ended', false);
        }
      }
    }

    function clearPairingJoin() {
      if (!pairingJoin) return;
      if (pairingJoin.timer) {
        clearTimer(pairingJoin.timer);
        pairingJoin.timer = null;
      }
      const oldTarget = pairingJoin.targetPeerId;
      pairingJoin = null;
      if (sessions.has(oldTarget)) {
        closeSession(oldTarget, 'pairing_ended', false);
      }
    }

    function resolveDuplicateSession(newSession, remoteDeviceId) {
      if (!authState || !syncCore.isValidDeviceId(authState.deviceId) || !syncCore.isValidDeviceId(remoteDeviceId)) {
        return true;
      }
      const shouldLocalOffer = syncCore.shouldInitiateConnection(authState.deviceId, remoteDeviceId);
      for (const existing of Array.from(sessions.values())) {
        if (existing === newSession || existing.isPairing || existing.state === 'closed') continue;
        if (existing.remoteDeviceId !== remoteDeviceId) continue;

        // Keep the session whose offerer matches the deterministic tie-breaker.
        if (newSession.isOfferer === shouldLocalOffer && existing.isOfferer !== shouldLocalOffer) {
          closeSession(existing.remotePeerId, 'duplicate_tiebreak', true);
          return true;
        }
        if (existing.isOfferer === shouldLocalOffer && newSession.isOfferer !== shouldLocalOffer) {
          closeSession(newSession.remotePeerId, 'duplicate_tiebreak', true);
          return false;
        }
        if (existing.state === 'authenticated') {
          closeSession(newSession.remotePeerId, 'duplicate_already_connected', true);
          return false;
        }
        closeSession(existing.remotePeerId, 'duplicate_replaced', true);
      }
      return true;
    }

    async function refreshAuthState() {
      if (typeof cryptoProvider.getPeerAuthState === 'function') {
        authState = await cryptoProvider.getPeerAuthState();
      }
      if (authState && authState.configured && syncCore.isValidDeviceId(authState.deviceId)) {
        localPeerId = `eclipse-${authState.deviceId}`;
      } else {
        localPeerId = null;
      }
      return authState;
    }

    function tryPromoteAuthenticated(session) {
      if (session.state === 'authenticated') return;
      if (!session.remoteProofVerified || !session.ackReceived) return;
      session.state = 'authenticated';
      session.wasAuthenticated = true;
      reconnectAttempt = 0;
      safeLog('info', 'Peer authenticated', { remoteDeviceId: session.remoteDeviceId, peerId: session.remotePeerId });
      handlers.onPeerAuthenticated({
        deviceId: session.remoteDeviceId,
        deviceName: session.remoteDeviceName || 'Paired Device',
        peerId: session.remotePeerId
      });
      setState('connected');
    }

    async function handlePairingMessage(session, msg) {
      if (!msg || typeof msg !== 'object' || msg.v !== syncCore.SCHEMA_VERSION || msg.mode !== 'pair' || !PAIR_TYPES.has(msg.type)) {
        rejectSession(session, 'invalid_pairing_schema');
        return;
      }
      if (msg.type === 'bye') {
        if (pairingJoin && session.remotePeerId === pairingJoin.targetPeerId) {
          handlers.onPairingError({ reason: String(msg.reason || 'peer_closed') });
          clearPairingJoin();
        }
        closeSession(session.remotePeerId, msg.reason || 'bye', false);
        return;
      }

      // HOST SIDE
      if (session.pairingRole === 'host') {
        if (!pairingHost || pairingHost.consumed || syncCore.isLinkCodeExpired(pairingHost, nowFn())) {
          rejectSession(session, 'code_expired');
          if (pairingHost && !pairingHost.consumed) clearPairingHost();
          return;
        }
        if (msg.type === 'hello') {
          if (!syncCore.isValidDeviceId(msg.deviceId) || !syncCore.isValidPeerId(msg.peerId) || !syncCore.isValidNonce(msg.nonce)) {
            rejectSession(session, 'invalid_pairing_hello');
            return;
          }
          const challenge = await cryptoProvider.issuePairingChallenge({
            joinerDeviceId: msg.deviceId,
            joinerPeerId: msg.peerId,
            nonceB: msg.nonce
          });
          if (!challenge || !challenge.ok) {
            rejectSession(session, (challenge && challenge.reason) || 'code_expired');
            return;
          }
          session.remoteDeviceId = msg.deviceId;
          session.remoteDeviceName = typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Eclipse Device';
          sendRawOnChannel(session, {
            v: syncCore.SCHEMA_VERSION,
            mode: 'pair',
            type: 'pair-challenge',
            deviceId: challenge.deviceId,
            deviceName: challenge.deviceName,
            nonce: challenge.nonceA,
            ts: challenge.timestampMs
          });
          return;
        }
        if (msg.type === 'pair-proof') {
          if (!session.remoteDeviceId || msg.deviceId !== session.remoteDeviceId || !syncCore.isValidProof(msg.proof)) {
            rejectSession(session, 'invalid_pair_proof');
            return;
          }
          const accepted = await cryptoProvider.verifyPairingAndAccept({
            joinerDeviceId: session.remoteDeviceId,
            joinerName: session.remoteDeviceName,
            joinerPeerId: session.remotePeerId,
            pairProofB: msg.proof
          });
          if (!accepted || !accepted.ok || !accepted.pairAccept) {
            rejectSession(session, (accepted && accepted.reason) || 'code_mismatch');
            return;
          }
          sendRawOnChannel(session, {
            v: syncCore.SCHEMA_VERSION,
            mode: 'pair',
            type: 'pair-accept',
            ...accepted.pairAccept
          });
          const joinerId = session.remoteDeviceId;
          const joinerName = session.remoteDeviceName;
          await refreshAuthState();
          // Immediately mark consumed so the code cannot be reused, then defer close briefly so pair-accept flushes on async DataChannels.
          if (pairingHost) {
            pairingHost.consumed = true;
            if (pairingHost.timer) clearTimer(pairingHost.timer);
            const flushTimer = setTimer(() => clearPairingHost(), 500);
            if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
            pairingHost.timer = flushTimer;
          }
          handlers.onPaired({ role: 'host', deviceId: joinerId, name: joinerName, summary: accepted.summary });
          setState(getAuthenticatedPeerIds().length > 0 ? 'connected' : 'online');
          if (localPeerId && authState && authState.groupId) {
            registerPeerOnSocket(localPeerId, computeGroupTag(authState.groupId));
          }
          if (authState && authState.enabled && syncCore.isValidDeviceId(joinerId) && syncCore.shouldInitiateConnection(authState.deviceId, joinerId)) {
            const connTimer = setTimer(() => {
              if (running) connectToPeer(`eclipse-${joinerId}`).catch(() => {});
            }, 30);
            if (connTimer && typeof connTimer.unref === 'function') connTimer.unref();
          }
          return;
        }
        rejectSession(session, 'unexpected_pairing_type');
        return;
      }

      // JOINER SIDE
      if (session.pairingRole === 'joiner') {
        if (!pairingJoin) {
          closeSession(session.remotePeerId, 'pairing_cancelled', false);
          return;
        }
        if (msg.type === 'pair-challenge') {
          if (!syncCore.isValidDeviceId(msg.deviceId) || !syncCore.isValidNonce(msg.nonce) || typeof msg.ts !== 'number') {
            rejectSession(session, 'invalid_pair_challenge');
            return;
          }
          pairingJoin.nonceA = msg.nonce;
          pairingJoin.hostDeviceId = msg.deviceId;
          session.remoteDeviceId = msg.deviceId;
          session.remoteDeviceName = typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Host Device';
          const proofRes = await cryptoProvider.prepareJoinProof({
            code: pairingJoin.code,
            hostDeviceId: msg.deviceId,
            nonceA: msg.nonce,
            nonceB: pairingJoin.nonceB,
            timestampMs: msg.ts,
            localPeerId: pairingJoin.localPeerId
          });
          if (!proofRes || !proofRes.ok) {
            rejectSession(session, (proofRes && proofRes.reason) || 'proof_error');
            return;
          }
          sendRawOnChannel(session, {
            v: syncCore.SCHEMA_VERSION,
            mode: 'pair',
            type: 'pair-proof',
            deviceId: proofRes.deviceId,
            deviceName: proofRes.deviceName,
            peerId: pairingJoin.localPeerId,
            proof: proofRes.pairProofB,
            ts: nowFn()
          });
          return;
        }
        if (msg.type === 'pair-accept') {
          const code = pairingJoin.code;
          const nonceA = pairingJoin.nonceA;
          const nonceB = pairingJoin.nonceB;
          const res = await cryptoProvider.acceptPairing({
            code,
            nonceA,
            nonceB,
            pairAccept: {
              groupId: msg.groupId,
              groupSecret: msg.groupSecret,
              deviceId: msg.deviceId,
              deviceName: msg.deviceName,
              timestampMs: msg.timestampMs,
              pairProofA: msg.pairProofA
            },
            signalingUrl
          });
          if (!res || !res.ok) {
            rejectSession(session, (res && res.reason) || 'accept_failed');
            return;
          }
          const hostId = msg.deviceId;
          const hostName = typeof msg.deviceName === 'string' ? msg.deviceName.slice(0, 64) : 'Host Device';
          clearPairingJoin();
          await refreshAuthState();
          if (localPeerId && authState && authState.groupId) {
            registerPeerOnSocket(localPeerId, computeGroupTag(authState.groupId));
          }
          handlers.onPaired({ role: 'joiner', deviceId: hostId, name: hostName, summary: res.summary });
          if (authState && authState.enabled && syncCore.isValidDeviceId(hostId)) {
            if (syncCore.shouldInitiateConnection(authState.deviceId, hostId)) {
              connectToPeer(`eclipse-${hostId}`).catch(() => {});
            }
          }
          return;
        }
        rejectSession(session, 'unexpected_pairing_type');
      }
    }

    async function handleGroupMessage(session, rawMsg) {
      await refreshAuthState();
      if (!authState || !authState.configured || !authState.groupId) {
        rejectSession(session, 'no_group');
        return;
      }
      const checked = syncCore.validateMessage(rawMsg, {
        maxBytes: maxMessageBytes,
        expectedGroupId: authState.groupId,
        pairedDeviceIds: authState.pairedDeviceIds
      });
      if (!checked.ok) {
        rejectSession(session, checked.reason || 'invalid_message');
        return;
      }
      const msg = checked.value;
      if (msg.type === 'bye') {
        closeSession(session.remotePeerId, 'peer_bye', false);
        return;
      }

      if (msg.type === 'hello') {
        if (!syncCore.isValidNonce(msg.nonce) || !syncCore.isValidPeerId(msg.peerId)) {
          rejectSession(session, 'invalid_hello');
          return;
        }
        if (session.remoteDeviceId && session.remoteDeviceId !== msg.deviceId) {
          rejectSession(session, 'device_id_changed');
          return;
        }
        session.remoteDeviceId = msg.deviceId;
        session.remoteDeviceName = typeof msg.name === 'string' ? msg.name.slice(0, 64) : 'Paired Device';
        if (!resolveDuplicateSession(session, msg.deviceId)) {
          return;
        }
        const proofRes = await cryptoProvider.computeProof({
          peerId: session.localPeerId,
          nonce: msg.nonce,
          timestampMs: nowFn()
        });
        if (!proofRes || !proofRes.ok) {
          rejectSession(session, (proofRes && proofRes.reason) || 'proof_compute_failed');
          return;
        }
        sendRawOnChannel(session, {
          v: syncCore.SCHEMA_VERSION,
          type: 'proof',
          groupId: proofRes.groupId,
          deviceId: proofRes.deviceId,
          peerId: session.localPeerId,
          nonce: msg.nonce,
          timestampMs: proofRes.timestampMs,
          ts: proofRes.timestampMs,
          proof: proofRes.proof
        });
        return;
      }

      if (msg.type === 'proof') {
        if (!session.sentNonce || msg.nonce.toLowerCase() !== session.sentNonce.toLowerCase()) {
          rejectSession(session, 'nonce_mismatch');
          return;
        }
        if (session.remoteDeviceId && session.remoteDeviceId !== msg.deviceId) {
          rejectSession(session, 'device_id_changed');
          return;
        }
        const verifyRes = await cryptoProvider.verifyProof({
          groupId: msg.groupId,
          deviceId: msg.deviceId,
          peerId: msg.peerId,
          nonce: msg.nonce,
          timestampMs: msg.timestampMs,
          proof: msg.proof,
          checkPaired: true
        });
        if (!verifyRes || !verifyRes.ok) {
          rejectSession(session, (verifyRes && verifyRes.reason) || 'proof_mismatch');
          return;
        }
        session.remoteDeviceId = msg.deviceId;
        session.remoteProofVerified = true;
        sendRawOnChannel(session, {
          v: syncCore.SCHEMA_VERSION,
          type: 'proof-ack',
          groupId: authState.groupId,
          deviceId: authState.deviceId,
          peerId: session.localPeerId,
          nonce: msg.nonce,
          ok: true,
          ts: nowFn()
        });
        tryPromoteAuthenticated(session);
        return;
      }

      if (msg.type === 'proof-ack') {
        if (!session.remoteProofVerified || msg.ok !== true) {
          rejectSession(session, 'ack_before_proof');
          return;
        }
        session.ackReceived = true;
        tryPromoteAuthenticated(session);
        return;
      }

      if (session.state !== 'authenticated') {
        rejectSession(session, 'unauthenticated_message');
        return;
      }
      handlers.onMessage({ deviceId: session.remoteDeviceId, peerId: session.remotePeerId, message: msg });
    }

    function attachDataChannel(session, dc) {
      session.dc = dc;
      dc.onopen = async () => {
        if (session.state === 'closed') return;
        if (session.isPairing) {
          if (session.pairingRole === 'joiner' && pairingJoin) {
            await refreshAuthState();
            const summary = typeof cryptoProvider.getSummary === 'function' ? await cryptoProvider.getSummary() : null;
            const myDeviceId = (authState && authState.deviceId) || (summary && summary.deviceId);
            const myDeviceName = (authState && authState.deviceName) || (summary && summary.deviceName) || 'Eclipse Desktop';
            let ensuredId = myDeviceId;
            if (!ensuredId && typeof cryptoProvider.ensureIdentity === 'function') {
              const idRec = await cryptoProvider.ensureIdentity();
              ensuredId = idRec && idRec.deviceId;
            }
            if (!ensuredId) {
              rejectSession(session, 'no_identity');
              return;
            }
            sendRawOnChannel(session, {
              v: syncCore.SCHEMA_VERSION,
              mode: 'pair',
              type: 'hello',
              deviceId: ensuredId,
              deviceName: myDeviceName,
              peerId: pairingJoin.localPeerId,
              nonce: pairingJoin.nonceB,
              ts: nowFn()
            });
          }
          return;
        }
        await refreshAuthState();
        if (session.state === 'closed') return;
        if (!authState || !authState.configured) {
          closeSession(session.remotePeerId, 'no_group', false);
          return;
        }
        session.sentNonce = syncCore.generateNonce({ rng });
        session.state = 'handshaking';
        sendRawOnChannel(session, {
          v: syncCore.SCHEMA_VERSION,
          type: 'hello',
          groupId: authState.groupId,
          deviceId: authState.deviceId,
          peerId: session.localPeerId,
          name: authState.deviceName,
          nonce: session.sentNonce,
          ts: nowFn()
        });
      };

      dc.onmessage = (evt) => {
        if (session.state === 'closed') return;
        const data = evt && evt.data !== undefined ? evt.data : evt;
        if (typeof data !== 'string') {
          rejectSession(session, 'binary_unsupported');
          return;
        }
        if (syncCore.utf8ByteLength(data) > maxMessageBytes) {
          rejectSession(session, 'message_too_large');
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch (_) {
          rejectSession(session, 'invalid_json');
          return;
        }
        let finalObj = parsed;
        if (parsed && typeof parsed === 'object' && parsed.type === '__chunk') {
          const decoded = session.decoder.decode(parsed);
          if (decoded.error) {
            rejectSession(session, decoded.error);
            return;
          }
          if (!decoded.ready) return;
          if (syncCore.utf8ByteLength(decoded.raw) > maxMessageBytes) {
            rejectSession(session, 'message_too_large');
            return;
          }
          try {
            finalObj = JSON.parse(decoded.raw);
          } catch (_) {
            rejectSession(session, 'invalid_json');
            return;
          }
        }

        const handlerPromise = session.isPairing
          ? handlePairingMessage(session, finalObj)
          : handleGroupMessage(session, finalObj);
        Promise.resolve(handlerPromise).catch((err) => {
          safeLog('warn', 'Message handler error', { err });
          rejectSession(session, 'handler_error');
        });
      };

      dc.onclose = () => {
        if (session.state !== 'closed') {
          closeSession(session.remotePeerId, 'dc_closed', false);
        }
      };

      dc.onerror = () => {
        if (session.state !== 'closed') {
          closeSession(session.remotePeerId, 'dc_error', false);
        }
      };
    }

    function createPeerSession({ remotePeerId, myPeerId, isOfferer, isPairing, pairingRole }) {
      if (typeof RTCPeerConnectionImpl !== 'function') {
        throw new Error('RTCPeerConnection is unavailable in this environment');
      }
      const pc = new RTCPeerConnectionImpl({ iceServers });
      const session = {
        remotePeerId,
        localPeerId: myPeerId,
        isOfferer: Boolean(isOfferer),
        isPairing: Boolean(isPairing),
        pairingRole: pairingRole || null,
        remoteDeviceId: isPairing ? null : safeDeviceIdFromPeerId(remotePeerId),
        remoteDeviceName: null,
        pc,
        dc: null,
        state: 'connecting',
        sentNonce: null,
        remoteProofVerified: false,
        ackReceived: false,
        wasAuthenticated: false,
        decoder: createChunkDecoder(maxMessageBytes, nowFn)
      };
      sessions.set(remotePeerId, session);

      pc.onicecandidate = (evt) => {
        if (evt && evt.candidate && session.state !== 'closed') {
          sendSignal(myPeerId, remotePeerId, { candidate: evt.candidate });
        }
      };

      pc.onconnectionstatechange = () => {
        const st = pc.connectionState;
        if (st === 'failed' || st === 'closed' || st === 'disconnected') {
          if (session.state !== 'closed') {
            closeSession(remotePeerId, `pc_${st}`, false);
          }
        }
      };

      if (isOfferer) {
        const dc = pc.createDataChannel('eclipse-sync', { ordered: true });
        attachDataChannel(session, dc);
      } else {
        pc.ondatachannel = (evt) => {
          const ch = evt && evt.channel ? evt.channel : evt;
          if (ch) attachDataChannel(session, ch);
        };
      }
      return session;
    }

    async function connectToPeer(remotePeerId, optsOverride) {
      const ov = optsOverride || {};
      const isPairing = Boolean(ov.isPairing);
      const myPeerId = ov.myPeerId || localPeerId;
      if (!myPeerId || !remotePeerId || myPeerId === remotePeerId) return false;
      if (!socket || socket.readyState !== 1) return false;
      if (!isPairing) {
        await refreshAuthState();
        const remoteDevId = safeDeviceIdFromPeerId(remotePeerId);
        if (!authState || !authState.configured || !remoteDevId || !authState.pairedDeviceIds.includes(remoteDevId)) {
          return false;
        }
        const existing = sessions.get(remotePeerId);
        if (existing && (existing.state === 'connecting' || existing.state === 'authenticated' || existing.state === 'handshaking')) {
          return true;
        }
        if (existing) closeSession(remotePeerId, 'reconnect', false);
      }
      const session = createPeerSession({
        remotePeerId,
        myPeerId,
        isOfferer: true,
        isPairing,
        pairingRole: isPairing ? 'joiner' : null
      });
      const offer = await session.pc.createOffer();
      await session.pc.setLocalDescription(offer);
      sendSignal(myPeerId, remotePeerId, { sdp: session.pc.localDescription || offer });
      return true;
    }

    async function handleIncomingSignal(msg) {
      const from = msg.from;
      const to = msg.to;
      const signal = msg.signal;
      if (!from || !to || !signal || typeof signal !== 'object') return;

      const isPairHostTarget = Boolean(pairingHost && to === pairingHost.peerId);
      const isPairJoinTarget = Boolean(pairingJoin && to === pairingJoin.localPeerId && from === pairingJoin.targetPeerId);
      const isGroupTarget = Boolean(localPeerId && to === localPeerId);
      if (!isPairHostTarget && !isPairJoinTarget && !isGroupTarget) return;

      let session = sessions.get(from);
      if (signal.sdp && signal.sdp.type === 'offer') {
        if (isPairHostTarget) {
          if (syncCore.isLinkCodeExpired(pairingHost, nowFn())) {
            clearPairingHost();
            return;
          }
          if (session) closeSession(from, 'pairing_retry', false);
          session = createPeerSession({
            remotePeerId: from,
            myPeerId: to,
            isOfferer: false,
            isPairing: true,
            pairingRole: 'host'
          });
        } else if (isGroupTarget) {
          await refreshAuthState();
          const remoteDevId = safeDeviceIdFromPeerId(from);
          if (!authState || !authState.configured || !remoteDevId || !authState.pairedDeviceIds.includes(remoteDevId)) {
            safeLog('warn', 'Ignored signaling offer from unpaired peer', { from });
            handlers.onRejected({ remotePeerId: from, remoteDeviceId: remoteDevId, reason: 'unpaired_device' });
            return;
          }
          if (session && session.state !== 'closed' && session.isOfferer && syncCore.shouldInitiateConnection(authState.deviceId, remoteDevId)) {
            return;
          }
          session = createPeerSession({
            remotePeerId: from,
            myPeerId: to,
            isOfferer: false,
            isPairing: false,
            pairingRole: null
          });
          if (!resolveDuplicateSession(session, remoteDevId)) return;
        } else {
          return;
        }
        await session.pc.setRemoteDescription(signal.sdp);
        const answer = await session.pc.createAnswer();
        await session.pc.setLocalDescription(answer);
        sendSignal(to, from, { sdp: session.pc.localDescription || answer });
        return;
      }

      if (!session || session.state === 'closed') return;
      if (signal.sdp && signal.sdp.type === 'answer') {
        await session.pc.setRemoteDescription(signal.sdp);
      } else if (signal.candidate) {
        await session.pc.addIceCandidate(signal.candidate);
      }
    }

    function scheduleReconnect() {
      if (!running || !signalingUrl || reconnectTimer) return;
      const delay = Math.min(maxReconnectMs, baseReconnectMs * Math.pow(2, reconnectAttempt));
      reconnectAttempt += 1;
      setState('reconnecting');
      reconnectTimer = setTimer(() => {
        reconnectTimer = null;
        if (!running) return;
        openSocket();
      }, delay);
      if (reconnectTimer && typeof reconnectTimer.unref === 'function') reconnectTimer.unref();
    }

    function openSocket() {
      if (!running || !signalingUrl) return;
      if (typeof WebSocketImpl !== 'function') {
        safeLog('warn', 'WebSocket implementation unavailable');
        return;
      }
      if (socket) {
        try { socket.close(); } catch (_) {}
        socket = null;
      }
      setState('connecting');
      let ws;
      try {
        ws = new WebSocketImpl(signalingUrl);
      } catch (err) {
        safeLog('warn', 'Failed to open signaling socket', { err });
        scheduleReconnect();
        return;
      }
      socket = ws;

      ws.onopen = async () => {
        if (socket !== ws || !running) {
          try { ws.close(); } catch (_) {}
          return;
        }
        reconnectAttempt = 0;
        await refreshAuthState();
        if (localPeerId && authState && authState.groupId) {
          registerPeerOnSocket(localPeerId, computeGroupTag(authState.groupId));
        }
        if (pairingHost && !syncCore.isLinkCodeExpired(pairingHost, nowFn())) {
          registerPeerOnSocket(pairingHost.peerId, null);
        }
        if (pairingJoin) {
          registerPeerOnSocket(pairingJoin.localPeerId, null);
          connectToPeer(pairingJoin.targetPeerId, { isPairing: true, myPeerId: pairingJoin.localPeerId }).catch(() => {});
        }
        setState(getAuthenticatedPeerIds().length > 0 ? 'connected' : 'online');
      };

      ws.onmessage = (evt) => {
        if (socket !== ws || !running) return;
        const data = evt && evt.data !== undefined ? evt.data : evt;
        if (typeof data !== 'string') return;
        let msg;
        try {
          msg = JSON.parse(data);
        } catch (_) {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'signal') {
          handleIncomingSignal(msg).catch((err) => {
            safeLog('warn', 'Signal handling error', { err });
          });
        } else if (msg.type === 'peers' && Array.isArray(msg.peers) && authState && authState.configured && authState.enabled) {
          for (const p of msg.peers) {
            const pId = typeof p === 'string' ? p : (p && p.peerId);
            const devId = safeDeviceIdFromPeerId(pId);
            if (!devId || devId === authState.deviceId) continue;
            if (!authState.pairedDeviceIds.includes(devId)) continue;
            if (syncCore.shouldInitiateConnection(authState.deviceId, devId)) {
              connectToPeer(pId).catch(() => {});
            }
          }
        }
      };

      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        if (running) scheduleReconnect();
      };

      ws.onerror = () => {
        safeLog('warn', 'Signaling socket error');
      };
    }

    async function start(urlOverride) {
      const targetUrl = urlOverride !== undefined ? urlOverride : (await refreshAuthState(), authState && authState.signalingUrl);
      if (!targetUrl) {
        setState('unconfigured');
        return { ok: false, reason: 'no_signaling_url' };
      }
      const check = validateSignalingUrl(targetUrl, { allowInsecureWs });
      if (!check.ok) {
        return { ok: false, reason: 'invalid_signaling_url', error: check.error };
      }
      signalingUrl = check.value;
      running = true;
      reconnectAttempt = 0;
      if (reconnectTimer) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      await refreshAuthState();
      openSocket();
      return { ok: true, signalingUrl };
    }

    function stop() {
      running = false;
      if (reconnectTimer) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      clearPairingHost();
      clearPairingJoin();
      for (const peerId of Array.from(sessions.keys())) {
        closeSession(peerId, 'stop', true);
      }
      if (socket) {
        const ws = socket;
        socket = null;
        try { ws.close(); } catch (_) {}
      }
      setState('stopped');
    }

    function notifyNetworkResume() {
      if (!running || !signalingUrl) return;
      reconnectAttempt = 0;
      if (reconnectTimer) {
        clearTimer(reconnectTimer);
        reconnectTimer = null;
      }
      if (!socket || socket.readyState !== 1) {
        openSocket();
      }
    }

    async function startPairingHost() {
      const check = validateSignalingUrl(signalingUrl || (await refreshAuthState(), authState && authState.signalingUrl) || '', { allowInsecureWs });
      if (!check.ok) return { ok: false, reason: 'invalid_signaling_url', error: check.error };
      if (!running) {
        const started = await start(check.value);
        if (!started.ok) return started;
      }
      clearPairingHost();
      const created = await cryptoProvider.createPairingSession();
      if (!created || !created.ok) return { ok: false, reason: (created && created.reason) || 'pairing_failed' };
      const ttl = Math.max(0, created.expiresAt - nowFn());
      const timer = setTimer(() => {
        clearPairingHost();
      }, ttl + 50);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pairingHost = {
        code: created.code,
        createdAtMs: created.createdAtMs || nowFn(),
        expiresAtMs: created.expiresAt,
        expiresAt: created.expiresAt,
        peerId: created.peerId,
        timer
      };
      registerPeerOnSocket(pairingHost.peerId, null);
      return { ok: true, code: created.code, expiresAt: created.expiresAt, peerId: created.peerId };
    }

    async function cancelPairingHost() {
      clearPairingHost();
      if (typeof cryptoProvider.cancelPairingSession === 'function') {
        await cryptoProvider.cancelPairingSession();
      }
      return { ok: true };
    }

    async function pairWithCode(rawCode, urlOverride) {
      const code = syncCore.normalizeLinkCode(rawCode);
      if (!syncCore.isValidLinkCode(code)) {
        return { ok: false, reason: 'invalid_code' };
      }
      const targetUrl = urlOverride !== undefined ? urlOverride : (signalingUrl || (await refreshAuthState(), authState && authState.signalingUrl) || '');
      const check = validateSignalingUrl(targetUrl, { allowInsecureWs });
      if (!check.ok) return { ok: false, reason: 'invalid_signaling_url', error: check.error };
      if (!running || signalingUrl !== check.value) {
        const started = await start(check.value);
        if (!started.ok) return started;
      }
      clearPairingJoin();
      const nonceB = syncCore.generateNonce({ rng });
      const myPeerId = `eclipse-j-${nonceB.slice(0, 16)}`;
      const targetPeerId = `eclipse-link-${code}`;
      const timer = setTimer(() => {
        if (pairingJoin && pairingJoin.targetPeerId === targetPeerId) {
          handlers.onPairingError({ reason: 'pairing_timeout' });
          clearPairingJoin();
        }
      }, 30 * 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pairingJoin = {
        code,
        localPeerId: myPeerId,
        targetPeerId,
        nonceB,
        nonceA: null,
        hostDeviceId: null,
        timer
      };
      if (socket && socket.readyState === 1) {
        registerPeerOnSocket(myPeerId, null);
        await connectToPeer(targetPeerId, { isPairing: true, myPeerId });
      }
      return { ok: true, targetPeerId };
    }

    function sendToPeer(deviceId, msg) {
      const peerId = `eclipse-${deviceId}`;
      const session = sessions.get(peerId);
      if (!session || session.state !== 'authenticated') return false;
      return sendRawOnChannel(session, msg);
    }

    function broadcast(msg) {
      let sent = 0;
      for (const session of sessions.values()) {
        if (session.state !== 'authenticated') continue;
        if (sendRawOnChannel(session, msg)) sent += 1;
      }
      return sent;
    }

    return {
      start,
      stop,
      notifyNetworkResume,
      connectToPeer,
      startPairingHost,
      cancelPairingHost,
      pairWithCode,
      sendToPeer,
      broadcast,
      getAuthenticatedPeerIds,
      getState: () => state,
      isRunning: () => running,
      getReconnectAttempt: () => reconnectAttempt,
      isPairingHostActive: () => Boolean(pairingHost && !pairingHost.consumed && !syncCore.isLinkCodeExpired(pairingHost, nowFn())),
      _sessions: sessions
    };
  }

  return Object.freeze({
    CHUNK_THRESHOLD_BYTES,
    validateSignalingUrl,
    safeDeviceIdFromPeerId,
    computeGroupTag,
    createChunkDecoder,
    createTransport
  });
}));
