#!/usr/bin/env node
// The prebuild of every package: deletes dist/ and the incremental state of tsc (tsconfig*.tsbuildinfo) in the current package,
// so a build emits everything again and leaves in dist/ only what src/ produces today. Without it a file that src/ no longer has
// stays in dist/ and is published, and a dist/ deleted by hand is not emitted again while the .tsbuildinfo says it is up to date.
import { readdirSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
for (const f of readdirSync('.')) if (/^tsconfig.*\.tsbuildinfo$/.test(f)) rmSync(f, { force: true });
