#!/usr/bin/env node
// What a user imports or runs must be in the tarball. For every publishable package (after the build): each entry declared in "files"
// packs something, and main, types, typings, bin and every target of exports are files the tarball has. agent-core 0.57.0 went out
// exporting ./workflow, ./discovery, ./reflection and ./context, modules removed long ago: importing them failed with ERR_MODULE_NOT_FOUND.
//
// usage: node scripts/check-package-entries.mjs [packages/core ...]     (no argument: every package that is not private)
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** [label, path] for main, types, typings, bin and every string target under exports (conditions included). */
export function entryPoints(pj) {
    const out = [];
    for (const k of ['main', 'types', 'typings']) if (typeof pj[k] === 'string') out.push([k, pj[k]]);
    if (typeof pj.bin === 'string') out.push(['bin', pj.bin]);
    else for (const [name, p] of Object.entries(pj.bin ?? {})) out.push([`bin ${name}`, p]);
    const walk = (node, label) => {
        if (typeof node === 'string') out.push([label, node]);
        else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, k.startsWith('.') ? `exports ${k}` : `${label} (${k})`.replace(') (', ', '));
    };
    if (typeof pj.exports === 'string' || Array.isArray(pj.exports)) walk(pj.exports, 'exports .');
    else walk(pj.exports, 'exports');
    return out;
}

/** What is wrong with a package, given the paths its tarball has. */
export function problemsOf(pj, packedPaths) {
    const packed = packedPaths.map(p => p.replace(/\\/g, '/'));
    const problems = [];
    for (const entry of pj.files ?? []) {
        const e = entry.replace(/^\.\//, '').replace(/\/$/, '');
        if (!e.includes('*') && !packed.some(p => p === e || p.startsWith(e + '/'))) problems.push(`the tarball has nothing of "${entry}" (declared in "files")`);
    }
    for (const [label, target] of entryPoints(pj)) {
        const t = target.replace(/^\.\//, '');
        if (!t.includes('*') && !packed.includes(t)) problems.push(`${label} points to ${t}, which the tarball does not have`);
    }
    return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const args = process.argv.slice(2);
    const dirs = args.length ? args : readdirSync('packages').map(d => join('packages', d)).filter(d => existsSync(join(d, 'package.json')));
    let failed = 0;
    for (const dir of dirs) {
        const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pj.private) continue;
        const json = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
            cwd: dir, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'],
        });
        const problems = problemsOf(pj, JSON.parse(json)[0].files.map(f => f.path));
        for (const p of problems) console.error(`package entries: ${pj.name}: ${p}`);
        if (problems.length) failed++;
        else console.log(`package entries: ${pj.name}@${pj.version} ok`);
    }
    if (failed) { console.error(`package entries: ${failed} package(s) would publish an entry point that is not there`); process.exit(1); }
}
