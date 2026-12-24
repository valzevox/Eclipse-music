const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ARCH_ENUM = {
  0: 'ia32',
  1: 'x64',
  2: 'armv7l',
  3: 'arm64',
  4: 'universal',
};

const SUPPORTED_ORT_TARGETS = new Set([
  'win32/x64',
  'win32/arm64',
  'darwin/arm64',
  'linux/x64',
  'linux/arm64',
]);

function resolveArchName(arch) {
  if (typeof arch === 'string' && arch.trim()) return arch.trim();
  if (typeof arch === 'number' && ARCH_ENUM[arch]) return ARCH_ENUM[arch];
  return process.arch;
}

function pruneOnnxRuntimeBinaries(context) {
  const platform = context.electronPlatformName;
  const arch = resolveArchName(context.arch);
  const productFilename = context.packager?.appInfo?.productFilename;
  const resourcesDir = platform === 'darwin' && productFilename
    ? path.join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  const napiDir = path.join(
    resourcesDir,
    'app.asar.unpacked',
    'node_modules',
    'onnxruntime-node',
    'bin',
    'napi-v6'
  );
  if (!fs.existsSync(napiDir)) return;

  const targetKey = `${platform}/${arch}`;
  if (!SUPPORTED_ORT_TARGETS.has(targetKey)) {
    fs.rmSync(napiDir, { recursive: true, force: true });
    console.log(`[afterPack] pruned ORT bin/napi-v6 for unsupported target ${targetKey}`);
    return;
  }

  for (const osEntry of fs.readdirSync(napiDir, { withFileTypes: true })) {
    const osPath = path.join(napiDir, osEntry.name);
    if (osEntry.name !== platform) {
      fs.rmSync(osPath, { recursive: true, force: true });
      console.log(`[afterPack] pruned ORT ${osEntry.name} (keeping ${targetKey})`);
      continue;
    }
    if (!osEntry.isDirectory()) continue;
    for (const archEntry of fs.readdirSync(osPath, { withFileTypes: true })) {
      if (archEntry.name !== arch) {
        const archPath = path.join(osPath, archEntry.name);
        fs.rmSync(archPath, { recursive: true, force: true });
        console.log(`[afterPack] pruned ORT ${osEntry.name}/${archEntry.name} (keeping ${targetKey})`);
      }
    }
  }
}

module.exports = async function (context) {
  pruneOnnxRuntimeBinaries(context);
  if (context.electronPlatformName !== 'win32') return;
  const exePath = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`);
  const icoPath = path.resolve(__dirname, '../../assets/icon.ico');
  const rcedit = path.resolve(__dirname, '../../node_modules/electron-winstaller/vendor/rcedit.exe');
  if (!fs.existsSync(exePath) || !fs.existsSync(icoPath) || !fs.existsSync(rcedit)) return;

  const tmpExe = path.join(os.tmpdir(), `eclipse_rcedit_${Date.now()}.exe`);
  fs.copyFileSync(exePath, tmpExe);
  try {
    execFileSync(rcedit, [tmpExe, '--set-icon', icoPath]);
  } catch (e) {
    try { fs.unlinkSync(tmpExe); } catch (_) {}
    return;
  }

  // Retry copy back with backoff to prevent antivirus / signtool locks
  let copied = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.copyFileSync(tmpExe, exePath);
      copied = true;
      break;
    } catch (err) {
      if (attempt < 4) {
        await new Promise(r => setTimeout(r, 600));
      }
    }
  }
  try { fs.unlinkSync(tmpExe); } catch (_) {}
};
