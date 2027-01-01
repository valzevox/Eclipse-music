const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { tutorialDone } = require('../src/shared/platform');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSqliteFile(filePath) {
  const buf = Buffer.alloc(100);
  buf.write('SQLite format 3\0', 0, 'utf8');
  fs.writeFileSync(filePath, buf);
}

function isolatedExists(p) {
  if (String(p).startsWith('C:\\Eclipse\\')) return false;
  return fs.existsSync(p);
}

function withCleanPlatform(envOverrides, fn) {
  const prevEnv = {};
  const merged = { ECLIPSE_DATA_DIR: undefined, LOCALAPPDATA: envOverrides.APPDATA, ...envOverrides };
  for (const [k, v] of Object.entries(merged)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const platformPath = require.resolve('../src/shared/platform');
  delete require.cache[platformPath];
  try {
    const freshPlatform = require('../src/shared/platform');
    return fn(freshPlatform);
  } finally {
    delete require.cache[platformPath];
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    require('../src/shared/platform');
  }
}

test('1. tutorialDone detects valid eclipse-library.db in userDataPath without creating WAL', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-db-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const dbPath = path.join(userDataDir, 'eclipse-library.db');
  makeSqliteFile(dbPath);
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), true);
    assert.equal(fs.existsSync(`${dbPath}-wal`), false);
    assert.equal(fs.existsSync(`${dbPath}-shm`), false);
  });
});

test('2. tutorialDone returns false for 0-byte or non-SQLite eclipse-library.db', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-bad-db-');
  const dataDir = makeTempDir('eclipse-dd-bad-db-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'eclipse-library.db'), '');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
    fs.writeFileSync(path.join(userDataDir, 'eclipse-library.db'), 'not-a-sqlite-header-at-all');
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
  });
});

test('3. tutorialDone detects non-empty storage.json in userDataPath', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-storage-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), JSON.stringify({ theme: 'dark' }));
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), true);
  });
});

test('4. tutorialDone returns false for empty {} storage.json', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-empty-json-');
  const dataDir = makeTempDir('eclipse-dd-empty-json-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{}');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
  });
});

test('5. tutorialDone returns false for empty string or whitespace storage.json', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-ws-json-');
  const dataDir = makeTempDir('eclipse-dd-ws-json-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '   \n\t  ');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
  });
});

test('6. tutorialDone returns false for malformed JSON in storage.json', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-bad-json-');
  const dataDir = makeTempDir('eclipse-dd-bad-json-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{broken');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
  });
});

test('7. tutorialDone returns false for JSON array in storage.json', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-arr-json-');
  const dataDir = makeTempDir('eclipse-dd-arr-json-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '[1, 2, 3]');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
  });
});

test('8. tutorialDone detects FALLBACK_STORAGE_FILE option', (t) => {
  const dir = makeTempDir('eclipse-fallback-storage-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fallbackFile = path.join(dir, 'custom-storage.json');
  fs.writeFileSync(fallbackFile, JSON.stringify({ playlists: [] }));
  assert.equal(tutorialDone({ fallbackStorageFile: fallbackFile, existsSync: isolatedExists }), true);
});

test('9. tutorialDone detects AUTOSAVE_PROFILE_FILE option', (t) => {
  const dir = makeTempDir('eclipse-autosave-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const autosaveFile = path.join(dir, 'profile-autosave.json');
  fs.writeFileSync(autosaveFile, JSON.stringify({ activeProfileId: 'default' }));
  assert.equal(tutorialDone({ autosaveProfileFile: autosaveFile, existsSync: isolatedExists }), true);
});

test('10. tutorialDone returns false for empty {} AUTOSAVE_PROFILE_FILE', (t) => {
  const dir = makeTempDir('eclipse-autosave-empty-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const autosaveFile = path.join(dir, 'profile-autosave.json');
  fs.writeFileSync(autosaveFile, '{}');
  assert.equal(tutorialDone({ autosaveProfileFile: autosaveFile, dataDir: dir, existsSync: isolatedExists }), false);
});

test('11. tutorialDone detects .eclipsetutorial in userDataPath', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-marker-');
  const dataDir = makeTempDir('eclipse-dd-marker-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, '.eclipsetutorial'), '1');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), true);
  });
});

test('12. tutorialDone detects read-only legacy .rifftutorial marker without mutating it', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-riff-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const riffPath = path.join(userDataDir, '.rifftutorial');
  fs.writeFileSync(riffPath, '1');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), true);
    assert.equal(fs.existsSync(path.join(userDataDir, '.eclipsetutorial')), false);
  });
});

test('13. tutorialDone detects .eclipsetutorial in DATA_DIR', (t) => {
  const dataRoot = makeTempDir('eclipse-dd-legacy-');
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

  withCleanPlatform({ APPDATA: dataRoot, HOME: dataRoot }, (p) => {
    fs.mkdirSync(p.DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(p.DATA_DIR, '.eclipsetutorial'), '1');
    assert.equal(p.tutorialDone({ userDataPath: '', existsSync: isolatedExists }), true);
  });
});

test('14. tutorialDone detects valid eclipse-library.db in DATA_DIR', (t) => {
  const dataRoot = makeTempDir('eclipse-dd-db-');
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

  withCleanPlatform({ APPDATA: dataRoot, HOME: dataRoot }, (p) => {
    fs.mkdirSync(p.DATA_DIR, { recursive: true });
    makeSqliteFile(path.join(p.DATA_DIR, 'eclipse-library.db'));
    assert.equal(p.tutorialDone({ userDataPath: '', existsSync: isolatedExists }), true);
  });
});

test('15. tutorialDone returns false for fresh install with empty dir or unrelated files', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-fresh-');
  const dataDir = makeTempDir('eclipse-dd-fresh-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'unrelated.txt'), 'hello');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
    assert.equal(fs.existsSync(path.join(userDataDir, 'unrelated.txt')), true);
  });
});

test('16. tutorialDone handles userData !== DATA_DIR', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-diff-');
  const dataDir = makeTempDir('eclipse-dd-diff-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  makeSqliteFile(path.join(userDataDir, 'eclipse-library.db'));
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.notEqual(p.DATA_DIR, userDataDir);
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), true);
  });
});

test('17. tutorialDone handles missing/unreadable optional marker without throwing', () => {
  const throwingExists = () => { throw new Error('EACCES'); };
  assert.equal(tutorialDone({ userDataPath: path.join(os.tmpdir(), 'non-existent-eclipse-dir-xyz'), existsSync: throwingExists }), false);
  assert.equal(tutorialDone({ existsSync: () => false }), false);
});

test('18. tutorialDone handles readFileSync/statSync throwing without crashing', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-throw-');
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{"a":1}');
  fs.writeFileSync(path.join(userDataDir, 'eclipse-library.db'), 'SQLite format 3\0');
  assert.equal(
    tutorialDone({
      userDataPath: userDataDir,
      dataDir: userDataDir,
      existsSync: (p) => String(p).startsWith(userDataDir) && fs.existsSync(p),
      readFileSync: () => { throw new Error('EPERM'); },
      statSync: () => { throw new Error('EPERM'); },
    }),
    false
  );
});

test('19. tutorialDone normalizes mixed paths', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-norm-');
  const dataDir = makeTempDir('eclipse-dd-norm-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{"ok":true}');
  const unnormalized = `${userDataDir}${path.sep}.${path.sep}sub${path.sep}..${path.sep}`;
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: unnormalized, existsSync: isolatedExists }), true);
  });
});

test('20. tutorialDone supports path.win32 normalization for Windows paths', () => {
  const winUserData = 'C:\\Users\\Operator\\AppData\\Roaming\\Eclipse\\sub\\..\\';
  const expectedMarker = 'C:\\Users\\Operator\\AppData\\Roaming\\Eclipse\\.eclipsetutorial';
  const result = tutorialDone({
    userDataPath: winUserData,
    dataDir: 'C:\\Users\\Operator\\AppData\\Roaming\\Eclipse',
    pathImpl: path.win32,
    existsSync: (p) => p === expectedMarker,
  });
  assert.equal(result, true);
});
