# Eclipse SoundCloud OAuth Broker Contract (Archived)

> [!WARNING]
> **ARCHIVED / SUPERSEDED — NOT REQUIRED FOR DESKTOP LOGIN.**
> This contract is retained strictly for historical reference. SoundCloud sign-in in Eclipse PC is now handled directly by the unified isolated session-login popup (`src/main/browser-login/session-login-window.js`) and `src/main/external-session/soundcloud-session-service.js` + `src/main/external-session/soundcloud-session-api.js`, with zero broker server setup, zero `BLOCKED_CONFIG` gate, and zero confidential `client_secret` on disk. See [integration-center-auth.md](./integration-center-auth.md) for the active architecture.

> **Historical deployment note (superseded):** When this contract was active (through `v1.6.0`), no Eclipse-hosted SoundCloud OAuth broker server was deployed, and the retired `src/main/external-session/soundcloud-auth-service.js` reported `CONFIG_REQUIRED` / `BLOCKED_CONFIG`. That service and its companion `soundcloud-api-client.js` have been removed on branch `fix/unified-session-login-audiofx-popup`.

## 1. Why a Broker Is Required

SoundCloud OAuth 2.1 + PKCE currently treats all registered clients as **confidential**:

- `POST https://secure.soundcloud.com/oauth/token` requires `client_secret` alongside `client_id`, `redirect_uri`, `code`, and `code_verifier` during authorization code exchange.
- `grant_type=refresh_token` also requires `client_secret` and rotates single-use refresh tokens.
- A desktop application cannot safely embed or ship a confidential `client_secret`.
- Eclipse PC must **never** fall back to scraped `client_id` values or embedded WebView cookies.

## 2. Desktop Client Integration

- Auth service: `src/main/external-session/soundcloud-auth-service.js`
- API client: `src/main/external-session/soundcloud-api-client.js`
- Broker URL resolution order:
  1. Explicit `brokerUrl` constructor option
  2. `process.env.ECLIPSE_SOUNDCLOUD_BROKER_URL`
  3. `config.getSoundCloudBrokerUrl()`
- Broker URL transport validation:
  - Production brokers **must** use `https://` with no embedded credentials, query string, or fragment.
  - `http://127.0.0.1` and `http://[::1]` are permitted **only** for local loopback test brokers.
  - `http://localhost` and non-loopback `http://` URLs are rejected (`SOUNDCLOUD_BROKER_URL_INVALID`).
- SoundCloud API requests always target `https://api.soundcloud.com` with `Authorization: OAuth <access_token>` (never `Bearer`, never `?oauth_token=`). Both initial requests and every `next_href` pagination URL are validated against HTTPS and the `api.soundcloud.com` allowlist.

## 3. Required Server Environment Variables

| Variable | Required | Purpose |
|---|---|---|
| `SOUNDCLOUD_CLIENT_ID` | Yes | Registered SoundCloud application public client ID |
| `SOUNDCLOUD_CLIENT_SECRET` | Yes | Confidential SoundCloud client secret (server-only; never returned to clients) |
| `SOUNDCLOUD_REDIRECT_URI_ALLOWLIST` | Yes | Comma-separated exact match or strict loopback pattern allowlist (e.g. `http://127.0.0.1:<port>/callback`) |
| `SOUNDCLOUD_AUTHORIZE_URL` | No | Defaults to `https://secure.soundcloud.com/authorize` |
| `SOUNDCLOUD_TOKEN_URL` | No | Defaults to `https://secure.soundcloud.com/oauth/token` |
| `SOUNDCLOUD_REVOKE_URL` | No | Optional upstream revocation endpoint if enabled |
| `SOUNDCLOUD_DEFAULT_SCOPE` | No | Optional OAuth scope string returned by `/config` |
| `BROKER_RATE_LIMIT_RPM` | No | Per-IP / per-session request cap (recommended `30`–`60` req/min on `/exchange` and `/refresh`) |

Secrets must be injected via server secret management (never committed to git, `.env` examples, logs, or desktop bundles).

## 4. REST Endpoints

All endpoints return `Content-Type: application/json`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`. All `POST` endpoints enforce a strict request body size limit (e.g. `16 KB`).

### 4.1 `GET /v1/oauth/soundcloud/config`

Returns public authorization metadata only. Must **never** return `clientSecret` or any secret field.

**Response `200 OK`:**

```json
{
  "clientId": "public-soundcloud-client-id",
  "authorizeUrl": "https://secure.soundcloud.com/authorize",
  "scope": ""
}
```

**Notes:**

- Desktop rejects any `authorizeUrl` that is not `https://` on `secure.soundcloud.com`.
- Returns `429` with `Retry-After` when rate limited.

### 4.2 `POST /v1/oauth/soundcloud/exchange`

Exchanges a PKCE authorization code for SoundCloud tokens using server-held `SOUNDCLOUD_CLIENT_SECRET`.

**Request body:**

```json
{
  "code": "<authorization_code>",
  "codeVerifier": "<pkce_code_verifier_min_43_chars>",
  "redirectUri": "http://127.0.0.1:<ephemeral_port>/callback",
  "state": "<opaque_csrf_state>"
}
```

**Server validation:**

1. Validate `code`, `codeVerifier` (length `43..128`, base64url charset), `state`, and `redirectUri` are non-empty strings.
2. Validate `redirectUri` against `SOUNDCLOUD_REDIRECT_URI_ALLOWLIST` (strict `http://127.0.0.1:<port>/callback`, never `localhost`, no open redirects, no extra query/fragment).
3. Send `application/x-www-form-urlencoded` `POST` to `SOUNDCLOUD_TOKEN_URL` with `grant_type=authorization_code`, `client_id`, `client_secret`, `redirect_uri`, `code`, and `code_verifier`.

**Response `200 OK`:**

```json
{
  "accessToken": "<access_token>",
  "refreshToken": "<single_use_refresh_token>",
  "tokenType": "OAuth",
  "expiresIn": 3600,
  "expiresAt": 1767124800000,
  "scope": ""
}
```

**Error responses:**

| HTTP | Body `code` / `error` | Desktop handling |
|---|---|---|
| `400` / `401` | `invalid_grant` or `REAUTH_REQUIRED` | Marked as `REAUTH_REQUIRED` (no silent retry) |
| `400` / `401` | `invalid_request` / `TOKEN_EXCHANGE_REJECTED` | Surface failure; do not persist unverified session |
| `429` | `RATE_LIMITED` (+ `Retry-After` header) | Transient backoff; do not wipe existing session |
| `5xx` | `TRANSIENT_ERROR` | Transient failure; preserve existing vault state |

### 4.3 `POST /v1/oauth/soundcloud/refresh`

Refreshes an access token and returns the newly rotated **single-use** `refreshToken`.

**Request body:**

```json
{
  "refreshToken": "<current_single_use_refresh_token>"
}
```

**Response `200 OK`:**

```json
{
  "accessToken": "<new_access_token>",
  "refreshToken": "<rotated_single_use_refresh_token>",
  "tokenType": "OAuth",
  "expiresIn": 3600,
  "expiresAt": 1767124800000,
  "scope": ""
}
```

**Error responses:**

| HTTP | Body `code` / `error` | Desktop handling |
|---|---|---|
| `400` / `401` | `invalid_grant` / `REAUTH_REQUIRED` | Marks `reauthRequired: true` while keeping account record for explicit re-auth; clears dead tokens |
| `429` | `RATE_LIMITED` (+ `Retry-After` header) | Preserves encrypted `refreshToken` untouched |
| `5xx` | `TRANSIENT_ERROR` | Preserves encrypted `refreshToken` untouched |

### 4.4 `POST /v1/oauth/soundcloud/revoke`

Optional best-effort revocation called when the user disconnects SoundCloud. Local desktop disconnect always deletes only the `'soundcloud'` entry from the multi-provider vault even if this endpoint is unreachable or unimplemented.

**Request body:**

```json
{
  "refreshToken": "<optional_refresh_token>",
  "accessToken": "<optional_access_token>"
}
```

**Response `200 OK`:**

```json
{
  "ok": true
}
```

## 5. Single-Use Refresh Rotation Locking

Because SoundCloud invalidates a `refresh_token` immediately upon use:

1. **Client layer:** `SoundCloudAuthService.refreshAccessToken()` enforces a single-flight promise lock and immediately persists the rotated `refreshToken` via `vault.saveProvider('soundcloud', ...)` **before** returning.
2. **Server layer:** Hash incoming `refreshToken` values with SHA-256 (never store raw tokens in lock keys or logs) and serialize concurrent refresh calls per token hash using a short-lived lock.
3. **In-flight deduplication:** If two identical requests arrive concurrently while the upstream SoundCloud token request is running, wait for the single upstream request instead of sending two parallel requests.
4. **Never log or persist plaintext tokens:** Any short-lived idempotency cache (if used for dropped-response retries) must be strictly memory-only or encrypted with a TTL of a few seconds and zero disk logging.
5. **Transient-error safety:** Never translate SoundCloud `429`, `5xx`, or network timeouts into `400`/`401` (`REAUTH_REQUIRED`); clients rely on that distinction to keep encrypted refresh tokens intact during outages.

## 6. Security, Rate Limiting & No-Logging Policy

- **Rate limiting:** Enforce per-IP and global burst limits on `/exchange`, `/refresh`, and `/revoke`; respond with `429` and numeric `Retry-After` seconds.
- **No-logging policy:** Access logs, error logs, APM traces, and crash reports must **never** record:
  - `Authorization` headers
  - `SOUNDCLOUD_CLIENT_SECRET`
  - Authorization `code` values
  - PKCE `codeVerifier` or `state` values
  - `accessToken` or `refreshToken` values
  - Raw upstream SoundCloud request/response bodies
- **TLS & redirects:** Terminate TLS 1.2+ strictly on production deployments; disable HTTP redirects when calling upstream `secure.soundcloud.com`.
- **Origin separation:** Broker endpoints serve desktop native HTTPS clients and must not enable wildcard browser CORS credentials.
