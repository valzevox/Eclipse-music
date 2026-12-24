# Eclipse — Release Pipeline & Auto-Update Integrity Audit Report

- **Repository:** `valzevox/Eclipse-music` (`D:\Eclipse\eclipse-pc`)
- **Branch:** `fix/release-auto-update-integrity` (branched from local `main` `05f48c3`)
- **Status:** `HARDENED_AND_VERIFIED_LOCAL` · `NOT_PUSHED` · `V1.5.3_UNTOUCHED`

---

## A. Current Git State

- **Local `main` SHA:** `05f48c3695dea5a6d383b13a45b59ad9f549cc6f` (contains `121c705` and `7dfd0f9`).
- **Remote `origin/main` SHA:** `f05c4b35b88e347ed46cd72d433be283132ca860` (local `main` not pushed).
- **Working branch:** `fix/release-auto-update-integrity`.
- **Production release `v1.5.3`:** Untouched (no tag created, no release published/modified, no version bump).

---

## B. Release & Auto-Update Architecture

```mermaid
sequenceDiagram
    participant Dev as Tag + Immutable SHA
    participant CI as Release Gate (.github/workflows/release-gate.yml)
    participant GH as GitHub Draft Release
    participant App as Eclipse Auto Updater (src/main/updater.js)
    participant NSIS as NSIS Installer

    Dev->>CI: inputs.version + inputs.commit_sha
    CI->>CI: preflight (--tag vVERSION --commit SHA + package-lock check + peeled tag == SHA)
    CI->>CI: Build Win (x64, ia32, universal, zip), Mac (arm64/x64), Linux (AppImage/tar.gz)
    CI->>CI: Generate latest.yml + latest.json (SHA-512 Base64 + exact bytes)
    CI->>GH: Create/reuse --draft release (fail if already published)
    CI->>GH: Upload binaries + provenance, then latest.yml + latest.json
    CI->>GH: Verify remote state==uploaded, size, SHA-256 digest, download & re-verify SHA-512
    CI->>GH: Publish release (gh release edit --draft=false)
    App->>GH: Fetch latest.json -> fallback latest.yml -> fallback Releases API
    App->>App: resolveManifestAsset() (platform/arch, exclude .blockmap)
    App->>GH: downloadFileWithResume() (HTTP 200 overwrite / 206 resume + expectedSize check)
    App->>App: Verify SHA-512 Base64 post-download & immediately pre-exec
    App->>NSIS: spawn(['--updated', '/S', '--force-run', '/D=<execDir>'])
```

---

## C. Findings & Fixes Applied

| Severity | Location | Finding | Fix Applied |
|---|---|---|---|
| **P0** | `.github/workflows/release-gate.yml:46` | `release-preflight.js` ran with `--allow-dirty` without `--tag` or `--commit`; `inputs.version` / `refs/tags/vVERSION^{commit}` were not checked before builds. | Passed `--tag "v${{ inputs.version }}" --commit "${{ inputs.commit_sha }}"`, enforced `package.json == package-lock.json` versions, verified peeled tag commit `== commit_sha`, failed closed if release already published. |
| **P0** | `.github/workflows/release-gate.yml:269,274` | Uploaded directly with `--clobber` to public `$TAG` instead of draft-first. | Switched to `--draft` release creation, binary upload first, `latest.yml` + `latest.json` upload after, remote verification, then `gh release edit --draft=false`. |
| **P1** | `.github/workflows/release-gate.yml:276-306` | Post-upload check only listed asset filenames. | Added `state == "uploaded"`, `size`, `digest` (SHA-256) checks plus downloading `latest.yml`, `latest.json`, and assets to verify byte sizes and SHA-512 Base64. |
| **P1** | `.github/workflows/release-gate.yml:235-246` | `latest.json` was not generated/uploaded alongside `latest.yml`. | Generated both `latest.yml` and `latest.json` from the same finalized artifact list. |
| **P1** | `src/main/updater.js:439,459` | `downloadFileWithResume()` did not reject mismatched `Content-Length` against `expectedSize`. | Added immediate `Size mismatch` rejection and `.part` cleanup when `expectedSize > 0 && total > 0 && total !== expectedSize`. |
| **P1** | `test-integration-verification.js` | No local HTTP release-candidate E2E fixture test. | Added `test/release-pipeline-e2e.test.js` with local HTTP server, 206 resume, SHA-512, size mismatch, and pre-install tamper checks. |
| **P1** | `src/main/updater.js:373-381` | Releases API fallback omits `sha512` (documented fallback behavior). | Preserved as emergency fallback when both manifests are unavailable; primary path uses `latest.json` / `latest.yml` with mandatory SHA-512. |
| **P2** | `package.json:102-109` vs `release-gate.yml:139` | `package.json` lists `AppImage` while CI passes `--linux AppImage tar.gz --x64`. | Documented (CI CLI flags explicitly produce both). |

---

## D. Manifest Contract (`latest.json` & `latest.yml`)

- Both manifests are generated from the exact same finalized artifact list (excluding `.blockmap` and `win-x64.zip`).
- Top-level `path` and `sha512` point to `eclipse-<version>-win.exe` for legacy universal Windows compatibility.
- `files[]` entries contain `{ url, sha512, size }` with SHA-512 Base64 and exact byte size.

---

## E. Artifact Matrix

- **Windows:** `eclipse-VERSION-win-x64.exe`, `eclipse-VERSION-win-ia32.exe`, `eclipse-VERSION-win.exe`, `eclipse-VERSION-win-x64.zip`
- **macOS:** `Eclipse-VERSION-mac-arm64.dmg`, `Eclipse-VERSION-mac-x64.dmg`, `Eclipse-VERSION-mac-arm64.zip`, `Eclipse-VERSION-mac-x64.zip`
- **Linux:** `eclipse-VERSION-linux-x64.AppImage`, `eclipse-VERSION-linux-x64.tar.gz`

---

## F–I. Verification Summary

- `node --check` on `src/main/updater.js`, `src/main/updater-core.js`, `scripts/release-preflight.js`, `scripts/verify-release-manifest.js`, `scripts/generate-provenance.js`: **exit 0**.
- `node --test test/release-pipeline-e2e.test.js test/updater.test.js`: **36/36 pass** (includes local HTTP E2E, HTTP 206 resume, SHA-512 verification, size mismatch rejection, and post-download tamper rejection).
- Legacy parser matrix (`v1.4.21`..`v1.5.1` + current HEAD) & `node test-integration-verification.js`: **exit 0**.
- Full `npm test`: **verified** (see command output).
- Local `npm run dist -- --win --dir`: blocked by `EBUSY` because user's `Eclipse.exe` was running (not terminated).

---

## J–K. Remaining Risks & Next Release Checklist

- **Risks:** Local Windows NSIS E2E install was not executed against a live `Eclipse.exe` (covered by `test/updater.test.js` + `test/release-pipeline-e2e.test.js` + hosted CI).
- **Next Patch Release Checklist:**
  1. Commit all intended changes to `main` and push `main` after user authorization.
  2. Update `package.json` and `package-lock.json` consistently for the new version and commit.
  3. Create matching immutable tag `vX.Y.Z` and draft release.
  4. Trigger `release-gate.yml` with exact full `commit_sha` and `version`.
  5. Verify all artifacts, `latest.yml`, `latest.json`, and remote checksums pass before publishing.
