# Unified Integration Connection Center & Auth Architecture

> **Scope:** Describes the live authentication, session vault, pairing, and IPC architecture for **YouTube Music**, **Spotify**, and **SoundCloud** in Eclipse PC. This document covers **account connection** (`Connect`) separately from **public playlist import** (`Import`).

## 1. Unified Integration Connection Center

The renderer dialog (`#integration-center-dialog`, controller `src/renderer/modules/integration-center.js`, exposed as `window.IntegrationCenter`) manages all three provider connections under a single lifecycle contract.

### 1.1 12-State Model

Both Main (`IntegrationState` in `src/main/browser-login/external-session-service.js`) and Renderer (`STATES` in `src/renderer/modules/integration-center.js`) share the same 12 canonical states:

| State | Tone | Meaning |
|---|---|---|
| `DISCONNECTED` | `idle` | No active session stored or verified for the provider. |
| `CONFIG_REQUIRED` | `warning` | Missing required public config (Spotify Client ID or SoundCloud broker URL). |
| `READY` | `ready` | Prerequisite config is valid; user can start sign-in. |
| `OPENING_BROWSER` | `pending` | Launching the user's external system browser. |
| `WAITING_FOR_USER` | `pending` | Waiting for user action in an interactive sign-in window. |
| `WAITING_FOR_CALLBACK` | `pending` | Loopback OAuth server is listening for `http://127.0.0.1:<port>/callback`. |
| `PAIRING` | `pending` | Ephemeral loopback pairing server is waiting for Eclipse Connect extension POST. |
| `VERIFYING` | `pending` | Validating received credentials or refreshing tokens against official APIs. |
| `CONNECTED` | `connected` | Session is verified and active. |
| `REAUTH_REQUIRED` | `warning` | Stored session expired, was revoked, or is a preserved legacy `sp_dc` web session. |
| `CANCELLED` | `idle` | User cancelled or superseded an in-flight sign-in / pairing attempt. |
| `ERROR` | `error` | Transient network/upstream error, rate limit, storage error, or verification failure. |

In the renderer, `normalizeState()` maps provider-specific status aliases into this canonical set:

- `BLOCKED_CONFIG`, `NOT_CONFIGURED` -> `CONFIG_REQUIRED`
- `UNPAIRED` -> `DISCONNECTED`
- `READY_CONNECTED` -> `CONNECTED`
- `SIGNING_IN` -> `WAITING_FOR_CALLBACK`
- `EXPIRED` -> `REAUTH_REQUIRED`
- `CANCELED` -> `CANCELLED`

### 1.2 `operationId` Correlation & Stale-Event Rejection

Concurrent sign-in starts, cancellations, and refreshes are fenced so stale async results never overwrite newer UI or Main state:

- **Renderer (`src/renderer/modules/integration-center.js`):**
  - Generates per-action IDs via `createOperationId(provider)` (`<provider>-<timestamp>-<counter>-<random>`).
  - Tracks cancelled IDs in `cancelledOpIds` (bounded FIFO set, `MAX_CANCELLED_OP_HISTORY = 40`).
  - `isEventStale(provider, payload)` drops pushed events whose `operationId` is missing, present in `cancelledOpIds`, or does not match the current `models[provider].operationId`.
  - Per-provider `statusFetchSeq` increments on user actions so late polling responses cannot clobber newer state.
- **Main services:**
  - `BrowserLoginService`, `ExternalSessionService`, and `SoundCloudAuthService` each maintain a monotonic `_generation` counter and `_activeOperationId`.
  - Starting a new flow or cancelling increments `_generation`, tears down any active loopback server/timer/abort controller, and discards results from superseded generations.

### 1.3 Separation of `Connect` vs Public `Import`

Account connection and public playlist link import are intentionally decoupled:

- **Connect (`#integration-center-dialog`):** Authenticates an account for personal library access and verification. No playlist URL import happens inside Connect.
- **Public Import (separate modals):** Handled via dedicated UI triggers (`btn-open-ytm-import`, `btn-open-spotify-import`, `btn-open-sc-import`) that close the Connection Center and open the existing import modals. Public playlist links do not require account OAuth.
- **Removed legacy server routes:** The backend server no longer exposes `/api/spotify-auth-start`, `/api/spotify-callback`, or `/api/spotify-library` (verified returning `404` in `test/smoke.test.js` and absent in `src/server/server.js` via `test/spotify-auth.test.js`). Legacy `/api/spotify-import` returns `410`.

---

## 2. Provider Authentication Architecture

| Provider | Auth Protocol | Client Config | Credential Store | Main Service | API / Verifier | Current Status |
|---|---|---|---|---|---|---|
| **YouTube Music** | External system browser + Eclipse Connect MV3 loopback pairing (or Gecko opaque `profileId` cookie import) | None (pinned Chromium ext ID `dlpjpcmoblibaemmceehdaffmkkfkjne`) | `<dataDir>/ytm-accounts.enc` (separate from external vault) | `src/main/browser-login/browser-login-service.js` + `src/server/ytm-auth.js` | `POST http://127.0.0.1:38472/api/ytm/intercept-cookie` (`SAPISIDHASH`), `GET /api/ytm/auth-status`, `GET /api/ytm/accounts` | Supported (Chromium extension pairing; Firefox packaged builds limited — see §4 & §9) |
| **Spotify** | Official OAuth 2.0 Authorization Code + PKCE (`S256`) via system browser + loopback callback | Public 32-char hex `spotifyClientId` in `<userData>/integration-config.json` | `<userData>/external-session.vault.json` under `providers.spotify` (v3) | `src/main/browser-login/external-session-service.js` + `src/main/browser-login/external-pkce-auth.js` | `src/main/browser-login/external-session-verifier.js` (`GET /v1/me`) + `src/main/browser-login/external-api-client.js` (`https://api.spotify.com/v1`) | Supported with user-supplied Client ID (legacy `sp_dc` read-only preserved as `REAUTH_REQUIRED`) |
| **SoundCloud** | OAuth 2.1 + PKCE via confidential Eclipse OAuth broker server | `ECLIPSE_SOUNDCLOUD_BROKER_URL` or `soundcloudBrokerUrl` in `<userData>/integration-config.json` | `<userData>/external-session.vault.json` under `providers.soundcloud` (v3) | `src/main/external-session/soundcloud-auth-service.js` | `src/main/external-session/soundcloud-api-client.js` (`https://api.soundcloud.com`, `Authorization: OAuth <token>`) | **`BLOCKED_CONFIG`** until a broker server is deployed and configured (see §7) |

Google Data OAuth (`<dataDir>/google-oauth.enc`) is stored and reported independently from `ytmConnected` (see §6).

---

## 3. Spotify OAuth PKCE Configuration

### 3.1 Public Client ID (`integration-config.json`)

Spotify PKCE uses a **public, non-secret** Client ID managed by `IntegrationConfig` (`src/main/browser-login/integration-config.js`):

- **File path:** `<userData>/integration-config.json` (`DEFAULT_CONFIG_FILENAME = 'integration-config.json'`, `CONFIG_SCHEMA_VERSION = 1`).
- **Validation:** `SPOTIFY_CLIENT_ID_RE = /^[a-f0-9]{32}$/i` (32-character hexadecimal string). Invalid values return `PKCE_CLIENT_ID_INVALID`.
- **Write safety:** Atomic temp file (`mode: 0o600`) -> `fsyncSync` -> `chmodSync(0o600)` -> `renameSync`.
- **Strict non-secret guard:** Only `ALLOWED_PUBLIC_KEYS` (`spotifyClientId`, `soundcloudBrokerUrl`) may be written. Keys matching `FORBIDDEN_SECRET_KEYS` (including `clientSecret`, `client_secret`, `accessToken`, `access_token`, `refreshToken`, `refresh_token`, `secret`, `token`, `cookie`, `cookies`, `spDc`, `sp_dc`, `password`, `apiKey`, `api_key`, `authorization`, `oauthToken`, `oauth_token`) throw `INTEGRATION_CONFIG_SECRET_FORBIDDEN`.
- **IPC:** `external-session:get-config` and `external-session:set-client-id` (`src/main/preload.js` / `src/main/main.js`).

### 3.2 Loopback Redirect URI Rules

`ExternalPkceAuth` (`src/main/browser-login/external-pkce-auth.js`) starts a temporary local callback server bound strictly to `127.0.0.1`:

- **Format:** `http://127.0.0.1:<ephemeral-port>/callback` (defaults to `port = 0` so the OS picks a free ephemeral port; configurable positive port returns `PKCE_PORT_IN_USE` on `EADDRINUSE`).
- **Never `localhost`:** Both the listener bind address (`127.0.0.1`) and constructed `redirect_uri` use the explicit IPv4 loopback literal `127.0.0.1`, never `localhost`.
- **Callback hardening:**
  - Exact pathname match (`this.callbackPath`, default `/callback`); other paths return `404`.
  - Duplicate `code` or `state` query parameters are rejected (`400`, `PKCE_DUPLICATE_PARAMS`).
  - `state` is a 32-byte random base64url nonce verified with `crypto.timingSafeEqual` (`400`, `PKCE_STATE_MISMATCH`).
  - Single-use callback: replays receive `409`.
  - Callback timeout defaults to `180000` ms (`PKCE_TIMEOUT`).
- **PKCE parameters:** 64-byte random base64url `codeVerifier`, SHA-256 `codeChallenge` (`code_challenge_method=S256`), HTTPS-only `authorizeUrl` (`https://accounts.spotify.com/authorize`) and `tokenUrl` (`https://accounts.spotify.com/api/token`).
- **Token storage & refresh:** Only `refreshToken` (plus public metadata and `clientId`) is persisted in Vault v3 when a real 32-hex `clientId` is present; `accessToken` is kept in memory and refreshed via a single-flight lock (`_refreshPromise`, 30s expiry skew).

### 3.3 Scope Separation

Scoping follows least privilege in `src/main/browser-login/external-pkce-auth.js`:

| Mode | Constant | Scopes Requested |
|---|---|---|
| Basic identity (default) | `DEFAULT_SCOPES` | `user-read-private` |
| Opt-in library read (`#ic-sp-include-library`, `includeLibraryScopes: true`) | `DEFAULT_SCOPES` + `LIBRARY_SCOPES` (`LIBRARY_EXPORT_SCOPES` alias) | `user-read-private`, `user-library-read`, `playlist-read-private` |

Playback/control scopes in `DISALLOWED_PLAYBACK_SCOPES` are unconditionally stripped even if passed by callers:

- `streaming`
- `user-read-playback-state`
- `user-modify-playback-state`
- `user-read-currently-playing`
- `app-remote-control`

---

## 4. YouTube Music Browser Handoff & Eclipse Connect Pairing

### 4.1 External System-Browser Handoff

YouTube Music sign-in never opens an embedded Electron cookie-harvesting window. `BrowserLoginService.getSystemBrowserTargetUrl()` resolves `SYSTEM_BROWSER_TARGET_URLS[BrowserLoginTarget.YOUTUBE]` (`src/main/browser-login/browser-login-targets.js`) to:

- `https://music.youtube.com/`

This URL is launched in the user's default system browser via `shell.openExternal`.

### 4.2 Eclipse Connect MV3 Extension

Manifest: `src/extensions/eclipse-connect/manifest.json` (Manifest V3, version `1.0.2`), packaged to `dist/extension/eclipse-connect.zip` by `npm run build:extension` (`predist` hook and release CI).

- **Permissions:**
  - `optional_permissions`: `["cookies"]`
  - `host_permissions`: `["*://*.youtube.com/*", "*://*.google.com/*"]`
  - `optional_host_permissions`: `["http://127.0.0.1/*", "https://open.spotify.com/*", "https://accounts.spotify.com/*", "https://spotify.com/*"]`
- **Privacy:** Reads cookies only when the user explicitly clicks **Connect to Eclipse**; does not store cookies in `chrome.storage` or on disk.

### 4.3 Loopback Pairing Server Security

`BrowserPairingServer` (`src/main/browser-login/browser-pairing-server.js`) binds to `127.0.0.1:0` and handles `POST /api/extension/pair`:

- **Loopback socket & `Host` checks:** Accepts only `127.0.0.1`, `::1`, or `::ffff:127.0.0.1` remote addresses and `Host` headers matching `127.0.0.1:<port>` or `localhost:<port>`.
- **Single-use pairing nonce:** 32-byte random hex (`64` hex chars) passed via `X-Eclipse-Nonce` and verified with `crypto.timingSafeEqual`.
- **Expiration & replay protection:** Default `timeoutMs = 120000` (2 minutes); single-use `consumed` flag rejects replays with `PAIRING_REPLAYED`.
- **Abuse limits:** `MAX_BODY_BYTES = 512 * 1024`, `maxRedeemAttempts = 5` invalid-nonce lockout (HTTP `429` + auto-close), and IP rate limit of `20` requests per `60000` ms window.
- **CORS:** `OPTIONS` preflight returns `204` only for validated origins, allowing `POST, OPTIONS` and headers `Content-Type, X-Eclipse-Nonce`.
- **Verification & redaction:** `BrowserLoginService.authenticateWithRecords()` requires `SAPISID`, `__Secure-1PAPISID`, or `__Secure-3PAPISID` to sign `SAPISIDHASH` (rejecting `LOGIN_INFO`-only payloads), forwards records to `http://127.0.0.1:38472/api/ytm/intercept-cookie`, and redacts cookie values from rejection messages.

### 4.4 Pinned Chromium Extension ID & Firefox Packaged Limitation

- **Pinned Chromium ID:** `DEFAULT_TRUSTED_CHROME_EXTENSION_ID = 'dlpjpcmoblibaemmceehdaffmkkfkjne'` (`src/main/browser-login/browser-login-targets.js`).
- **Key provenance:** Derived via SHA-256 of the **public** RSA-2048 SubjectPublicKeyInfo (`key` field) in `src/extensions/eclipse-connect/manifest.json` (private signing key discarded; no private material is stored in the repository).
- **Origin enforcement (`isValidOrigin()`):**
  - Packaged builds (`app.isPackaged === true`): Main passes `allowedExtensionIds: [DEFAULT_TRUSTED_CHROME_EXTENSION_ID]`. Arbitrary `chrome-extension://` or `moz-extension://` origins are rejected (`ORIGIN_REJECTED`), and `Origin: null` is always denied.
  - Development builds (`isPackaged === false`): `allowNullOriginInDev` defaults to `true`, and unconfigured allowlists permit syntactically valid extension origins for local testing.
- **Firefox limitation:** Firefox assigns a random per-install UUID in `moz-extension://<uuid>/` origins that cannot be statically pinned via `gecko.id`. Consequently, packaged builds do **not** wildcard-allow `moz-extension://` origins; extension pairing in packaged builds is supported only on Chromium-based browsers (Chrome, Edge, Brave) carrying the pinned ID. Non-extension Gecko profiles with readable cookie stores (`type === 'gecko' && !requiresExtension`) remain importable via opaque `profileId`.

---

## 5. Browser-Profile Opaque `profileId` Security

`BrowserProfileRepository` (`src/main/browser-login/browser-profile-repository.js`) prevents raw filesystem profile paths from ever crossing IPC to the renderer:

- **Main-only path map:** `_internalProfiles` (`Map`) holds raw `profilePath` records solely in Main memory.
- **Opaque IDs:** Each discovery pass generates `prof_<discoveryEpoch>_<index>_<24-hex-chars>` (`createOpaqueProfileId`).
- **Sanitized IPC projection:** `getProfiles()` returns only `{ profileId, target, browser, type, profileName, displayName, label, isDefault, requiresExtension, status }`.
- **Fail-closed IPC validation:** `browser-login:import-profile` (`src/main/main.js:2428-2438`) rejects non-object payloads, arrays, or any payload containing `'profilePath'`. `BrowserLoginService.importFromProfileId()` and `BrowserProfileRepository.importSelectedProfile()` also reject raw objects and stale/unknown `profileId` values.
- **Target isolation & cancellation:** Switching targets increments `_discoveryEpoch`, clears `_internalProfiles`, and aborts any in-flight import via `AbortController`.
- **Internal method guard:** `BrowserLoginService.importFromGeckoProfile(profilePath)` is marked `@internal` for tests only and must never be wired to IPC handlers.

---

## 6. IPC Security, `safeStorage` Ordering & Google Data OAuth Separation

### 6.1 IPC Sender Validation

Every IPC handler in the integration surface (`google-*`, `browser-login:*`, `external-session:*`, `soundcloud:*`, `integration:get-all-statuses`) begins with `isValidMainWindowIpcSender(event)` (`src/main/main.js:2145-2153`), which verifies:

1. `event` and `mainWindow` exist and `!mainWindow.isDestroyed()`.
2. `mainWindow.webContents` exists and `!wc.isDestroyed()`.
3. `event.sender === wc`.
4. `event.senderFrame === wc.mainFrame` (blocks subframes / iframes).

Rejected calls return `{ success: false, error: 'UNAUTHORIZED_IPC_SENDER' }`.

### 6.2 Post-`app.whenReady()` `safeStorage` Initialization

Electron's `safeStorage.isEncryptionAvailable()` must never be called before `app.whenReady()`:

- The `ExternalSessionService` constructor (`src/main/browser-login/external-session-service.js`) does not query `safeStorage` or read `external-session.vault.json`.
- Both `externalSessionService.initialize()` and `soundCloudAuthService.initialize()` are deferred inside `app.whenReady().then(...)` (`src/main/main.js:3720-3733`).
- On Linux, `ExternalSessionVault.checkStorageAvailability()` checks `safeStorage.getSelectedStorageBackend()` and refuses `basic_text`, returning `UNSUPPORTED_STORAGE` rather than writing plaintext credentials.

### 6.3 `googleDataOAuth.hasRefreshToken` vs `ytmConnected`

In `queryYouTubeAuthStatus()` and `integration:get-all-statuses` (`src/main/main.js:3068-3179`):

- `googleDataOAuth: { hasRefreshToken }` reflects only whether `<dataDir>/google-oauth.enc` contains a non-empty refresh token.
- `ytmConnected` (with legacy alias `loggedIn`) is strictly `true` only when backend `GET http://127.0.0.1:<serverPort>/api/ytm/auth-status` returns `status === 'READY_CONNECTED'`.
- A valid `googleDataOAuth.hasRefreshToken` **never** sets `ytmConnected = true`.
- Backend states `LOADING`, `SECURE_STORAGE_UNAVAILABLE`, `MASTER_KEY_RECOVERY_REQUIRED`, and `CORRUPTED_OR_RECOVERY_REQUIRED` keep `ytmConnected: false` and preserve their exact status/code instead of collapsing into `READY_SIGNED_OUT`.

---

## 7. SoundCloud OAuth 2.1 Broker Requirements & `BLOCKED_CONFIG`

Full server specification: [soundcloud-broker-contract.md](./soundcloud-broker-contract.md).

### 7.1 Current Deployment Status

No Eclipse-hosted SoundCloud OAuth broker server is currently deployed or bundled. Because SoundCloud OAuth 2.1 + PKCE requires a confidential `client_secret` for both token exchange and single-use refresh rotation, Eclipse PC refuses to embed a client secret, scrape web `client_id` values, or fall back to WebView cookies.

When unconfigured, `SoundCloudAuthService.getStatus()` (`src/main/external-session/soundcloud-auth-service.js`) fails closed with:

- `state`: `CONFIG_REQUIRED`
- `status`: `BLOCKED_CONFIG`
- `connected`: `false`
- `configured`: `false`
- `reason`: `SOUNDCLOUD_BROKER_NOT_CONFIGURED`

### 7.2 Broker Resolution & Transport Rules

Resolution order in `SoundCloudAuthService._resolveBrokerInfo()`:

1. Explicit `brokerUrl` constructor option
2. `process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL`
3. `integrationConfig.getSoundCloudBrokerUrl()` (`<userData>/integration-config.json`)

> **Implementation note:** `src/main/external-session/soundcloud-auth-service.js:116` accepts `https://`, `http://127.0.0.1`, and `http://[::1]` (for local test brokers), while `src/main/browser-login/integration-config.js:105` currently accepts `https://` and `http://127.0.0.1` only. Both reject `http://localhost`, embedded credentials, query strings, and fragments (`SOUNDCLOUD_BROKER_URL_INVALID`). There is currently no `soundcloud:set-broker-url` IPC handler in `src/main/main.js`; operators configure the URL via `ECLIPSE_SOUNDCLOUD_BROKER_URL` or `integration-config.json`.

Required broker endpoints (detailed in [soundcloud-broker-contract.md](./soundcloud-broker-contract.md)):

- `GET /v1/oauth/soundcloud/config` (public `clientId`, HTTPS `secure.soundcloud.com` `authorizeUrl`, optional `scope`; never returns secrets)
- `POST /v1/oauth/soundcloud/exchange` (PKCE code exchange with server-side `SOUNDCLOUD_CLIENT_SECRET`, strict `http://127.0.0.1:<port>/callback` allowlist)
- `POST /v1/oauth/soundcloud/refresh` (rotates single-use `refreshToken` under SHA-256 lock and in-flight deduplication; client persists rotated token via `vault.saveProvider('soundcloud', ...)` before returning)
- `POST /v1/oauth/soundcloud/revoke` (optional best-effort revoke on disconnect; local `'soundcloud'` deletion always proceeds)

All SoundCloud API requests target `https://api.soundcloud.com` with `Authorization: OAuth <access_token>` (never `Bearer` or `?oauth_token=`).

---

## 8. Vault v3 Schema & Safe Migration

`ExternalSessionVault` (`src/main/browser-login/external-session-vault.js`) persists encrypted non-YTM provider sessions in `<userData>/external-session.vault.json`.

### 8.1 v3 Envelope Structure

```json
{
  "schemaVersion": 3,
  "updatedAt": 1767124800000,
  "payload": "<base64(safeStorage.encryptString(JSON.stringify({ providers: { spotify: {...}, soundcloud: {...} } })))>"
}
```

- **Schema constant:** `VAULT_SCHEMA_VERSION = 3`, `DEFAULT_PROVIDER_ID = 'spotify'`.
- **Provider isolation:** `'spotify'` and `'soundcloud'` are stored as sibling keys inside `providers` (`PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/`; prototype-pollution keys `__proto__`, `constructor`, `prototype` are rejected). `saveProvider()` performs read-modify-write preserving siblings; `deleteProvider()` removes only the requested key and unlinks the vault file only when zero providers remain (failing closed on `UNSUPPORTED_STORAGE`).
- **Atomic writes:** Temp file (`0o600`) -> `fsyncSync` -> `chmodSync(0o600)` -> `renameSync`.
- **Separate stores:**
  - YouTube Music accounts: `<dataDir>/ytm-accounts.enc` (managed by `src/server/ytm-auth.js`; never stored in `external-session.vault.json`).
  - Google Data OAuth: `<dataDir>/google-oauth.enc` (managed by `src/main/main.js`).

### 8.2 Non-Destructive v1 / v2 -> v3 Migration

When `_readAllProviders()` loads a `schemaVersion: 1` or `2` envelope:

1. Decrypts the single-provider payload and wraps it under `providers.spotify`.
2. `sanitizeMigratedRecord()` deletes any legacy `clientSecret` field.
3. For `schemaVersion === 1` records that contain a `clientId`, removes stale `accessToken` and `expiresAt` so the client refreshes cleanly via PKCE.
4. Writes the upgraded v3 envelope atomically. If writing fails, the **original v1/v2 file is preserved untouched on disk** and the vault returns the in-memory migrated data with a `storageWarning`.

### 8.3 Legacy `sp_dc` Preservation & Corrupt-File Quarantine

- **Legacy `sp_dc` (`authType: 'web_session'`):** Preserved inside `providers.spotify` and never silently deleted on startup or `verifyCurrentSession()`. `ExternalSessionVerifier.verifyCookieSession()` validates cookie structure locally without calling private web-token endpoints (note: `DEFAULT_WEB_TOKEN_URL` remains an unused constant in `external-session-verifier.js:17`). `ExternalSessionService` reports:
  - `state`: `REAUTH_REQUIRED`
  - `sessionStatus`: `UNVERIFIED_WEB_SESSION` (or `INVALID_COOKIE`)
  - `webSessionStatus`: `'spotify_web_session_unverified'`
  - `legacyWebSessionPreserved`: `true`
  - Calling personal API methods throws `REAUTH_REQUIRED` until the user reconnects with Spotify OAuth PKCE or explicitly disconnects.
- **Transient vs confirmed errors:** `NETWORK_UNAVAILABLE`, `RATE_LIMITED`, and `TEMP_REFUSAL` keep encrypted refresh tokens intact; only confirmed rejection/expiry (`400`/`401`/`invalid_grant`) clears dead PKCE tokens and transitions to `REAUTH_REQUIRED`.
- **Corruption handling:** Unparseable envelopes, decryption failures, or missing `providers` objects are renamed to `<vaultPath>.corrupt.<timestamp>` (`CORRUPTED`) rather than silently overwritten.

---

## 9. Known Provider Limitations

- **Spotify:**
  - Users must create and enter their own 32-char hex Spotify Developer Client ID and register `http://127.0.0.1:<port>/callback` (or verify loopback redirect behavior) for PKCE sign-in.
  - Playback/control scopes are explicitly disallowed; integration covers identity and opt-in library/playlist read only.
  - WebView / `sp_dc` cookie login is not supported for verified account auth.
- **SoundCloud:**
  - Account connection stays `BLOCKED_CONFIG` until an operator deploys a compliant OAuth 2.1 broker and configures `ECLIPSE_SOUNDCLOUD_BROKER_URL` or `soundcloudBrokerUrl`.
  - No UI input or IPC setter exists yet for `soundcloudBrokerUrl` in `src/main/main.js`.
  - `integration-config.json` accepts `http://127.0.0.1` (not `http://[::1]`) for local test brokers.
- **YouTube Music:**
  - Packaged builds pin Chromium extension ID `dlpjpcmoblibaemmceehdaffmkkfkjne`; Firefox random per-install `moz-extension://` UUIDs cannot be statically pinned in packaged builds.
  - Manual unpacked extension loading requires Developer Mode in Chrome/Edge/Brave (`dist/extension/eclipse-connect.zip`).
- **OS Keyring (Linux):**
  - When Electron reports `safeStorage.getSelectedStorageBackend() === 'basic_text'`, `ExternalSessionVault` refuses disk persistence (`UNSUPPORTED_STORAGE`).

---

## 10. Verification & Test Commands

Run from the repository root:

```powershell
# Full test suite (matches package.json "test" script)
npm test

# Targeted integration, auth, vault, and pairing suites
node --test test/browser-login.test.js test/external-pairing.test.js test/external-vault-ipc.test.js test/spotify-auth.test.js test/smoke.test.js
node --test test/google-oauth.test.js test/google-auth-compat.test.js test/ytm-auth.test.js test/ytm-auth-verification.test.js test/ytm-sapisid-auth.test.js

# Build Eclipse Connect MV3 extension bundle (outputs dist/extension/eclipse-connect.zip)
npm run build:extension
```

---

## 11. Troubleshooting Guide

| Symptom / Code | Likely Cause | Fix |
|---|---|---|
| Spotify `PKCE_CLIENT_ID_INVALID` / `CONFIG_REQUIRED` | Missing or non-32-hex Client ID | Enter your public 32-character hexadecimal Client ID in the Integration Center Spotify pane and save. |
| Spotify callback fails / redirect mismatch | Dashboard registered `localhost` instead of `127.0.0.1` or wrong path | Ensure the redirect URI uses `http://127.0.0.1:<port>/callback` (never `localhost`). |
| Spotify `REAUTH_REQUIRED` + `UNVERIFIED_WEB_SESSION` | Legacy `sp_dc` cookie migrated from v1/v2 vault | Click **Reconnect with Spotify** to sign in via official OAuth PKCE, or **Disconnect** to remove the preserved cookie. |
| `INTEGRATION_CONFIG_SECRET_FORBIDDEN` | Attempted to write a secret/token/cookie field into `integration-config.json` | Store only `spotifyClientId` and `soundcloudBrokerUrl` in `integration-config.json`; secrets belong in OS-encrypted vaults or server-side brokers. |
| SoundCloud `BLOCKED_CONFIG` / `SOUNDCLOUD_BROKER_NOT_CONFIGURED` | No OAuth broker configured (expected default) | Deploy a broker matching [soundcloud-broker-contract.md](./soundcloud-broker-contract.md) and set `ECLIPSE_SOUNDCLOUD_BROKER_URL` or `soundcloudBrokerUrl`. |
| SoundCloud `SOUNDCLOUD_BROKER_URL_INVALID` | Used `http://localhost`, non-loopback `http://`, credentials, query, or fragment | Use `https://<host>` (or `http://127.0.0.1:<port>` for local testing). |
| YTM pairing `ORIGIN_REJECTED` (HTTP `403`) | Packaged build received an extension origin other than `dlpjpcmoblibaemmceehdaffmkkfkjne` (including Firefox `moz-extension://`) | Load the official Eclipse Connect extension unpacked from `dist/extension/eclipse-connect.zip` in Chrome/Edge/Brave, or use Gecko `profileId` import on supported Firefox profiles. |
| YTM pairing `401` / `429` / `PAIRING_EXPIRED` | Wrong or expired `X-Eclipse-Nonce`, or 5 failed attempts triggered lockout | Cancel and start a new pairing session (120s TTL) and copy the fresh port + 64-char hex nonce. |
| YTM `NO_YOUTUBE_COOKIES` (missing `SAPISID`) | Payload contained `LOGIN_INFO` without `SAPISID` / `__Secure-1PAPISID` / `__Secure-3PAPISID` | Re-authenticate on `https://music.youtube.com/` in your browser before pairing again. |
| `ytmConnected: false` while `googleDataOAuth.hasRefreshToken: true` | Expected separation — Google Data OAuth does not authenticate YouTube Music InnerTube | Complete YTM pairing or profile import separately via the YouTube Music tab. |
| `UNSUPPORTED_STORAGE` (Linux) | `safeStorage` fell back to `basic_text` | Enable and unlock a desktop keyring backend (Secret Service / KWallet) and restart Eclipse. |
| `CORRUPTED` vault status | `external-session.vault.json` could not be parsed/decrypted | Inspect or remove the quarantined `external-session.vault.json.corrupt.<timestamp>` file, then reconnect affected providers. |
| `UNAUTHORIZED_IPC_SENDER` | IPC call originated outside `mainWindow.webContents.mainFrame` | Ensure calls come only from the top-level Eclipse renderer window via `preload.js`. |
