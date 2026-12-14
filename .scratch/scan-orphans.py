import os, re, collections

roots = ['server/src','client/src','shared','training/src','training/eval','e2e','scripts','tools','test-agent']
exts = ('.ts','.vue','.mts','.mjs','.js')
files = []
for r in roots:
    for dp, dn, fn in os.walk(r):
        dn[:] = [d for d in dn if d not in ('node_modules','dist','__pycache__','.git','reports','original')]
        for f in fn:
            if f.endswith(exts) and not f.endswith('.d.ts'):
                files.append(os.path.join(dp,f).replace(os.sep,'/'))

content = {}
for f in files:
    try:
        content[f] = open(f, encoding='utf-8').read()
    except Exception:
        content[f] = ''

export_re = re.compile(r'^export\s+(?:default\s+)?(?:async\s+)?(?:type|interface|const|let|function|class)\s+(\w+)', re.M)
export_type_re = re.compile(r'^export\s+type\s*\{([^}]+)\}', re.M)
export_brace_re = re.compile(r'^export\s*\{([^}]+)\}', re.M)
sym_defs = collections.defaultdict(set)
reexports = collections.defaultdict(set)
for f, c in content.items():
    for m in export_re.finditer(c):
        sym_defs[f].add(m.group(1))
    for m in export_type_re.finditer(c):
        for part in m.group(1).split(','):
            p = part.strip().split(' as ')[-1].strip()
            if p: sym_defs[f].add(p)
    for m in export_brace_re.finditer(c):
        # re-export or export of imported symbol: record separately (skip for orphan check)
        pass

orphans = []
for f, syms in sorted(sym_defs.items()):
    for s in syms:
        n = 0
        for g, c in content.items():
            if g == f:
                continue
            if re.search(r'\b'+re.escape(s)+r'\b', c):
                n += 1
                break
        if n == 0:
            orphans.append((f, s))

print('== orphan exports (zero refs in any other scanned file, incl. tests) ==')
for f, s in orphans:
    print(f'  {f} :: {s}')

# modules never imported anywhere (entry points excluded heuristically)
print()
print('== files never referenced by import specifiers (candidate orphan modules) ==')
name_to_file = {}
for f in files:
    name_to_file[os.path.splitext(os.path.basename(f))[0]] = f
imported = set()
for f, c in content.items():
    for m in re.finditer(r'''(?:from|import|require\()\s*['"]([^'"]+)['"]''', c):
        spec = m.group(1)
        base = os.path.basename(spec).split('?')[0]
        stem = os.path.splitext(base)[0]
        if stem and stem != 'index':
            imported.add(stem)
        # resolve directory imports to index
        if spec.startswith('.'):
            d = os.path.normpath(os.path.join(os.path.dirname(f), spec)).replace(os.sep,'/')
            for cand in (d+'.ts', d+'.vue', d+'/index.ts', d+'.js', d+'.mts', d+'.mjs'):
                if cand in files:
                    imported.add(os.path.splitext(os.path.basename(cand))[0])
entries = ('main','index','app','shims','env','vite-env','babel','jest.config','vite.config','vitest.config')
for f in sorted(files):
    stem = os.path.splitext(os.path.basename(f))[0]
    if stem in entries or stem.endswith('.config') or stem in ('spec','test'):
        continue
    if stem.endswith('.spec') or stem.endswith('.test'):
        continue
    if stem not in imported:
        # check relative path style imports mentioning full path
        rel = f.split('/')[-1]
        if not any(rel.split('.')[0] in c for g,c in content.items() if g != f):
            print(f'  {f}')
