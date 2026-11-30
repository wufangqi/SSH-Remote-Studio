'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const contractPath = path.join(root, 'contracts', 'app-contract.json');
const generatedPath = path.join(root, 'src', 'contract.generated.js');
const write = process.argv.includes('--write');
const check = process.argv.includes('--check');
if (write === check) throw new Error('Use exactly one of --write or --check');

const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
const serialized = JSON.stringify(contract, null, 2);
const source = `'use strict';\n\nglobalThis.SRS_TAURI_CONTRACT = Object.freeze(${serialized});\n`;

if (write) {
  fs.writeFileSync(generatedPath, source);
  process.stdout.write(`Wrote ${path.relative(root, generatedPath)}\n`);
} else {
  const current = fs.existsSync(generatedPath) ? fs.readFileSync(generatedPath, 'utf8') : '';
  if (current !== source) {
    process.stderr.write('Generated contract is stale. Run npm run contract:sync.\n');
    process.exitCode = 1;
  } else {
    process.stdout.write('Contract snapshot is current.\n');
  }
}
