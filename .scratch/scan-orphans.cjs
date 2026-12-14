// Throwaway round-3 architecture scan: import-graph orphan detection.
const fs = require('fs'), path = require('path');
const roots = ['server/src', 'client/src', 'shared', 'training/src', 'training/eval'];
const exts = ['.ts', '.js', '.vue', '.mjs'];
function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) {
      if (['node_modules', 'dist', '__pycache__'].includes(e.name) || e.name === '__tests__') continue;
      walk(p, out);
    } else if (exts.includes(path.extname(e.name)) && !/\.(spec|test)\.(ts|js)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}
const files = [];
for (const r of roots) if (fs.existsSync(r)) walk(r, files);
const imported = new Set();
const importRe = /(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  let m; importRe.lastIndex = 0;
  while ((m = importRe.exec(src))) {
    const spec = m[1] || m[2] || m[3];
    if (!spec) continue;
    const base = spec.split('/').pop().replace(/\.(ts|js|mjs|vue)$/, '');
    if (base) imported.add(base);
  }
}
const entry = new Set(['app', 'main', 'index', 'env', 'shime-uni', 'vitest.config', 'testFixtures']);
for (const f of files) {
  const nf = f.replace(/\\/g, '/');
  const base = path.basename(f).replace(/\.(ts|js|vue)$/, '').replace(/\.d$/, '');
  if (imported.has(base)) continue;
  if (entry.has(base)) continue;
  if (nf.includes('/pages/')) continue;
  if (/\.config\./.test(nf)) continue;
  console.log('NO-IMPORT', nf);
}
