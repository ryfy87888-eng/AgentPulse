'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

function copyDirSync(src, dest, excludeNames = new Set()) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeNames.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyDirSync(s, d, excludeNames);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function patchExeIcon(exePath, icoPath) {
  try {
    const ResEdit = require('resedit');
    const data = fs.readFileSync(exePath);
    const exe = ResEdit.NtExecutable.from(data);
    const res = ResEdit.NtExecutableResource.from(exe);
    const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
    ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      1,
      1033,
      iconFile.icons.map((item) => item.data)
    );
    const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
    if (viList.length > 0) {
      const vi = viList[0];
      vi.setStringValues(
        { lang: 1033, codepage: 1200 },
        {
          FileDescription: 'AgentPulse - AI Usage Dynamic Island',
          ProductName: 'AgentPulse',
          OriginalFilename: 'AgentPulse.exe',
          InternalName: 'AgentPulse',
        }
      );
      vi.outputToResourceEntries(res.entries);
    }
    res.outputResource(exe);
    fs.writeFileSync(exePath, Buffer.from(exe.generate()));
    console.log('Embedded icon & version metadata into AgentPulse.exe');
  } catch (err) {
    console.warn('Warning: could not embed PE icon (shortcut icon will still work):', err.message);
  }
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const zipPath = path.join(root, '.electron-cache', 'electron-v35.7.5-win32-x64.zip');
  const outDir = path.join(root, 'dist', 'AgentPulse-win32-x64');
  const icoPath = path.join(root, 'assets', 'icon.ico');

  if (!fs.existsSync(zipPath)) {
    throw new Error(`Electron runtime zip not found at ${zipPath}`);
  }

  console.log('Cleaning output directory...');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  console.log('Extracting Electron v35.7.5 win32-x64 runtime...');
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' }
  );

  // Remove default Electron sample app
  const defaultAsar = path.join(outDir, 'resources', 'default_app.asar');
  if (fs.existsSync(defaultAsar)) fs.unlinkSync(defaultAsar);

  // Copy AgentPulse app payload into resources/app
  const appDir = path.join(outDir, 'resources', 'app');
  fs.mkdirSync(appDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(appDir, 'package.json'));
  copyDirSync(path.join(root, 'src'), path.join(appDir, 'src'), new Set(['test-collectors.js']));
  copyDirSync(path.join(root, 'assets'), path.join(appDir, 'assets'));

  // Rename electron.exe -> AgentPulse.exe
  const oldExe = path.join(outDir, 'electron.exe');
  const newExe = path.join(outDir, 'AgentPulse.exe');
  fs.renameSync(oldExe, newExe);

  if (fs.existsSync(icoPath)) {
    await patchExeIcon(newExe, icoPath);
  }

  console.log('Packaged successfully:', newExe);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
