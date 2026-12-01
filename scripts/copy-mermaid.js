'use strict';
// Copy the self-contained browser build into the renderer. The preview loads
// it with a plain script tag (CSP script-src 'self', no bundler).
const fs = require('node:fs');
const path = require('node:path');

const src = path.join(__dirname, '..', 'node_modules', 'mermaid', 'dist', 'mermaid.min.js');
const destDir = path.join(__dirname, '..', 'src', 'renderer', 'vendor');
const dest = path.join(destDir, 'mermaid.min.js');

function fail(message, error) {
  console.error(`copy-mermaid: ${message}`);
  console.error(`  source: ${src}`);
  console.error(`  target: ${dest}`);
  if (error) console.error(`  ${error.message}`);
  process.exitCode = 1;
}

if (!fs.existsSync(src)) {
  fail('mermaid.min.js source file not found');
} else {
  try {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(src, dest);
    if (fs.statSync(dest).size === 0) {
      fail('copied target file is empty');
    } else {
      console.log('copy-mermaid:', dest);
    }
  } catch (error) {
    fail('failed to copy mermaid.min.js', error);
  }
}
