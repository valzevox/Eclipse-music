# Global i18n & Locale Detection Audit

## Scope
Audit of Eclipse PC interface localization, first-run locale detection, catalog resolution, and separation from lyrics translation/transliteration.

## Findings
1. **UI Locales vs. Lyrics Translation Targets**:
   - Previously, `TRANSLATION_LANGUAGES` in `src/renderer/app.js` and `src/renderer/welcome.html` included `romaji` (Romanized / Pinyin / Romaja) and was reused for the interface language selector.
   - Resolution: `src/shared/locale-registry.js` now separates `UI_LOCALES` from `TRANSLITERATION_MODES` and `LYRICS_TRANSLATION_TARGETS`. `romaji` is strictly excluded from UI locales.
2. **BCP-47 Normalization & Fallback**:
   - Previously, raw locale strings were compared directly without BCP-47 normalization (`vi-VN` -> `vi`, `zh-Hant-TW` -> `zh-TW`, `zh-Hans-CN` -> `zh-CN`).
   - Resolution: `src/shared/locale-core.js` implements `normalizeBcp47()` and `resolveUiLocale()` with deterministic `exact -> language -> nearest -> en` fallback.
3. **First-Run Detection**:
   - Previously, Welcome and Main App defaulted directly to `'en'` when `eclipse_ui_lang` was unset.
   - Resolution: `detectFirstRunLocale()` evaluates `eclipse_ui_lang` (always wins) -> `app.getLocale()` -> `navigator.languages` / `navigator.language` -> `regionHint` -> `'en'`, without network blocking or ISP inference.
4. **Synchronous Catalogs & RTL Support**:
   - Added synchronous JSON catalogs in `src/renderer/i18n/catalogs/{en,vi,ja,ko,zh-CN,zh-TW,ar}.json`.
   - `syncDocumentDirection()` updates `document.documentElement.lang` and `dir` (`ltr` / `rtl`).
5. **Async Race & Restart Prompt**:
   - `setInterfaceLocale()` increments `_i18nGeneration` to discard stale `/api/i18n-batch` responses and updates the UI in place without unnecessary restart dialogs.
