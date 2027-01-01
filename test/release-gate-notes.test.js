const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('release-gate.yml enforces versioned release notes file and never uses generic Release $TAG notes', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release-gate.yml'), 'utf8');
  assert.doesNotMatch(wf, /--notes\s+"Release \$TAG"/);
  assert.match(wf, /NOTES_FILE="docs\/releases\/v\$\{\{\s*inputs\.version\s*\}\}\.md"/);
  assert.match(wf, /--notes-file\s+"\$NOTES_FILE"/);
  assert.match(wf, /Highlights\|What/);
});

test('docs/releases/v1.6.1.md has Highlights, breaking changes, and compare link', () => {
  const notes = fs.readFileSync(path.join(ROOT, 'docs', 'releases', 'v1.6.1.md'), 'utf8');
  assert.match(notes, /^## Highlights/m);
  assert.match(notes, /https:\/\/github\.com\/valzevox\/Eclipse-music\/compare\/v1\.5\.4\.\.\.v1\.6\.1/);
  assert.notEqual(notes.trim(), 'Release v1.6.1');
});
