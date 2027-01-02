# Release Theme Rollout Policy

## Overview
Eclipse supports an opt-in, registry-driven post-update theme rollout policy for releases that introduce a featured seasonal or studio theme.

## Registry (`src/shared/release-theme-actions.json`)
- `schemaVersion`: Must be `1`.
- `releases`: Map of semver version strings (e.g. `"1.6.2"`) to rollout descriptors:
  - `featuredThemeId`: Allowlisted theme ID (`"holiday-tet"`, `"holiday-christmas"`, or `"preset:<id>"`).
  - `introducedThemeIds`: Non-empty array of unique theme IDs that must include `featuredThemeId`.
  - `autoApplyOnUpgrade`: Boolean indicating whether upgrading to this version auto-applies `featuredThemeId`.
  - `notification`: Object with `title`, `description`, `keepLabel`, `revertLabel`, and `settingsLabel`.

## Rollout Guarantees
1. **Upgrade-Only:** Never fires on first install (`eclipse_last_seen_version` unset), downgrade, or same-version restart.
2. **Backup & Revert:** Backs up the user's previous theme preference before applying, and provides Keep / Revert / Open Theme Settings inside the existing `update-notifier.js` post-update modal (no duplicate modals).
3. **Crash Recovery:** Persists `pending_apply` state before applying so an interrupted startup retries cleanly.
