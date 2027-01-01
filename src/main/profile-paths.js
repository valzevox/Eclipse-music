// src/main/profile-paths.js
// JavaScript (CommonJS) / src/main/profile-paths.js / Node.js / Electron Main / Eclipse PC
'use strict';

const fs = require('fs');
const path = require('path');
const { DEFAULT_ID, validId, assertValidId, getActiveId } = require('../shared/profiles-core');

function pathExistsNoFollow(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

function assertNotSymlink(p, message) {
  if (!pathExistsNoFollow(p)) return false;
  const stat = fs.lstatSync(p);
  if (stat.isSymbolicLink()) {
    const err = new Error(message || 'Refusing to follow symlink for profile directory');
    err.code = 'UNSAFE_SYMLINK';
    throw err;
  }
  return true;
}

function resolveContainedProfileDir(baseDir, profileId) {
  const id = assertValidId(profileId);
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    const err = new Error('Invalid base directory for profile path');
    err.code = 'INVALID_BASE_DIR';
    throw err;
  }
  const resolvedBase = path.resolve(baseDir);
  if (id === DEFAULT_ID) {
    return resolvedBase;
  }
  const profilesRoot = path.resolve(resolvedBase, 'profiles');
  const target = path.resolve(profilesRoot, id);
  const rel = path.relative(profilesRoot, target);
  if (!rel || rel !== id || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error('Profile directory escapes profiles root');
    err.code = 'PATH_TRAVERSAL';
    throw err;
  }

  const rootExists = assertNotSymlink(profilesRoot, 'Refusing to follow symlinked profiles root directory');
  const targetExists = assertNotSymlink(target, 'Refusing to follow symlinked profile directory');

  if (rootExists && pathExistsNoFollow(resolvedBase)) {
    const realBase = fs.realpathSync(resolvedBase);
    const realRoot = fs.realpathSync(profilesRoot);
    const rootRel = path.relative(realBase, realRoot);
    if (!rootRel || rootRel !== 'profiles' || rootRel.startsWith('..') || path.isAbsolute(rootRel)) {
      const err = new Error('Profiles root escapes base directory');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (targetExists) {
      const realTarget = fs.realpathSync(target);
      const targetRel = path.relative(realRoot, realTarget);
      if (!targetRel || targetRel !== id || targetRel.startsWith('..') || path.isAbsolute(targetRel)) {
        const err = new Error('Profile directory escapes profiles root');
        err.code = 'PATH_TRAVERSAL';
        throw err;
      }
    }
  }
  return target;
}

function getProfileVaultPaths({ userDataDir, dataDir }, profileId = DEFAULT_ID) {
  const id = assertValidId(profileId);
  const pDataDir = resolveContainedProfileDir(dataDir, id);
  const pUserDataDir = resolveContainedProfileDir(userDataDir, id);
  return {
    profileId: id,
    dataDir: pDataDir,
    userDataDir: pUserDataDir,
    ytmAccountsEnc: path.join(pDataDir, 'ytm-accounts.enc'),
    ytmAccountsJson: path.join(pDataDir, 'ytm-accounts.json'),
    ytmMasterKey: path.join(pDataDir, '.ytm-master-key.bin'),
    ytmTvOAuthEnc: path.join(pDataDir, 'ytm-tv-oauth.enc'),
    googleOAuthEnc: path.join(pDataDir, 'google-oauth.enc'),
    ytLogoutFlag: path.join(pDataDir, '.yt-logged-out'),
    ytProfileCache: path.join(pDataDir, 'yt_profile.json'),
    externalVaultJson: path.join(pUserDataDir, 'external-session.vault.json'),
    externalQueryCacheJson: path.join(pUserDataDir, 'external-web-queries.json'),
    lastfmAuthEnc: path.join(pUserDataDir, 'lastfm-auth.enc'),
    syncGroupEnc: path.join(pDataDir, 'sync-group.enc'),
    storagePartition: id === DEFAULT_ID ? 'persist:eclipse-google' : `persist:eclipse-google-${id}`
  };
}

function removeProfileVaultDirs({ userDataDir, dataDir }, profileId) {
  const id = assertValidId(profileId);
  if (id === DEFAULT_ID) {
    const err = new Error('Refusing to remove default profile vault directory');
    err.code = 'PROTECTED_PROFILE';
    throw err;
  }

  const bases = [];
  if (typeof dataDir === 'string' && dataDir.trim()) bases.push(path.resolve(dataDir));
  if (typeof userDataDir === 'string' && userDataDir.trim()) {
    const u = path.resolve(userDataDir);
    if (!bases.includes(u)) bases.push(u);
  }

  const removed = [];
  for (const base of bases) {
    const profilesRoot = path.resolve(base, 'profiles');
    if (assertNotSymlink(profilesRoot, 'Refusing to follow symlinked profiles root while deleting profile directory') === false) {
      continue;
    }
    const target = resolveContainedProfileDir(base, id);
    const rel = path.relative(profilesRoot, target);
    if (!rel || rel !== id || rel.startsWith('..') || path.isAbsolute(rel)) {
      const err = new Error('Refusing to delete path outside profiles root');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    if (!assertNotSymlink(target, 'Refusing to follow symlink while deleting profile directory')) {
      continue;
    }
    const realRoot = fs.realpathSync(profilesRoot);
    const realTarget = fs.realpathSync(target);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel !== id || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      const err = new Error('Refusing to delete resolved path outside profiles root');
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(target);
  }
  return { profileId: id, removed };
}

function resolveActiveProfileIdFromStorage(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return DEFAULT_ID;
  const candidate = getActiveId(snapshot);
  return validId(candidate) ? candidate : DEFAULT_ID;
}

module.exports = {
  DEFAULT_ID,
  validId,
  assertValidId,
  resolveContainedProfileDir,
  getProfileVaultPaths,
  removeProfileVaultDirs,
  resolveActiveProfileIdFromStorage
};
