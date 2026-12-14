// Round-9: modules whose only importers are test files or nobody (production orphans).
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, basename } from 'node:path';

const ROOTS = ['server/src', 'shared', 'training/src', 'training/eval', 'client/src'];
const EXTS = ['.ts', '.js', '.mjs', '.vue', '.mts'];
const SKIP = [/node_modules/, /dist\//, /\.scratch\//, /original\//, /\/out\//];

function walk(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const norm = p.split('\\').join('/');
    if (SKIP.some((r) => r.test(norm))) continue;
    if (e.isDirectory()) walk(p, acc);
    else if (EXTS.some((x) => e.name.endsWith(x))) acc.push(p);
  }
  return acc;
}

const files = [];
for (const r of ROOTS) {
  try {
    files.push(...walk(r));
  } catch {}
}
const contents = new Map();
for (const f of files) contents.set(f, readFileSync(f, 'utf8'));

const isTest = (f) => /(__tests__|\.spec\.|\.test\.)/.test(f.split('\\').join('/'));
const ENTRY = /(app\.ts|main\.js|env\.d\.ts|shime-uni\.d\.ts|\.config\.ts)$/;

for (const f of files) {
  const fn = f.split('\\').join('/');
  if (isTest(fn) || ENTRY.test(fn) || fn.endsWith('.vue')) continue;
  const base = basename(f).replace(/\.(ts|js|mjs|mts)$/, '');
  const importers = [];
  for (const [g, src] of contents) {
    if (g === f) continue;
    const re = new RegExp(`(from\\s*|import\\s*\\(\\s*)['"][^'"]*${base}(\\.js|\\.ts|\\.mjs)?['"]`);
    if (re.test(src)) importers.push(g);
  }
  const prodImporters = importers.filter((i) => !isTest(i));
  if (prodImporters.length === 0) {
    const where = importers.length
      ? importers.map((i) => relative('.', i).split('\\').join('/')).join(', ')
      : 'none';
    console.log(`PROD-ORPHAN ${relative('.', f).split('\\').join('/')}  (importers: ${where})`);
  }
}
