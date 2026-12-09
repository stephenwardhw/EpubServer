import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const pkgPath = path.join(rootDir, 'package.json');
const envPath = path.join(rootDir, '.env');

function incrementPatchVersion(version) {
  const match = String(version || '').trim().match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) return '1.2.1';
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]) + 1;
  return `${major}.${minor}.${patch}`;
}

const rawPkg = fs.readFileSync(pkgPath, 'utf-8');
const pkg = JSON.parse(rawPkg);
const previousVersion = pkg.version || '1.2.0';
const nextVersion = incrementPatchVersion(previousVersion);

pkg.version = nextVersion;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');

// Keep active .env BUILD_VERSION synchronized if a non-commented BUILD_VERSION entry exists
if (fs.existsSync(envPath)) {
  const rawEnv = fs.readFileSync(envPath, 'utf-8');
  if (/^[ \t]*BUILD_VERSION[ \t]*=/m.test(rawEnv)) {
    const updatedEnv = rawEnv.replace(
      /^([ \t]*BUILD_VERSION[ \t]*=).*$/m,
      `$1"${nextVersion}"`
    );
    if (updatedEnv !== rawEnv) {
      fs.writeFileSync(envPath, updatedEnv, 'utf-8');
    }
  }
}

console.log(`[build-version] ${previousVersion} -> ${nextVersion}`);
