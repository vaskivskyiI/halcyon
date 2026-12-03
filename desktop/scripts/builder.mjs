// electron-builder for the Windows installers, with the app archive packed so that the installer can unpack it.
// The 7-Zip that electron-builder uses packs ARM64 executables with its ARM64 filter by default; the NSIS unpacker
// (nsis7z) does not know that filter and silently skipped every .exe and .dll, so the arm64 installer installed
// Halcyon without Halcyon.exe. BCJ is known to nsis7z (it only helps x86 code; ARM64 files are packed plainly).
import { spawnSync } from 'node:child_process';

process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ';
const r = spawnSync('electron-builder', process.argv.slice(2), { stdio: 'inherit', shell: true, env: process.env });
process.exit(r.status ?? 1);
