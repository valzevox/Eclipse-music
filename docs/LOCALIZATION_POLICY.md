# Eclipse Localization Policy

## 1. Supported Interface Locales
- `en` (English, LTR)
- `vi` (Vietnamese, LTR)
- `ja` (Japanese, LTR)
- `ko` (Korean, LTR)
- `zh-CN` (Chinese Simplified, LTR)
- `zh-TW` (Chinese Traditional, LTR)
- `ar` (Arabic, RTL)

## 2. Precedence & Privacy
- Explicit user choice (`eclipse_ui_lang`) always takes precedence over OS/browser locale.
- First-run detection uses local signals only (`app.getLocale()`, `navigator.languages`, `navigator.language`, optional `regionHint`).
- Language is never inferred from IP/ISP, and Welcome never blocks on network requests.

## 3. Lyrics vs. UI Separation
- Lyrics translation and transliteration (`romaji`) are governed separately from UI catalogs.
- `/api/i18n-batch` requests for UI strings carry `mode: 'ui'` and are guarded by generation tokens to prevent stale async overwrites.
