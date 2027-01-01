const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { tutorialDone } = require('../src/shared/platform');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withCleanPlatform(envOverrides, fn) {
  const prevEnv = {};
  for (const [k, v] of Object.entries(envOverrides)) {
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

test('tutorialDone detects eclipse-library.db in userDataPath', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-db-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'eclipse-library.db'), '');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir }), true);
  });
});

test('tutorialDone detects storage.json in userDataPath', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-storage-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{}');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir }), true);
  });
});

test('tutorialDone detects legacy .rifftutorial marker only', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-riff-');
  const dataDir = makeTempDir('eclipse-dd-empty-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, '.rifftutorial'), '1');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir }), true);
  });
});

test('tutorialDone detects legacy old path in DATA_DIR', (t) => {
  const dataRoot = makeTempDir('eclipse-dd-legacy-');
  const eclipseDataDir = path.join(dataRoot, process.platform === 'win32' ? 'Eclipse' : '.eclipse');
  fs.mkdirSync(eclipseDataDir, { recursive: true });
  fs.writeFileSync(path.join(eclipseDataDir, '.eclipsetutorial'), '1');
  t.after(() => fs.rmSync(dataRoot, { recursive: true, force: true }));

  withCleanPlatform({ APPDATA: dataRoot, HOME: dataRoot }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: '' }), true);
  });
});

test('tutorialDone returns false for fresh install with empty dir or unrelated files', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-fresh-');
  const dataDir = makeTempDir('eclipse-dd-fresh-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'unrelated.txt'), 'hello');
  const isolatedExists = (p) => {
    if (String(p).startsWith('C:\\Eclipse\\')) return false;
    return fs.existsSync(p);
  };
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: userDataDir, existsSync: isolatedExists }), false);
    assert.equal(fs.existsSync(path.join(userDataDir, 'unrelated.txt')), true);
  });
});

test('tutorialDone handles userData !== DATA_DIR', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-diff-');
  const dataDir = makeTempDir('eclipse-dd-diff-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'eclipse-library.db'), 'db');
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.notEqual(p.DATA_DIR, userDataDir);
    assert.equal(p.tutorialDone({ userDataPath: userDataDir }), true);
  });
});

test('tutorialDone handles missing/unreadable optional marker without throwing', () => {
  const throwingExists = () => { throw new Error('EACCES'); };
  assert.equal(tutorialDone({ userDataPath: path.join(os.tmpdir(), 'non-existent-eclipse-dir-xyz'), existsSync: throwingExists }), false);
  assert.equal(tutorialDone({ existsSync: () => false }), false);
});

test('tutorialDone normalizes Windows-style mixed paths', (t) => {
  const userDataDir = makeTempDir('eclipse-ud-norm-');
  const dataDir = makeTempDir('eclipse-dd-norm-');
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(userDataDir, 'storage.json'), '{}');
  const unnormalized = `${userDataDir}${path.sep}.${path.sep}sub${path.sep}..${path.sep}`;
  withCleanPlatform({ APPDATA: dataDir, HOME: dataDir }, (p) => {
    assert.equal(p.tutorialDone({ userDataPath: unnormalized }), true);
  });
});
