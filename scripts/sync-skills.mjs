#!/usr/bin/env node
// Regenerate or verify all SKILL.md files from src/skills-source.mjs.
// Usage:
//   node scripts/sync-skills.mjs         # write all SKILL.md files
//   node scripts/sync-skills.mjs --check # exit 1 if any SKILL.md drifted
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillContent, SKILL_TARGETS } from '../src/skills-source.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_PATHS = {
  default: resolve(ROOT, 'SKILL.md'),
  commandcode: resolve(ROOT, 'skills/commandcode/SKILL.md'),
  antigravity: resolve(ROOT, 'skills/antigravity/SKILL.md'),
  pig: resolve(ROOT, 'skills/pig/SKILL.md'),
};

const checkOnly = process.argv.includes('--check');
const drifted = [];

for (const target of SKILL_TARGETS) {
  const filePath = TARGET_PATHS[target];
  const expected = buildSkillContent(target).replace(/\r\n/g, '\n');
  if (checkOnly) {
    let actual = '';
    try {
      actual = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      drifted.push(`${target} (${filePath}: missing)`);
      continue;
    }
    if (actual !== expected) {
      drifted.push(`${target} (${filePath})`);
    }
  } else {
    writeFileSync(filePath, expected, 'utf8');
  }
}

if (checkOnly) {
  if (drifted.length > 0) {
    console.error(`Skill drift detected in:\n  - ${drifted.join('\n  - ')}\nRun: node scripts/sync-skills.mjs`);
    process.exit(1);
  }
  console.log(`All ${SKILL_TARGETS.length} SKILL.md files match src/skills-source.mjs.`);
} else {
  console.log(`Synced ${SKILL_TARGETS.length} SKILL.md files from src/skills-source.mjs.`);
}
