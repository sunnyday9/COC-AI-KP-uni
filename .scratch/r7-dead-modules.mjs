// Round-7 dead-module scanner: files never named in any import statement.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, basename, dirname } from 'node:path';

const ROOTS = ['server/src', 'shared', 'training/src', 'training/eval', 'client/src', 'e2e', 'scripts', 'tools'];
const EXTS = ['.ts', '.js', '.mjs', '.vue', '.mts'];
const SKIP = [/node_modules/, /dist\//, /\.scratch\//, /original\//, /\/out\//];

function walk(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const norm = p.split('\\').join('/');
    if (SKIP.some(r => r.test(norm))) continue;
    if (e.isDirectory()) walk(p, acc);
    else if (EXTS.some(x => e.name.endsWith(x))) acc.push(p);
  }
  return acc;
}

let files = [];
for (const r of ROOTS) { try { files.push(...walk(r)); } catch {} }
const contents = new Map();
for (const f of files) contents.set(f, readFileSync(f, 'utf8'));

// entry points that are loaded by runtime, not imports
const ENTRY = /app\.ts$|main\.js$|main\.ts$|\.vue$|\.config\.ts$|vitest\.config\.ts$|app\.test\.ts$/;

const results = [];
for (const f of files) {
  if (ENTRY.test(f.split('\\').join('/'))) continue;
  const base = basename(f).replace(/\.(ts|js|mjs|mts|vue)$/, '');
  const dir = dirname(f).split('\\').join('/');
  // relative import specifier that would resolve to this file, and bare '@pkg' forms
  let referenced = 0;
  const refWhere = [];
  for (const [g, src] of contents) {
    if (g === f) continue;
    const gnorm = g.split('\\').join('/');
    // any import/require/dynamic-import specifier ending with the base name
    const specRe = new RegExp(`['"@/\\.\\w-]*${base}(\\.js|\\.ts|\\.mjs)?['"]`);
    if (specRe.test(src)) {
      // crude but effective: does the importing path plausibly resolve here? accept if same package tree
      referenced++;
      refWhere.push(relative('.', g).split('\\').join('/'));
    }
  }
  if (referenced === 0) results.push({ file: relative('.', f).split('\\').join('/'), base, dir });
}
console.log('DEAD MODULES (no import specifier mentions the file name):');
for (const r of results) console.log(`  ${r.file}`);
console.log(`total: ${results.length}`);
