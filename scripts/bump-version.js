/**
 * Consistent release versioning script for CorpSec Guard Portal.
 *
 * Updates application/frontend/version.json (auto-incrementing android_version_code
 * and bumping versionName cleanly via --patch | --minor | --major | --set X.Y.Z).
 * android/app/build.gradle reads android_version_code and version directly from version.json.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const VERSION_FILE = path.resolve(__dirname, '..', 'application', 'frontend', 'version.json');

function bumpSemver(current, mode, explicitVersion) {
  if (explicitVersion) {
    if (!/^\d+\.\d+\.\d+$/.test(explicitVersion)) {
      throw new Error(`Invalid explicit version '${explicitVersion}'. Expected X.Y.Z`);
    }
    return explicitVersion;
  }
  const match = String(current || '2.6.0').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return '2.6.0';
  let major = parseInt(match[1], 10);
  let minor = parseInt(match[2], 10);
  let patch = parseInt(match[3], 10);
  if (mode === 'major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (mode === 'minor') {
    minor += 1;
    patch = 0;
  } else if (mode === 'patch') {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

function main() {
  const args = process.argv.slice(2);
  let mode = 'patch';
  let explicit = null;
  if (args.includes('--major')) mode = 'major';
  else if (args.includes('--minor')) mode = 'minor';
  else if (args.includes('--keep-name')) mode = 'keep';
  const setIdx = args.indexOf('--set');
  if (setIdx >= 0 && args[setIdx + 1]) {
    explicit = args[setIdx + 1];
  }

  const data = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
  const prevCode = Number(data.android_version_code || 1);
  const nextCode = prevCode + 1;
  const nextName = mode === 'keep' && !explicit
    ? String(data.version || '2.6.0')
    : bumpSemver(data.version, mode, explicit);

  const todayStr = new Date().toISOString().slice(0, 10);
  data.android_version_code = nextCode;
  data.version = nextName;
  data.release_date = todayStr;
  data.build_number = Number(String(todayStr.replace(/-/g, '')) + String(nextCode).padStart(2, '0'));
  data.release_name = `CorpSec Enterprise ${nextName}`;

  fs.writeFileSync(VERSION_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log(`[bump-version] versionName=${nextName}, android_version_code=${nextCode}, build_number=${data.build_number}`);
}

main();
