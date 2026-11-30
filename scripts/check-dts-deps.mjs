#!/usr/bin/env node
// The types a package publishes must resolve for whoever installs it and type-checks the libraries (no skipLibCheck). So a module
// its .d.ts files import must be:
//   - declared: a dependency or a peer of the package (or Node's own, or itself), and
//   - typed, when it is a dependency (our install brings it): it ships its types, or its @types/ package is declared too. A peer is
//     installed by the user, with its types (react and @types/react), so only its being declared is checked.
// A declared @types/X alone is enough for a type-only import of X. An OPTIONAL peer is not enough: a user who does not install it
// gets the error, so a type import of it is a problem (declare the shape the package needs instead).
// Otherwise the user gets "Cannot find module" (TS2307) or "Could not find a declaration file" (TS7016) from inside our package.
// Reads the built dist/**/*.d.ts. Usage: node scripts/check-dts-deps.mjs [packages/core ...]   (build first)
import { builtinModules } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const dirs = process.argv.slice(2).length
    ? process.argv.slice(2)
    : readdirSync('packages').map(d => join('packages', d)).filter(d => existsSync(join(d, 'package.json')) && existsSync(join(d, 'dist')));

function dts(dir, out = []) {
    for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) dts(p, out);
        else if (f.endsWith('.d.ts')) out.push(p);
    }
    return out;
}
const packageOf = spec => spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
const builtins = new Set(builtinModules.flatMap(m => [m, `node:${m}`]));
const typesName = name => `@types/${name.startsWith('@') ? name.slice(1).replace('/', '__') : name}`;
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/(?!\/ <reference).*$/gm, '');

/** The package.json of `name` as installed for `from` (walking up the node_modules), or undefined. */
function installed(name, from) {
    for (let dir = resolve(from); ; dir = dirname(dir)) {
        const p = join(dir, 'node_modules', name, 'package.json');
        if (existsSync(p)) return { dir: dirname(p), pkg: JSON.parse(readFileSync(p, 'utf8')) };
        if (dirname(dir) === dir) return undefined;
    }
}
function shipsTypes(name, from) {
    const found = installed(name, from);
    if (!found) return false;
    const { dir, pkg } = found;
    if (pkg.types || pkg.typings) return true;
    if (JSON.stringify(pkg.exports ?? {}).includes('"types"')) return true;
    return existsSync(join(dir, 'index.d.ts'));
}

const problems = [];
for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (pkg.private) continue;
    const deps = new Set(Object.keys(pkg.dependencies ?? {}));
    const optional = new Set(Object.entries(pkg.peerDependenciesMeta ?? {}).filter(([, m]) => m?.optional).map(([k]) => k));
    const declared = new Set([...deps, ...Object.keys(pkg.peerDependencies ?? {}).filter(k => !optional.has(k))]);
    const found = new Map();
    for (const file of dts(join(dir, 'dist'))) {
        const text = stripComments(readFileSync(file, 'utf8'));
        for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|reference\s+types=)["']([^"'.][^"']*)["']/g)) {
            const spec = m[1];
            const name = packageOf(spec);
            if (builtins.has(spec) || builtins.has(name) || name.startsWith('node:') || name === pkg.name) continue;
            if (!found.has(name)) found.set(name, file.replace(/\\/g, '/'));
        }
    }
    for (const [name, file] of found) {
        if (optional.has(name) && !declared.has(name)) {
            problems.push(`${pkg.name}: its types import "${name}" (${file}), an optional peer a user may not have installed`);
        } else if (!declared.has(name) && !declared.has(typesName(name))) {
            problems.push(`${pkg.name}: its types import "${name}" (${file}), which is not a dependency or a peer`);
        } else if (deps.has(name) && !shipsTypes(name, dir) && !declared.has(typesName(name))) {
            problems.push(`${pkg.name}: its types import "${name}" (${file}), which ships no types, and ${typesName(name)} is not a dependency`);
        }
    }
}
if (problems.length) {
    console.error(`dts deps: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
    process.exit(1);
}
console.log(`dts deps: ok (${dirs.length} packages)`);
