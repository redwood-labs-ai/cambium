#!/usr/bin/env node
// #287 — reject build-machine absolute path literals in test files.
//
// Three location-dependence bugs in three weeks (#282, #275/#282 fix,
// #296): a test anchors on the authoring machine's layout instead of
// its own location (`__dirname` / PKG_ROOT / os.tmpdir()) and passes
// everywhere the layout matches, failing everywhere it doesn't. The
// cheap systemic fix is a lint gate: no `/home/<user>/`, `/Users/<user>/`
// or `C:\Users\<user>` literals in test files. Legitimate uses — the
// exec-substrate security tests, where a fake home path IS the subject
// — get a directory exemption plus a line-level escape.
//
// Wired into `npm run audit:all` (CI-enforced in ci-review.yml).

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const REPO = new URL('..', import.meta.url).pathname;
const EXEMPT_DIRS = ['packages/cambium-runner/src/exec-substrate/'];
const ESCAPE = 'path-lint:ok';

// /home/<name>/, /Users/<name>/, C:\Users\<name>\ — a REAL anchor (the
// bug class), not /tmp/ fakes or /home/$USER attack strings.
const PATTERNS = [/\/home\/[a-z0-9_.-]+\//i, /\/Users\/[a-z0-9_.-]+\//i, /C:\\Users\\/i];

function* testFiles(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* testFiles(p);
    else if (e.name.endsWith('.test.ts') || e.name.endsWith('.test.js')) yield p;
  }
}

const rel = (p) => relative(REPO, p).replaceAll('\\', '/');

let failures = 0;
for (const root of ['packages', 'cli', 'scripts']) {
  let files;
  try {
    files = [...testFiles(join(REPO, root))];
  } catch {
    continue; // absent in a given checkout
  }
  for (const file of files) {
    if (EXEMPT_DIRS.some((d) => rel(file).startsWith(d))) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (line.trim().startsWith('*') || line.trim().startsWith('//')) return; // comments: prose about paths is fine
      if (line.includes(ESCAPE)) return;
      if (!PATTERNS.some((p) => p.test(line))) return;
      failures++;
      console.error(`${rel(file)}:${i + 1}: build-machine path literal in test\n  ${line.trim()}\n  escape: append '${ESCAPE}' if this line genuinely needs the absolute path`);
    });
  }
}

if (failures > 0) {
  console.error(`\n${failures} build-machine path literal(s) in tests — anchor on the test's own location instead (see #287).`);
  process.exit(1);
}
console.log('✓ no build-machine path literals in tests');
