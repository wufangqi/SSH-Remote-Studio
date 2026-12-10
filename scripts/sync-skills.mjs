#!/usr/bin/env node
// Copy the canonical skills in skills/<name>/SKILL.md to a local agent skill
// directory, or verify that the installed copies still match the repository.
//
// The repository copy is the source of truth: local installs such as
// .qoder/skills/ are gitignored and are refreshed from here.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKILLS_ROOT = join(ROOT, 'skills');

function usage() {
  console.log(`Usage: node scripts/sync-skills.mjs [--check] [--target <dir>]

  --check          Report drift instead of writing; exit 1 if any copy differs.
  --target <dir>   Install root (default: .qoder/skills, relative to the repo).`);
}

function parseArgs(argv) {
  let check = false;
  let target = '.qoder/skills';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--target') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--target needs a directory');
      target = value;
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { check, target: resolve(ROOT, target) };
}

function listSkills() {
  if (!existsSync(SKILLS_ROOT)) return [];
  return readdirSync(SKILLS_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(SKILLS_ROOT, name, 'SKILL.md')))
    .sort();
}

function readSkill(name) {
  return readFileSync(join(SKILLS_ROOT, name, 'SKILL.md'));
}

function main() {
  const { check, target } = parseArgs(process.argv.slice(2));
  const names = listSkills();
  if (names.length === 0) {
    console.error(`No skills found under ${SKILLS_ROOT}`);
    process.exit(1);
  }

  let drift = 0;
  let written = 0;
  for (const name of names) {
    const source = readSkill(name);
    const destination = join(target, name, 'SKILL.md');
    const installed = existsSync(destination) ? readFileSync(destination) : null;

    if (installed && installed.equals(source)) {
      if (check) console.log(`ok      ${name}`);
      continue;
    }

    if (check) {
      drift += 1;
      console.log(`${installed ? 'drift  ' : 'missing'} ${name} -> ${destination}`);
      continue;
    }

    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, source);
    written += 1;
    console.log(`synced  ${name} -> ${destination}`);
  }

  if (check) {
    if (drift > 0) {
      console.error(`${drift} skill cop${drift === 1 ? 'y' : 'ies'} differ from the repository.`);
      process.exit(1);
    }
    console.log(`All ${names.length} skill cop${names.length === 1 ? 'y' : 'ies'} match.`);
    return;
  }

  console.log(written === 0
    ? `All ${names.length} skill cop${names.length === 1 ? 'y' : 'ies'} already up to date.`
    : `Synced ${written} skill cop${written === 1 ? 'y' : 'ies'} to ${target}.`);
}

try {
  main();
} catch (error) {
  console.error(`sync-skills: ${error.message}`);
  process.exit(1);
}