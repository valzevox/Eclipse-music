# Unified Session-Login & Integration Connection Center Architecture

> **Scope:** Describes the active authentication, isolated popup session capture, encrypted multi-provider vault, IPC surface, and Audio FX-matched UI architecture for **YouTube Music**, **Spotify**, and **SoundCloud** in Eclipse PC. Account connection (**Connect**) is strictly decoupled from public playlist import (**Import**).
>
> **Zero external setup required:** Desktop users sign in directly inside Eclipse PC's isolated in-app popup for all three providers. No developer app registration, external browser extension pairing, local profile scanning, manual cookie pasting, or external OAuth broker configuration is required or exposed in the desktop UI.

## 1. Unified Integration Connection Center

The renderer dialog (`#integration-center-dialog`, controller `src/renderer/modules/integration-center.js`, exposed as `window.IntegrationCenter`) manages **YouTube Music**, **Spotify**, and **SoundCloud** under one unified lifecycle and one primary **Connect** action per provider.

### 1.1 Canonical 9-State Model

Both Main (`AuthState` in `src/main/browser-login/provider-auth-service.js`) and Renderer (`STATES` in `src/renderer/modules/integration-center.js`) share the exact same 9 canonical states:

| State | Meaning |
|---|---|
| `NOT_CONNECTED` | No active verified session for the provider. |
| `OPENING` | Creating the isolated popup shell and ephemeral provider view. |
| `WAITING_FOR_USER` | Popup is open and waiting for the user to complete sign-in. |
| `VERIFYING` | Main process captured required session cookies and is validating the profile and persisting encrypted credentials. |
| `CONNECTED` | Account verification succeeded, encrypted vault persistence succeeded (`persisted === true`), and the originating `operationId` remained active. |
| `EXPIRED` | Stored session was rejected as expired or revoked; account metadata is kept non-destructively so the user can click **Reconnect**. |
| `CANCELLED` | User cancelled, closed the popup, or superseded the attempt before completion. |
| `FAILED` | Verification, persistence, or an unexpected error prevented connection without faking success. |
| `NETWORK_BLOCKED` | Main-frame load failed, timed out (`SLOW_MS`), or rendered empty (`EMPTY_MS`); shows the locked retry notice. |

### 1.2 `operationId` & Generation Fencing

Every state transition, pushed event, and async completion is fenced against stale or out-of-order results:

- **Main (`src/main/browser-login/provider-auth-service.js`):**
  - Assigns or validates a per-attempt `operationId` (`<provider>_<timestamp>_<16-hex>`) alongside a monotonic `_generation` counter per provider slot.
  - Maintains a bounded `cancelledOpIds` history (`MAX_CANCELLED_OP_HISTORY = 256`).
  - Ignores duplicate concurrent `connect()` calls for the same provider unless explicitly replacing the active attempt.
  - Drops state updates and adapter persistence results if `operationId` is missing, mismatched, cancelled, or belongs to a superseded generation.
  - Gates `CONNECTED` strictly on: popup capture -> defense-in-depth cookie/domain re-validation -> provider profile verification -> encrypted persistence (`persisted === true`) -> `operationId` still active.
- **Renderer (`src/renderer/modules/integration-center.js`):**
  - Maintains a single `onIntegrationState` IPC subscription, a bounded `cancelledOpIds` set (`MAX_CANCELLED_OP_HISTORY = 40`), and per-provider `statusFetchSeq` counters so late polling responses cannot overwrite newer live state.
  - Mirrors live connection badges across all three Settings integration cards (`#btn-settings-connect-ytm`, `#btn-open-external-session`, `#btn-settings-connect-soundcloud`).

### 1.3 Separation of `Connect` vs Public `Import`

- **Connect (`#integration-center-dialog`):** Authenticates personal accounts for library sync and playback integration. Each provider tab shows its logo, status pill, active account, optional account switcher, optional Brand Account picker (YouTube Music only), and one primary action button (`Connect <Provider>`, `Reconnect <Provider>`, or `Try again`), plus `Cancel` / `Disconnect`.
- **Public Import (separate modals):** Public link, file, JSON, and M3U import workflows remain accessible without logging in (`#spotify-import-modal` retains `link` and `file` tabs only; public SoundCloud and YouTube link imports stay independent of Connect).

---

## 2. Isolated Session-Login Popup Engine

`SessionLoginWindow` (`src/main/browser-login/session-login-window.js`) runs the sign-in flow for all three providers inside an Audio FX-styled modal shell wrapping an isolated Electron 41 `WebContentsView`.

### 2.1 Window & Partition Isolation

- **Outer shell window:** Frameless, transparent modal `BrowserWindow` parented to `mainWindow` (`min 480x420`, responsive up to `min(760, 94% parentW) x min(680, 88% parentH)`), loading `src/renderer/session-login-shell.html` with strict CSP (`default-src 'none'`, no external URLs, no inline event handlers) and zero-privilege `src/main/browser-login/session-login-shell-preload.js`.
- **Shell preload bridge (`window.sessionLoginShell`):** Exposes only `cancel()`, `retry()`, `close()`, `reportSlotBounds(rect)`, and `onShellState(cb)`. Main verifies `event.sender === shellWin.webContents` on every shell IPC message. Zero raw cookies or tokens ever reach the shell HTML or renderer.
- **Provider content view:** Runs inside an isolated `WebContentsView` with:
  - **Zero preload script**
  - `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, `allowRunningInsecureContent: false`
  - **Ephemeral in-memory partition:** `session.fromPartition('temp-session-login-<provider>-<ts>-<rand>', { cache: false })` — never `persist:` and never shared with the main window or other providers.
  - Strict slot positioning inside `#login-content-slot`; hidden cleanly whenever `VERIFYING`, `CONNECTED`, `NETWORK_BLOCKED`, or `FAILED` overlays display so provider pages cannot bleed over glass overlays.
- **Child OAuth popups:** `setWindowOpenHandler` allows third-party federated sign-in popups (Google, Apple, Facebook) only when matching the provider's HTTPS allowlist, opening stacked child `BrowserWindow` instances that share the **exact same ephemeral partition**, with zero preload, `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and `webSecurity: true`. Child windows are destroyed automatically on parent close.
- **Deterministic teardown:** On settle, cancel, close, or error, `SessionLoginWindow` clears all timers/polls, removes IPC/app/window listeners, destroys child popups, removes and closes the `WebContentsView`, destroys the shell window, and wipes the ephemeral session via `ses.clearStorageData()` and `ses.clearCache()`.
- **Overlay continuity:** `keepOpenOnCapture` keeps the popup open through `VERIFYING`, then displays a brief `CONNECTED` confirmation (`CONNECTED_CLOSE_DELAY_MS = 700`) before closing automatically.

### 2.2 Per-Provider Navigation & Cookie Contracts

All host and cookie checks enforce **HTTPS-only**, exact hostname or leading-dot suffix matching (never `includes()` or `startsWith()`).

| Provider | Start URL | Landing Check | Allowed Navigation Hosts (HTTPS) | Strict Cookie Domain Filter | Required Credentials | Capture Timing |
|---|---|---|---|---|---|---|
| **YouTube Music** | `https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F` | Required (`music.youtube.com`, `www.youtube.com`, `m.youtube.com`) | `accounts.google.com`, `.google.com`, `accounts.youtube.com`, `music.youtube.com`, `www.youtube.com`, `m.youtube.com`, `.gstatic.com`, `.googleusercontent.com`, `.ggpht.com`, `youtube.com`, `.youtube.com` | `youtube.com`, `.youtube.com` (**never** `.google.com`) | (`SAPISID` or `__Secure-1PAPISID` or `__Secure-3PAPISID`) **AND** (`SID` or `__Secure-3PSID`) | On landing load + `1000ms` poll |
| **Spotify** | `https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F` | Not required (cookie-gated) | `accounts.spotify.com`, `open.spotify.com`, `.spotify.com`, `.scdn.co`, `accounts.google.com`, `.google.com`, `.gstatic.com`, `appleid.apple.com`, `facebook.com`, `.facebook.com`, `.fbcdn.net` | `spotify.com`, `.spotify.com` | `sp_dc` (`secure: true`, `/^[A-Za-z0-9_\-]{20,1000}$/`) | On `did-finish-load` + `1000ms` poll |
| **SoundCloud** | `https://soundcloud.com/signin` | Not required (cookie-gated) | `soundcloud.com`, `.soundcloud.com`, `.sndcdn.com`, `.soundcloud.cloud`, `accounts.google.com`, `.google.com`, `.gstatic.com`, `appleid.apple.com`, `facebook.com`, `.facebook.com`, `.fbcdn.net` | `soundcloud.com`, `.soundcloud.com` | `oauth_token` (`/^[A-Za-z0-9._\-]{16,4096}$/`) + optional `oauth_refresh_token` (`/^[^\s;,"]{16,4096}$/`) | On `did-finish-load` + `1000ms` poll; **delayed refresh wait** up to `5` ticks (`~5s`) if `oauth_token` arrives before `oauth_refresh_token` |

### 2.3 Network-Blocked Detection

Aligned across Desktop and Mobile:

- `SLOW_MS = 20000` (20s from navigation start; cancelled once navigation becomes visible/commits).
- `EMPTY_MS = 12000` (12s after `did-finish-load`; checks for non-empty `document.body.innerText` or `iframe,input,button`).
- Main-frame `did-fail-load` (`isMainFrame === true`, ignoring `ERR_ABORTED` code `-3`).
- Once triggered, `failed` locks the notice so browser error pages cannot hide it until the user explicitly clicks **Try again**.
- Exact user-facing message:
  > `<Provider> can't be reached on this network. Some internet providers block it. Switch to another network or turn on a VPN, then try again.`
- Buttons: **Try again** and **Close**. Closing while blocked returns `unreachable: true`.

---

## 3. Provider Verification, Session Refresh & API Clients

### 3.1 YouTube Music

- **Adapter wiring (`src/main/main.js`):** Filters cookies strictly to `youtube.com` / `.youtube.com` and serializes via `buildCookieHeader()` (`src/main/browser-login/browser-cookie-record.js`), posting to the local backend `POST http://127.0.0.1:<serverPort>/api/ytm/intercept-cookie`.
- **Brand Account disambiguation:** When the backend responds `409` with multiple account candidates, the adapter returns `pendingToken` and `pendingCandidates` (sanitized `{ index, displayName, handle, avatarUrl }`). The UI renders the Brand Account picker and completes selection via `integration:confirm-candidate` (`POST /api/ytm/confirm-candidate`).
- **Logout flag & persistence:** Accounts persist in `<dataDir>/ytm-accounts.enc`. `YT_LOGOUT_FLAG` (`<dataDir>/.yt-logged-out`) is unlinked **only** after verified sign-in or candidate confirmation.
- **Google Data OAuth separation:** `queryYouTubeAuthStatus()` reports `googleDataOAuth: { hasRefreshToken }` (legacy `<dataDir>/google-oauth.enc`) separately as a read-only indicator. It **never** sets `ytmConnected = true`; `ytmConnected` is strictly `true` only when `/api/ytm/auth-status` returns `READY_CONNECTED`. Disconnecting YouTube Music calls `executeYouTubeLogout()` and removes legacy `<dataDir>/google-oauth.enc`.

### 3.2 Spotify (`ExternalSessionService` + `ExternalWebClient`)

- **Service (`src/main/browser-login/external-session-service.js`):** Manages multi-account `web_session` (`sp_dc`) records under `providers.spotify` in Vault v3 (`{ activeAccountId, accounts: [{ id, authType: 'web_session', mode: 'web', spDc, account: { id, displayName, avatarUrl }, expired, lastVerifiedAt }] }`). Zero `safeStorage` access in the constructor; `initialize()` runs strictly after `app.whenReady()`.
- **Verification & error split:** `verifyAndSaveWebSession()` marks `CONNECTED` only after profile verification succeeds, `isCurrentOperation()` returns `true`, and `vault.saveProvider()` returns `persisted: true`. `verifyActiveSession()` transitions to `EXPIRED` (keeping the account record for reconnect) on `401`/`403`/`EXPIRED`/`SIGNED_OUT`/`isAnonymous !== false`, while `429`/`5xx`/network errors yield `TEMP_REFUSAL` and preserve the encrypted session intact.
- **Web client (`src/main/browser-login/external-web-client.js`):**
  - Strictly isolated to the main process (`src/server/server.js` remains free of `api-partner.spotify.com`).
  - Enforces `sp_dc` validation (`/^[A-Za-z0-9_\-]{20,1000}$/`) and strict HTTPS + host/path validation on bootstrap, CDN chunk, token, client-token, and Pathfinder GraphQL endpoints.
  - Preserves `outerUri` (`_uri`) and drops non-track entries (such as episodes) in `normalizePathfinderTrack()`.
  - Steps pagination via `offset += pageSize` with `seen` deduplication (`MAX_PAGES = 40`, `PLAYLIST_PAGE_SIZE = 343`, `LIBRARY_PAGE_SIZE = 50`, caps `200` playlists / `500` liked tracks / `5000` playlist tracks).
  - Retries once on `401` session refresh; uses 3 attempts with exponential backoff (`400ms`, `800ms`) returning `TEMP_REFUSAL` on `429`/`5xx`.
  - `cachePath` (`<userData>/external-web-queries.json`) stores **only** verified 64-hex persisted query hashes via atomic writes (never `sp_dc` or tokens).
  - `getSavedAlbums()` returns `[]` for interface compatibility.
  - **External dependency note:** Zero-configuration Spotify web-session token exchange relies on the web player's persisted-query contract and fetches an unpinned third-party TOTP secret dictionary (`code.thetadev.de/ThetaDev/spotify-secrets`, 5s timeout) with a hardcoded v61 fallback. See [unified-session-login-audit.md](../reports/unified-session-login-audit.md) for the full risk note.

### 3.3 SoundCloud (`SoundCloudSessionService` + `SoundCloudSessionApi`)

- **Service (`src/main/external-session/soundcloud-session-service.js`):** Manages multi-account sessions under `providers.soundcloud` in Vault v3 (`{ activeAccountId, accounts: [{ id, authType: 'session', token, refresh, until, me: { id, displayName, username, avatarUrl }, expired, lastVerifiedAt }] }`). Requires zero external server configuration and never exposes secrets or tokens in `getStatus()`.
- **JWT skew-safe expiry & single-flight refresh:**
  - `computeTokenUntil()` derives local lifetime from `Number(claims.exp) - Number(claims.iat)` added to local `nowMs`, avoiding system clock-skew false expiries.
  - Per-account single-flight refresh map (`_refreshJobs`) triggers when `(until - nowMs < 300000 && refresh)` or on a refused token.
  - Calls `POST https://secure.soundcloud.com/oauth/token` (`application/x-www-form-urlencoded`, public `client_id` + `grant_type=refresh_token` + `refresh_token`, **no confidential `client_secret`**).
  - Persists rotated `{ token, refresh, until }` via `vault.saveProvider('soundcloud', ...)` **before** returning the refreshed token.
  - **Strict error split:** Only HTTP `400`/`401` produce `{ code: 'AUTH' }` and set `expired: true` (retaining the account record for reconnect). HTTP `403`, `429`, `5xx`, and network errors preserve the encrypted refresh token untouched.
- **API client (`src/main/external-session/soundcloud-session-api.js`):**
  - Strictly pins every request and every `next_href` pagination URL to `https://api-v2.soundcloud.com` (rejects HTTP, non-default ports, lookalike hosts, and forbidden credential query params `oauth_token`, `access_token`, `refresh_token`, `client_secret`).
  - Always sends `Authorization: OAuth <token>` (never `Bearer`, never `?oauth_token=`).
  - Caches public web `client_id` scraped from `https://soundcloud.com` (`a-v2.sndcdn.com/assets/*.js`) for `6h` (injectable for offline tests).
  - On `401`, resets `client_id` and retries once; a second `401` throws `AUTH`. On `403`, resets `client_id` and retries once; a second `403` throws a generic non-`AUTH` error. `429`/`5xx`/network errors throw immediately as transient/rate-limited.
  - Paginated methods (`MAX_PAGES = 30`, `limit = 50`, `seen` dedup): `getMe`, `getLikedTracks` (cap `500`), `getPlayHistory` (cap `100`), `getPlaylists` (cap `200`), `getAlbums` (cap `200`), `getPlaylistTracks` (batches incomplete stubs via `/tracks?ids=`, cap `5000`).

---

## 4. Vault v3 Storage & Post-`app.whenReady()` Ordering

`ExternalSessionVault` (`src/main/browser-login/external-session-vault.js`) encrypts **Spotify** and **SoundCloud** records under `<userData>/external-session.vault.json`:

```json
{
  "schemaVersion": 3,
  "updatedAt": 1767124800000,
  "payload": "<base64(safeStorage.encryptString(JSON.stringify({ providers: { spotify: {...}, soundcloud: {...} } })))>"
}
```

- **Fail-closed encryption:** Zero plaintext or Base64 fallback. Refuses persistence on Linux when `safeStorage.getSelectedStorageBackend() === 'basic_text'` (`VaultStatus.UNSUPPORTED_STORAGE`). Checks non-empty ciphertext before committing.
- **Atomic writes:** Temp file (`0o600`) -> `fsync` -> `chmod(0o600)` -> `rename`.
- **Provider isolation:** `PROVIDER_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/`; prototype-pollution keys (`__proto__`, `constructor`, `prototype`) rejected. Disconnecting `'spotify'` never touches `'soundcloud'` and vice versa.
- **Non-destructive migration:** Legacy v1, v2, and single-record v3 Spotify records migrate into `{ activeAccountId, accounts: [...], legacyMigrated: true }` (preserving existing `spDc` with `needsVerification: true` so nothing is claimed `CONNECTED` until verified). Legacy records lacking `spDc` remain non-destructively flagged for re-authentication. Sibling provider records remain untouched.
- **Corrupt-file quarantine:** Corrupt or undecryptable vault files are quarantined (never silently wiped to empty state). `saveProvider()` refuses to overwrite a corrupt vault file unless quarantine rename succeeded.
- **Post-ready ordering:** Neither `ExternalSessionService` nor `SoundCloudSessionService` touches `safeStorage` in its constructor. Both initialize strictly inside `app.whenReady().then(...)` (`src/main/main.js:3151-3156`), with `soundCloudSessionService.initialize()` called after `externalSessionService.initialize()`.
- **Separate stores:** YouTube Music accounts remain in `<dataDir>/ytm-accounts.enc`, and legacy Google Data OAuth metadata remains in `<dataDir>/google-oauth.enc`.

---

## 5. IPC & Preload Surface

Every handler in `src/main/main.js` begins with `isValidMainWindowIpcSender(event)` (`src/main/main.js:1990`), verifying `event.sender === mainWindow.webContents` and `event.senderFrame === mainWindow.webContents.mainFrame`. Rejected calls return `{ success: false, error: 'UNAUTHORIZED_IPC_SENDER' }`.

### 5.1 Unified Integration IPC

| IPC Channel | Preload Method | Purpose |
|---|---|---|
| `integration:connect` | `integrationConnect({ provider, operationId })` | Starts popup sign-in for `youtube`, `spotify`, or `soundcloud`. |
| `integration:cancel` | `integrationCancel({ provider, operationId })` | Cancels an active attempt and fences late callbacks. |
| `integration:disconnect` | `integrationDisconnect({ provider, accountId })` | Removes one account or disconnects only the target provider. |
| `integration:switch-account` | `integrationSwitchAccount({ provider, accountId })` | Switches the active account for the target provider. |
| `integration:confirm-candidate` | `integrationConfirmCandidate({ pendingToken, candidateIndex })` | Confirms a YouTube Music Brand Account candidate (`try/catch` + integer validation). |
| `integration:get-status` | `integrationGetStatus(provider)` | Returns live popup state during active flows, else sanitized provider status. |
| `integration:get-all-statuses` | `integrationGetAllStatuses()` | Returns sanitized status snapshots for all three providers. |
| `integration:state` (push) | `onIntegrationState(cb)` | Pushes sanitized state transitions; returns an unsubscribe function. |

### 5.2 Kept Library & Status IPCs

- **YouTube Music:** `google-auth-status`, `google-account-info`, `google-logout`, `google-import-library`, `cancel-library-sync`, `ytm-playlist-tracks-page`, `ytm-public-album`
- **Spotify:** `external-session:get-status`, `external-session:logout`, `external-session:get-profile`, `external-session:get-playlists`, `external-session:get-liked-tracks`, `external-session:get-saved-albums` (`externalFetchSavedAlbums` alias), `external-session:get-playlist-items`
- **SoundCloud:** `soundcloud:get-status`, `soundcloud:disconnect`, `soundcloud:get-liked-tracks`, `soundcloud:get-liked-playlists`, `soundcloud:get-user-albums`, `soundcloud:get-user-uploads` (returns `NOT_SUPPORTED`), `soundcloud:get-user-playlists`, `soundcloud:get-play-history`, `soundcloud:get-playlist-items`

All IPC responses and pushed events strictly exclude raw cookies, `sp_dc`, `oauth_token`, `oauth_refresh_token`, and any secret fields.

---

## 6. Audio FX Modal Design & Accessibility Contract

`#integration-center-dialog` and `src/renderer/session-login-shell.html` match Eclipse's Audio FX Dark Neon Glassmorphism system:

- **Scrim:** `rgba(5, 7, 13, 0.72)`, `backdrop-filter: blur(8px)`, `z-index: 99999`.
- **Card / shell:** `min(760px, 94vw) x min(620px, 88vh)`, `border-radius: 26px`, `rgba(14, 16, 24, 0.94)`, `border: 1px solid rgba(255, 255, 255, 0.10)`, `backdrop-filter: blur(22px) saturate(1.2)`, `box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55)`.
- **Navigation & scroll:** Vertical `152px` pill rail (`44px` height, `border-radius: 999px`, active = solid `var(--md-sys-color-primary)`) collapsing to horizontal pills under `@media (max-width: 600px)` (icon-only `<= 460px`), header `24px` weight `500` (`-0.5px` tracking), single `.ic-body` scroll owner (`5px` scrollbar), inner cards styled with `.fx-section` / `.fx-card` tokens.
- **Performance & exemptions:** Double-`rAF` open + `200ms` exit transition skipped under `prefers-reduced-motion`, `body.perf`, `body.unfocused`, `body.app-paused`, `body.hidden-window`, and `html.eclipse-governor-paused`; matching pause/unfocused CSS exemptions prevent stuck opacity or clipped dialogs.
- **Accessibility:** `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `role="tablist"` / `tab` / `tabpanel`, roving `tabindex` + Arrow/Home/End keys, responsive `aria-orientation`, capture-phase `Escape` cancel/close, focus-recapturing `Tab` trap, focus restoration, `aria-live="polite"`, and `role="alert"`.
- **Secret-panel guard:** `src/renderer/modules/settings-shell.js:416` sets `SECRET_SELECTOR` to `#integration-center-dialog`.

---

## 7. Extension & PR #4 Handoff Removal (`eclipse-connect`)

`src/extensions/eclipse-connect/`, `scripts/build-extension.js`, the `build:extension`/`predist` scripts in `package.json`, and the PR #4 system-browser extension handoff artifacts (`ytm-system-browser-handoff.js`, `ytm-handoff-preload.js`, `browser-login-targets.js`, `ytm-handoff-companion.html`) have been removed and superseded by Google Desktop OAuth. Release-gate and macOS packaging workflows no longer build, bundle, smoke-check, or publish `eclipse-connect.zip`.

---

## 8. Troubleshooting

| Symptom / State | Cause | Resolution |
|---|---|---|
| `NETWORK_BLOCKED` in popup or dialog | Main-frame load failed, timed out (`20s`), or stayed empty (`12s`), commonly due to ISP blocking or offline network. | Switch networks or enable a VPN, then click **Try again**. |
| `EXPIRED` on a connected provider | Stored session was rejected (`401` / `403` / `isAnonymous` for Spotify; `400` / `401` for SoundCloud). Account metadata stays visible. | Click **Reconnect <Provider>** to refresh credentials in the popup. |
| `TEMP_REFUSAL` / transient failure | Upstream returned `429`, `5xx`, or a network timeout. Encrypted session tokens are preserved intact. | Wait briefly and retry; do not disconnect unless switching accounts. |
| `CANCELLED` | Popup was closed or superseded before verification completed. | Click **Connect <Provider>** again when ready. |
| `UNSUPPORTED_STORAGE` (Linux) | Electron `safeStorage` selected `basic_text`. Eclipse refuses plaintext disk persistence. | Unlock a system keyring backend (Secret Service / KWallet) and restart Eclipse. |
| `CORRUPTED` vault | `external-session.vault.json` could not be parsed or decrypted. Eclipse quarantines the file rather than wiping it silently. | Inspect or remove the quarantined corrupt copy, then reconnect affected providers. |
| `ytmConnected: false` with legacy Google Data indicator | Expected separation: legacy `<dataDir>/google-oauth.enc` does not authenticate YouTube Music sessions. | Click **Connect YouTube Music** in the Connection Center. |
| `UNAUTHORIZED_IPC_SENDER` | IPC call did not originate from `mainWindow.webContents.mainFrame`. | Ensure calls go only through the top-level renderer preload bridge. |
