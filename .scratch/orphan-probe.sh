#!/bin/bash
# orphan export probe: for each exported symbol in a dir, count references outside its own file
DIR=$1
for f in $(find $DIR -name "*.ts" | grep -v ".spec.ts" | grep -v ".test.ts"); do
  # extract exported symbol names
  syms=$(grep -oP "export (async )?(function|const|class|type|interface|enum) \K\w+" "$f" | sort -u)
  for s in $syms; do
    base=$(basename "$f" .ts)
    # count references in server+client+training+shared+e2e+scripts excluding the defining file
    n=$(grep -rl "\b$s\b" --include="*.ts" --include="*.vue" --include="*.mjs" --include="*.mts" server/src client/src training/src training/eval shared e2e scripts 2>/dev/null | grep -v node_modules | grep -v "$f$" | wc -l)
    if [ "$n" -eq 0 ]; then
      echo "ORPHAN: $f :: $s"
    fi
  done
done
