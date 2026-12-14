// Round-7 orphan export scanner: for each exported symbol, count references outside its own file.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOTS = ['server/src', 'server/test', 'shared', 'training/src', 'training/test', 'training/eval', 'client/src', 'e2e', 'scripts', 'tools'];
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

const exportsOf = new Map();
const exportRe = /export\s+(?:async\s+)?(?:function|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/g;
const exportListRe = /export\s*(?:type)?\s*\{([^}]+)\}/g;

for (const [f, src] of contents) {
  const names = new Set();
  let m;
  const re = new RegExp(exportRe.source, 'g');
  while ((m = re.exec(src))) names.add(m[1]);
  const re2 = new RegExp(exportListRe.source, 'g');
  while ((m = re2.exec(src))) {
    for (const part of m[1].split(',')) {
      const nm = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (nm && /^[A-Za-z_$][\w$]*$/.test(nm)) names.add(nm);
    }
  }
  if (/export\s*\*\s*from/.test(src)) names.add('*');
  exportsOf.set(f, names);
}

const findings = [];
for (const [f, names] of exportsOf) {
  if (names.has('*')) continue;
  const self = contents.get(f);
  for (const name of names) {
    let count = 0;
    const where = [];
    const wordRe = new RegExp(`\\b${name}\\b`);
    for (const [g, src] of contents) {
      if (g === f) continue;
      if (wordRe.test(src)) { count++; where.push(relative('.', g)); }
    }
    if (count === 0) {
      const selfUses = (self.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length;
      findings.push({ file: relative('.', f).split('\\').join('/'), name, selfUses });
    }
  }
}
console.log('ORPHAN EXPORTS (zero references anywhere incl. tests):');
for (const x of findings.sort((a, b) => a.file.localeCompare(b.file))) {
  console.log(`  ${x.file}  ::  ${x.name}  (self refs incl. export: ${x.selfUses})`);
}
console.log(`total files scanned: ${files.length}`);
