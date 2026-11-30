#!/usr/bin/env node
// A build must leave in dist/ only what src/ produces today: a file left from an older build would be published.
// For each package given (or every package with a build script): a stale file in dist/ is gone after the build, and a dist/
// deleted while tsconfig.tsbuildinfo is still there is emitted again. Usage: node scripts/check-clean-build.mjs [packages/core ...]
// With --static it only checks that every package built with tsc runs clean-dist.mjs first (its prebuild): cheap, for the CI.
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const packageDirs = () => readdirSync('packages').map(d => join('packages', d)).filter(d => existsSync(join(d, 'package.json')));
const scriptsOf = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts ?? {};

if (process.argv.includes('--static')) {
    const missing = packageDirs()
        .filter(d => /^tsc\b/.test(scriptsOf(d).build ?? '') && !/clean-dist\.mjs/.test(scriptsOf(d).prebuild ?? ''));
    if (missing.length) {
        console.error('clean build: no prebuild that cleans dist/ in\n- ' + missing.join('\n- '));
        process.exit(1);
    }
    console.log('clean build: every tsc package cleans before it builds');
    process.exit(0);
}

const dirs = process.argv.slice(2).length ? process.argv.slice(2) : packageDirs().filter(d => scriptsOf(d).build);

const problems = [];
for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const main = pkg.main ?? 'dist/index.js';
    // What is published: web-ui builds its library with build:lib (its prepublishOnly); build is its demo app.
    const script = pkg.scripts?.['build:lib'] ? 'build:lib' : 'build';
    const build = () => execSync(`npm run ${script}`, { cwd: dir, stdio: 'pipe' });

    // 1. A file an older build left behind.
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'STALE.js'), 'module.exports = "from an older build";\n');
    try { build(); } catch (e) { problems.push(`${dir}: build failed: ${String(e.stderr ?? e).slice(0, 300)}`); continue; }
    if (existsSync(join(dir, 'dist', 'STALE.js'))) problems.push(`${dir}: dist/STALE.js survives the build`);

    // 2. dist deleted while the incremental state says everything is up to date.
    rmSync(join(dir, 'dist'), { recursive: true, force: true });
    try { build(); } catch (e) { problems.push(`${dir}: build failed: ${String(e.stderr ?? e).slice(0, 300)}`); continue; }
    if (!existsSync(join(dir, main))) problems.push(`${dir}: ${main} is not emitted after dist/ is deleted`);
    console.log(`clean build: ${dir} ${problems.some(p => p.startsWith(dir + ':')) ? 'FAILS' : 'ok'}`);
}
if (problems.length) {
    console.error(`clean build: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
    process.exit(1);
}
console.log('clean build: ok');
