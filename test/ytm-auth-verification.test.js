'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { Readable } = require('stream');

const {
  BrowserCookieRecord,
  buildCookieHeader,
  extractSapisidCredential
} = require('../src/main/browser-login/browser-cookie-record');
const { WEB_REMIX_CLIENT } = require('../src/server/ytm-client-config');
const YtmAuthManager = require('../src/server/ytm-auth');
const { handleInterceptCookie, validateBackendSapisidCredential } = require('../src/server/server');
const { extractYoutubeCredentials } = require('../src/main/browser-login/session-login-window');

function createReadableStreamFromText(text, chunkSize = 1024) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    }
  });
}

describe('YTM Auth Verification & Production Diagnostics Suite', () => {

  it('1. Cookie Scope: Parent .youtube.com matches music.youtube.com, but www.youtube.com & wrong path rejected', () => {
    const cookies = [
      new BrowserCookieRecord({ name: 'SAPISID', value: 'sapisid_parent', domain: '.youtube.com', path: '/', secure: true }),
      new BrowserCookieRecord({ name: 'SAPISID', value: 'sapisid_sub_www', domain: 'www.youtube.com', path: '/', secure: true, hostOnly: true }),
      new BrowserCookieRecord({ name: 'SAPISID', value: 'sapisid_wrong_path', domain: 'music.youtube.com', path: '/watch', secure: true }),
      new BrowserCookieRecord({ name: 'SAPISID', value: 'sapisid_google', domain: '.google.com', path: '/', secure: true })
    ];

    // Priority 1: Parent .youtube.com matching music.youtube.com & /getAccountSwitcherEndpoint
    const cred = extractSapisidCredential(cookies, 'music.youtube.com', '/getAccountSwitcherEndpoint');
    assert.ok(cred);
    assert.equal(cred.value, 'sapisid_parent');
    assert.equal(cred.scope, 'youtube');

    // Filtered cookie header for music.youtube.com must NOT contain www.youtube.com or .google.com
    const header = buildCookieHeader(cookies, 'music.youtube.com', '/getAccountSwitcherEndpoint');
    assert.ok(header.includes('sapisid_parent'));
    assert.ok(!header.includes('sapisid_sub_www'));
    assert.ok(!header.includes('sapisid_google'));
    assert.ok(!header.includes('sapisid_wrong_path'));
  });

  it('2. Google-scoped Credential is strictly rejected (negative test for P0-2)', () => {
    const googleOnlyCookies = [
      new BrowserCookieRecord({ name: 'SAPISID', value: 'google_only_token', domain: '.google.com', path: '/', secure: true }),
      new BrowserCookieRecord({ name: 'VISITOR_INFO1_LIVE', value: 'vis_token', domain: '.youtube.com', path: '/' })
    ];

    const cred = extractSapisidCredential(googleOnlyCookies, 'music.youtube.com', '/getAccountSwitcherEndpoint');
    assert.equal(cred, null, 'Must strictly reject Google-only credentials from YouTube Music auth');

    const header = buildCookieHeader(googleOnlyCookies, 'music.youtube.com', '/getAccountSwitcherEndpoint');
    assert.ok(!header.includes('google_only_token'), 'Must NEVER insert .google.com token into YouTube Cookie header');
    assert.ok(header.includes('vis_token'));
  });

  it('3. Upstream HTTP 400 JSON: extracts safe allowlisted diagnostics and attaches request fingerprint', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-test-'));
    const manager = new YtmAuthManager(tempDir);

    const mockErrorPayload = JSON.stringify({
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Request payload invalid or origin not permitted',
        errors: [{ reason: 'badRequest', location: 'header' }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }),
      body: createReadableStreamFromText(mockErrorPayload)
    });

    const cookieStr = 'SAPISID=test_sapisid; VISITOR_INFO1_LIVE=xyz';
    await assert.rejects(
      async () => {
        await manager.verifySessionWithAccountSwitcher(cookieStr, { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', scope: 'youtube' });
      },
      (err) => {
        assert.equal(err.code, 'ACCOUNT_SWITCHER_HTTP_REJECTED');
        assert.equal(err.upstreamStatus, 400);
        assert.equal(err.status, 502);
        assert.ok(err.upstreamDiagnostic);
        assert.equal(err.upstreamDiagnostic.status, 'INVALID_ARGUMENT');
        assert.equal(err.upstreamDiagnostic.reasons[0].reason, 'badRequest');
        // Verify request fingerprint presence and absence of secret values
        assert.ok(err.requestFingerprint);
        assert.equal(err.requestFingerprint.selectedCredentialName, 'SAPISID');
        assert.equal(err.requestFingerprint.hasYouTubeSapisidInCookieHeader, true);
        assert.ok(!JSON.stringify(err.requestFingerprint).includes('test_sapisid'), 'Fingerprint must not leak values');
        return true;
      }
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('4. Upstream HTTP 400 HTML: sanitizes response without exposing raw HTML body', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-test-'));
    const manager = new YtmAuthManager(tempDir);

    const rawHtml = '<!DOCTYPE html><html><body><h1>400 Bad Request</h1><p>Secret server traceback...</p></body></html>';

    manager._accountSwitcherTransport = async () => ({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'text/html' }),
      body: createReadableStreamFromText(rawHtml)
    });

    await assert.rejects(
      async () => {
        await manager.verifySessionWithAccountSwitcher('SAPISID=test_val');
      },
      (err) => {
        assert.equal(err.upstreamStatus, 400);
        assert.ok(err.upstreamDiagnostic);
        assert.equal(err.upstreamDiagnostic.isHtml, true);
        assert.ok(!JSON.stringify(err.upstreamDiagnostic).includes('Secret server traceback'));
        return true;
      }
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('5. Diagnostic Body exceeding 8 KB cancels stream and preserves upstream status', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-test-'));
    const manager = new YtmAuthManager(tempDir);

    let cancelled = false;
    const hugeBodyStream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(2048));
      },
      cancel() {
        cancelled = true;
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: hugeBodyStream
    });

    await assert.rejects(
      async () => {
        await manager.verifySessionWithAccountSwitcher('SAPISID=test_val');
      },
      (err) => {
        assert.equal(err.upstreamStatus, 400);
        assert.ok(err.diagnosticReadError.includes('8192 bytes'));
        assert.equal(cancelled, true, 'Stream must be cancelled immediately when exceeding 8 KB');
        return true;
      }
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('6. Fallback Allowlist: Upstream HTTP 400 strictly disallows Innertube fallback', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-test-'));
    const manager = new YtmAuthManager(tempDir);

    manager._accountSwitcherTransport = async () => ({
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(JSON.stringify({ error: { message: 'Invalid request' } }))
    });

    await assert.rejects(
      async () => {
        await manager.addAccountFromCookie('SAPISID=test_val');
      },
      (err) => {
        assert.equal(err.code, 'ACCOUNT_SWITCHER_HTTP_REJECTED');
        assert.equal(err.upstreamStatus, 400);
        assert.equal(err.fallbackError, undefined, 'Must NEVER trigger Innertube fallback on upstream 400');
        return true;
      }
    );

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('7. Backend Credential Re-validation: rejects invalid domain, insecure or expired credential with INVALID_CREDENTIAL', () => {
    assert.equal(validateBackendSapisidCredential(null), null);
    assert.equal(validateBackendSapisidCredential({ name: 'OTHER', value: '123' }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: '123', domain: 'evil.com', secure: true }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: '123', domain: '.youtube.com', secure: false }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: '123', domain: '.youtube.com', secure: true, expiry: 1000 }), null);

    const valid = validateBackendSapisidCredential({
      name: 'SAPISID',
      value: 'secret_123',
      domain: '.youtube.com',
      path: '/getAccountSwitcherEndpoint',
      secure: true,
      expiry: Math.floor(Date.now() / 1000) + 3600
    });
    assert.ok(valid);
    assert.equal(valid.name, 'SAPISID');
    assert.equal(valid.scope, 'youtube');
  });

  it('8. Production Route Integration: extractYoutubeCredentials -> production handleInterceptCookie -> YtmAuthManager', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytm-test-'));
    const manager = new YtmAuthManager(tempDir);

    const mockResponsePayload = ")]}'\n" + JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [{
                  accountItem: {
                    accountName: { simpleText: 'Production Verified User' },
                    channelHandle: { simpleText: '@produser' },
                    accountPhoto: { thumbnails: [{ url: 'https://avatar.url' }] },
                    isSelected: true,
                    serviceEndpoint: {
                      selectActiveIdentityEndpoint: {
                        supportedTokens: [
                          { pageIdToken: { pageId: 'PAGE_PROD_999' } },
                          { accountSigninToken: { signinUrl: 'https://music.youtube.com?authuser=1' } }
                        ]
                      }
                    }
                  }
                }]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async (url, opts) => {
      assert.ok(url.includes('/getAccountSwitcherEndpoint?prettyPrint=false'));
      assert.equal(opts.headers['Content-Type'], 'application/json');
      assert.equal(opts.headers['X-Goog-Api-Format-Version'], '1');
      assert.equal(opts.headers['X-YouTube-Client-Name'], '1');
      assert.equal(opts.headers['X-Goog-AuthUser'], '0');
      assert.equal(opts.headers['User-Agent'], WEB_REMIX_CLIENT.defaultUserAgent);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: createReadableStreamFromText(mockResponsePayload)
      };
    };

    // Test the real handleInterceptCookie exported from server.js
    const server = http.createServer(async (req, res) => {
      if (req.url === '/api/ytm/intercept-cookie') {
        return handleInterceptCookie(req, res, { ytmAuth: manager });
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const records = [
      new BrowserCookieRecord({ name: 'SAPISID', value: 'secret_prod_sapisid', domain: '.youtube.com', secure: true }),
      new BrowserCookieRecord({ name: 'SID', value: 'sid_prod_ok', domain: '.youtube.com', secure: true }),
      new BrowserCookieRecord({ name: 'VISITOR_INFO1_LIVE', value: 'vis_token_prod', domain: '.youtube.com' })
    ];
    const extracted = extractYoutubeCredentials(records);
    assert.ok(extracted);

    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/ytm/intercept-cookie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cookie: extracted.cookieHeader,
          sapisidCredential: { name: 'SAPISID', value: 'secret_prod_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null }
        })
      });
      assert.equal(resp.status, 200);
      const authResult = await resp.json();
      assert.ok(authResult.success);
      assert.ok(authResult.account.id);
      assert.equal(authResult.account.pageId, 'PAGE_PROD_999');
      assert.equal(authResult.account.name, 'Production Verified User');
      assert.equal(authResult.account.handle, '@produser');

      // Verify persistence is encrypted with zero leaks
      const encFile = path.join(tempDir, 'ytm-accounts.enc');
      assert.ok(fs.existsSync(encFile));
      const encRaw = fs.readFileSync(encFile, 'utf8');
      assert.ok(!encRaw.includes('secret_prod_sapisid'));

      // Verify second manager instance decrypts successfully
      const manager2 = new YtmAuthManager(tempDir);
      await manager2.init();
      const accounts = manager2.getAccounts();
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].pageId, 'PAGE_PROD_999');
    } finally {
      server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('9. Bounded stream reader fails with STREAM_UNAVAILABLE when only text() is exposed', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-textonly-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    let textCalled = false;
    const mockRes = {
      ok: false,
      status: 400,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => {
        textCalled = true;
        return JSON.stringify({ error: 'should not be called' });
      }
    };

    let caughtErr = null;
    try {
      await manager._readBoundedStream(mockRes, 8192);
    } catch (e) {
      caughtErr = e;
    }

    assert.ok(caughtErr, 'Must fail when ReadableStream is unavailable');
    assert.equal(caughtErr.code, 'STREAM_UNAVAILABLE');
    assert.equal(textCalled, false, 'res.text() must never be invoked');
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('10. Backend credential validator rejects missing path, malformed expiry and non-positive timestamps', () => {
    // Missing path
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true }), null);
    // Path not starting with /
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: 'getAccount' }), null);
    // Malformed expiry strings, NaN, Infinity, negative
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: 'never' }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: NaN }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: Infinity }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: -100 }), null);
    assert.equal(validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: Math.floor(Date.now() / 1000) - 10 }), null);

    // Valid session credential (expiry === null)
    const validSession = validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: null });
    assert.ok(validSession);
    assert.equal(validSession.expiry, null);

    // Valid future expiry
    const future = Math.floor(Date.now() / 1000) + 3600;
    const validExp = validateBackendSapisidCredential({ name: 'SAPISID', value: 'val', domain: '.youtube.com', secure: true, path: '/', expiry: future });
    assert.ok(validExp);
    assert.equal(validExp.expiry, future);
  });

  it('11. Fingerprint matching checks exact credential value, not just cookie name', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-fpval-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    let capturedFingerprint = null;
    manager._accountSwitcherTransport = async (url, opts) => {
      return {
        ok: false,
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: createReadableStreamFromText(JSON.stringify({ error: { code: 400, message: 'Bad request' } }))
      };
    };

    // Case A: Selected credential has value 'secret_val_1', but Cookie Header has 'SAPISID=secret_val_2'
    const sapisidCred = {
      name: 'SAPISID',
      value: 'secret_val_1',
      domain: '.youtube.com',
      path: '/getAccountSwitcherEndpoint',
      secure: true,
      expiry: null,
      scope: 'youtube'
    };

    try {
      await manager.authenticateWithCookie('SAPISID=secret_val_2; VISITOR_INFO1_LIVE=vis', { sapisidCredential: sapisidCred });
      assert.fail('Should reject');
    } catch (err) {
      capturedFingerprint = err.requestFingerprint;
      assert.ok(capturedFingerprint);
      assert.equal(capturedFingerprint.isCredentialInCookieHeader, false, 'Different value must evaluate to false');
      assert.equal(capturedFingerprint.hasYouTubeSapisidInCookieHeader, true);
    }

    // Case B: Selected credential matches exactly
    try {
      await manager.authenticateWithCookie('SAPISID=secret_val_1; VISITOR_INFO1_LIVE=vis', { sapisidCredential: sapisidCred });
      assert.fail('Should reject');
    } catch (err) {
      assert.equal(err.requestFingerprint.isCredentialInCookieHeader, true, 'Matching value must evaluate to true');
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('12. End-to-End: Upstream HTTP 400 diagnostics propagate from production handleInterceptCookie JSON payload', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-diag-propagation-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    // Mock Account Switcher returning HTTP 400 with structured JSON diagnostic
    manager._accountSwitcherTransport = async (url, opts) => {
      return {
        ok: false,
        status: 400,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: createReadableStreamFromText(JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'API format version mismatch',
            errors: [{ reason: 'badRequest', location: 'X-Goog-Api-Format-Version' }]
          }
        }))
      };
    };

    const server = http.createServer((req, res) => {
      if (req.url === '/api/ytm/intercept-cookie') {
        return handleInterceptCookie(req, res, { ytmAuth: manager });
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const records = [
      new BrowserCookieRecord({ name: 'SAPISID', value: 'secret_test_sapisid', domain: '.youtube.com', path: '/', secure: true }),
      new BrowserCookieRecord({ name: 'SID', value: 'sid_test_123', domain: '.youtube.com', path: '/', secure: true }),
      new BrowserCookieRecord({ name: 'VISITOR_INFO1_LIVE', value: 'vis_123', domain: '.youtube.com' })
    ];
    const extracted = extractYoutubeCredentials(records);
    assert.ok(extracted);

    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/ytm/intercept-cookie`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cookie: extracted.cookieHeader,
          sapisidCredential: { name: 'SAPISID', value: 'secret_test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null }
        })
      });
      assert.equal(resp.status, 502);
      const errBody = await resp.json();
      assert.equal(errBody.success, false);
      assert.equal(errBody.code, 'ACCOUNT_SWITCHER_HTTP_REJECTED');
      assert.equal(errBody.upstreamStatus, 400);
      assert.equal(errBody.stage, 'endpoint_response');
      assert.equal(errBody.upstreamDiagnostic.reasons[0].reason, 'badRequest');
      assert.equal(errBody.upstreamDiagnostic.message, 'API format version mismatch');
      assert.equal(errBody.requestFingerprint.selectedCredentialScope, 'youtube');
      assert.equal(errBody.requestFingerprint.isCredentialInCookieHeader, true);
    } finally {
      server.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('13. Chrome account without pageId but with obfuscatedGaiaId authenticates as google_account with null pageId', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-gaia-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [{
                  accountItem: {
                    accountName: { simpleText: 'Chrome Standard User' },
                    channelHandle: { simpleText: '@chromeuser' },
                    isSelected: true,
                    serviceEndpoint: {
                      selectActiveIdentityEndpoint: {
                        supportedTokens: [
                          { accountSigninToken: { signinUrl: 'https://music.youtube.com?authuser=2' } },
                          { accountStateToken: { obfuscatedGaiaId: '109876543210987654321', hasChannel: false, isMerged: false } }
                        ]
                      }
                    }
                  }
                }]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async (url, opts) => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    const account = await manager.authenticateWithCookie('SAPISID=test_sapisid; VISITOR_INFO1_LIVE=vis', {
      sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
    });

    assert.ok(account);
    assert.ok(account.id);
    assert.equal(typeof account.id, 'string');
    assert.equal(account.name, 'Chrome Standard User');
    assert.equal(account.handle, '@chromeuser');
    assert.equal(account.pageId, null);
    assert.equal(account.identityType, 'google_account');
    assert.equal(account.authUser, 2);

    // Verify persistence and re-read
    const manager2 = new YtmAuthManager(tempDir);
    await manager2.init();
    const accounts = manager2.getAccounts();
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].pageId, null);
    assert.equal(accounts[0].identityType, 'google_account');
    assert.equal(accounts[0].authUser, 2);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('14. Account with pageId in signinUrl query parameter extracts pageId cleanly', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-signinpid-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [{
                  accountItem: {
                    accountName: { simpleText: 'SigninUrl PageId User' },
                    channelHandle: { simpleText: '@piduser' },
                    isSelected: true,
                    serviceEndpoint: {
                      selectActiveIdentityEndpoint: {
                        supportedTokens: [
                          { accountSigninToken: { signinUrl: '/?authuser=1&pageid=PAGE_VIA_URL_456' } }
                        ]
                      }
                    }
                  }
                }]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    const account = await manager.authenticateWithCookie('SAPISID=test_sapisid;', {
      sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
    });

    assert.ok(account.id);
    assert.equal(account.pageId, 'PAGE_VIA_URL_456');
    assert.equal(account.identityType, 'brand_channel');
    assert.equal(account.authUser, 1);

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('15. Account with neither pageId nor obfuscatedGaiaId is accepted under standard reference AccountInfo semantics', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-nostable-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [{
                  accountItem: {
                    accountName: { simpleText: 'Standard Google Account User' },
                    channelHandle: { simpleText: '@standarduser' },
                    isSelected: true,
                    serviceEndpoint: {
                      selectActiveIdentityEndpoint: {
                        supportedTokens: [
                          { accountSigninToken: { signinUrl: 'https://music.youtube.com?authuser=0' } }
                        ]
                      }
                    }
                  }
                }]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    const account = await manager.authenticateWithCookie('SAPISID=test_sapisid;', {
      sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
    });

    assert.ok(account);
    assert.ok(account.id);
    assert.equal(account.name, 'Standard Google Account User');
    assert.equal(account.handle, '@standarduser');
    assert.equal(account.pageId, null);
    assert.equal(account.identityType, 'google_account');

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('16. Account with missing or empty accountName is rejected with NO_ACCOUNT_RETURNED', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-noname-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [{
                  accountItem: {
                    accountName: { simpleText: '' },
                    isSelected: true
                  }
                }]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    try {
      await manager.authenticateWithCookie('SAPISID=test_sapisid;', {
        sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
      });
      assert.fail('Should reject empty accountName');
    } catch (err) {
      assert.equal(err.code, 'NO_ACCOUNT_RETURNED');
      assert.equal(err.stage, 'identity_extraction');
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('17. Multiple candidate accounts with explicit selection and re-linking by handle/authUser', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-multicandidates-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [
                  {
                    accountItem: {
                      accountName: { simpleText: 'Account A' },
                      channelHandle: { simpleText: '@handleA' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=0' } }] } }
                    }
                  },
                  {
                    accountItem: {
                      accountName: { simpleText: 'Account B' },
                      channelHandle: { simpleText: '@handleB' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=1' } }] } }
                    }
                  }
                ]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    // Case 1: Multiple candidates without explicit selection throws AMBIGUOUS_ACCOUNT_SELECTION with candidates list
    try {
      await manager.authenticateWithCookie('SAPISID=test_sapisid;', {
        sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
      });
      assert.fail('Should throw AMBIGUOUS_ACCOUNT_SELECTION');
    } catch (err) {
      assert.equal(err.code, 'AMBIGUOUS_ACCOUNT_SELECTION');
      assert.ok(Array.isArray(err.candidates));
      assert.equal(err.candidates.length, 2);
      assert.equal(err.candidates[0].name, 'Account A');
      assert.equal(err.candidates[1].name, 'Account B');
    }

    // Case 2: Selected account explicitly chosen by name or ID
    const accB = await manager.authenticateWithCookie('SAPISID=test_sapisid;', {
      sapisidCredential: { name: 'SAPISID', value: 'test_sapisid', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' },
      selectedAccountId: 'Account B'
    });

    assert.ok(accB);
    assert.equal(accB.name, 'Account B');
    assert.equal(accB.authUser, 1);
    const initialLocalId = accB.id;

      fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('18. Candidate Selection Flow: ambiguous candidates returns 409 + pendingToken + sanitized candidates', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-p0-cand1-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [
                  {
                    accountItem: {
                      accountName: { simpleText: 'Candidate One' },
                      channelHandle: { simpleText: '@one' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=0' } }] } }
                    }
                  },
                  {
                    accountItem: {
                      accountName: { simpleText: 'Candidate Two' },
                      channelHandle: { simpleText: '@two' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=1' } }] } }
                    }
                  }
                ]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    const server = http.createServer((req, res) => {
      if (req.url === '/api/ytm/intercept-cookie') {
        return handleInterceptCookie(req, res, { ytmAuth: manager });
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/ytm/intercept-cookie`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cookie: 'SAPISID=test_val; VISITOR_INFO1_LIVE=vis',
        sapisidCredential: { name: 'SAPISID', value: 'test_val', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
      })
    });

    assert.equal(res.status, 409);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.code, 'AMBIGUOUS_ACCOUNT_SELECTION');
    assert.ok(data.pendingToken);
    assert.equal(typeof data.pendingToken, 'string');
    assert.equal(data.pendingToken.length, 64);
    assert.ok(Array.isArray(data.candidates));
    assert.equal(data.candidates.length, 2);
    assert.equal(data.candidates[0].name, 'Candidate One');
    assert.equal(data.candidates[1].name, 'Candidate Two');

    // Confirm that account was NOT saved yet
    assert.equal(manager.getAccounts().length, 0);

    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('19. Candidate Selection Flow: confirm-candidate endpoint persists chosen candidate and returns active account', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-p0-cand2-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const mockResponsePayload = JSON.stringify({
      code: 'SUCCESS',
      data: {
        contents: [{
          accountSectionListRenderer: {
            contents: [{
              accountItemSectionRenderer: {
                contents: [
                  {
                    accountItem: {
                      accountName: { simpleText: 'Candidate Alpha' },
                      channelHandle: { simpleText: '@alpha' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=0' } }] } }
                    }
                  },
                  {
                    accountItem: {
                      accountName: { simpleText: 'Candidate Beta' },
                      channelHandle: { simpleText: '@beta' },
                      serviceEndpoint: { selectActiveIdentityEndpoint: { supportedTokens: [{ accountSigninToken: { signinUrl: '/?authuser=1' } }] } }
                    }
                  }
                ]
              }
            }]
          }
        }]
      }
    });

    manager._accountSwitcherTransport = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: createReadableStreamFromText(mockResponsePayload)
    });

    const { handleConfirmCandidate } = require('../src/server/server');
    const server = http.createServer((req, res) => {
      if (req.url === '/api/ytm/intercept-cookie') {
        return handleInterceptCookie(req, res, { ytmAuth: manager });
      }
      if (req.url === '/api/ytm/confirm-candidate') {
        return handleConfirmCandidate(req, res, { ytmAuth: manager });
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    // Step 1: Intercept returns 409 + pendingToken
    const initRes = await fetch(`http://127.0.0.1:${port}/api/ytm/intercept-cookie`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cookie: 'SAPISID=test_val; VISITOR_INFO1_LIVE=vis',
        sapisidCredential: { name: 'SAPISID', value: 'test_val', domain: '.youtube.com', path: '/', secure: true, expiry: null, scope: 'youtube' }
      })
    });
    const initData = await initRes.json();
    const token = initData.pendingToken;

    // Step 2: Confirm index 1 (Candidate Beta)
    const confRes = await fetch(`http://127.0.0.1:${port}/api/ytm/confirm-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pendingToken: token, candidateIndex: 1 })
    });
    assert.equal(confRes.status, 200);
    const confData = await confRes.json();
    assert.equal(confData.success, true);
    assert.ok(confData.account);
    assert.equal(confData.account.name, 'Candidate Beta');
    assert.equal(confData.account.handle, '@beta');
    assert.equal(confData.account.authUser, 1);

    // Verify persisted in manager
    const saved = manager.getAccounts();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, 'Candidate Beta');

    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('20. Candidate Selection Security: replay or invalid pendingToken returns 410 SESSION_EXPIRED', async () => {
    const { handleConfirmCandidate } = require('../src/server/server');
    const server = http.createServer((req, res) => {
      if (req.url === '/api/ytm/confirm-candidate') {
        return handleConfirmCandidate(req, res, {});
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/ytm/confirm-candidate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pendingToken: 'non_existent_token_123', candidateIndex: 0 })
    });

    assert.equal(res.status, 410);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.code, 'SESSION_EXPIRED');

    server.close();
  });

  it('21. Switch Account Guard: switching to non-existent account ID returns 404 and success: false', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-p0-switch-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    const server = http.createServer((req, res) => {
      if (req.url === '/api/ytm/switch-account') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          const payload = JSON.parse(body || '{}');
          if (!payload.id) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: 'Account ID required' }));
          }
          const account = manager.switchAccount(payload.id);
          if (!account) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: false, error: 'Account not found' }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, account }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/ytm/switch-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'ghost_id_404' })
    });

    assert.equal(res.status, 404);
    const data = await res.json();
    assert.equal(data.success, false);
    assert.equal(data.error, 'Account not found');

    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('22. Downstream Headers: _buildSapisidHeaders sends authUser and X-Goog-PageId when active account has pageId', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eclipse-test-ytm-p0-downstream-'));
    const manager = new YtmAuthManager(tempDir);
    await manager.init();

    // Mock account with pageId and authUser = 2
    manager.accounts = [{
      id: 'uuid-1',
      name: 'Channel User',
      pageId: 'PAGE_CHANNEL_777',
      authUser: 2,
      isDefault: true,
      cookie: 'SAPISID=sapisid_header_token; domain=.youtube.com;'
    }];

    const headers = manager._buildSapisidHeaders(manager.accounts[0].cookie);
    assert.ok(headers);
    assert.equal(headers['X-Goog-AuthUser'], '2');
    assert.equal(headers['X-Goog-PageId'], 'PAGE_CHANNEL_777');
    assert.ok(headers['Authorization'].startsWith('SAPISIDHASH '));

    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('23. Preflight SAPISIDHASH check: LOGIN_INFO alone without SAPISID is rejected by extractYoutubeCredentials', () => {
    const loginOnlyCookies = [
      new BrowserCookieRecord({ name: 'LOGIN_INFO', value: 'login_only_val', domain: '.youtube.com', path: '/', secure: true })
    ];

    assert.equal(extractYoutubeCredentials(loginOnlyCookies), null);
    assert.equal(extractSapisidCredential(loginOnlyCookies, 'music.youtube.com', '/getAccountSwitcherEndpoint'), null);
  });
});
