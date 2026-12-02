/**
 * Stages unbundled static Guard Portal assets from application/frontend/ into capacitor-web/
 * without modifying the web deployment or introducing any bundler.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'application', 'frontend');
const OUT_DIR = path.join(ROOT, 'capacitor-web');

const EXCLUDED_FILES = new Set([
  'desktop-entry.js',
  '.DS_Store',
  'Thumbs.db',
]);
const EXCLUDED_EXTS = new Set(['.map', '.bak', '.tmp', '.log']);

function shouldExclude(relPath, entryName) {
  if (EXCLUDED_FILES.has(entryName)) return true;
  if (entryName.startsWith('.')) return true;
  const ext = path.extname(entryName).toLowerCase();
  if (EXCLUDED_EXTS.has(ext)) return true;
  if (relPath.includes('__pycache__')) return true;
  return false;
}

function copyDirRecursive(src, dest, relBase) {
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = relBase ? path.join(relBase, entry.name) : entry.name;
    if (shouldExclude(rel, entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      count += copyDirRecursive(srcPath, destPath, rel);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      count += 1;
    }
  }
  return count;
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error('Source frontend directory missing:', SRC_DIR);
    process.exit(1);
  }
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  const total = copyDirRecursive(SRC_DIR, OUT_DIR, '');

  // Capacitor WebView loads / -> index.html by default. Point Capacitor's root index.html to Guard Portal
  // while leaving application/frontend/index.html untouched for web Admin ERP deployment.
  const portalSrc = path.join(OUT_DIR, 'portal.html');
  const capIndexDest = path.join(OUT_DIR, 'index.html');
  if (!fs.existsSync(portalSrc)) {
    console.error('Expected portal.html in staged output:', portalSrc);
    process.exit(1);
  }
  fs.copyFileSync(portalSrc, capIndexDest);

  console.log(`[stage-capacitor-web] Staged ${total} files into capacitor-web/ (root index.html -> portal.html).`);
}

main();
