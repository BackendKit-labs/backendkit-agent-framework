// node --test scripts/check-package-entries.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problemsOf } from './check-package-entries.mjs';

const packed = ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/mcp/index.js', 'dist/mcp/index.d.ts', 'bin/cli.js', 'templates/base/a.txt'];

test('a package whose main, types, bin, exports and files are all in the tarball has no problem', () => {
    const pj = { main: 'dist/index.js', types: 'dist/index.d.ts', bin: { cli: './bin/cli.js' }, files: ['dist', 'templates/'],
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' }, './mcp': { types: './dist/mcp/index.d.ts', default: './dist/mcp/index.js' } } };
    assert.deepEqual(problemsOf(pj, packed), []);
});

test('an export to a module that is not in the tarball is a problem (agent-core 0.57.0: ./workflow and three more)', () => {
    const pj = { exports: { '.': { default: './dist/index.js' }, './workflow': { types: './dist/workflow/index.d.ts', default: './dist/workflow/index.js' } } };
    assert.deepEqual(problemsOf(pj, packed), [
        'exports ./workflow (types) points to dist/workflow/index.d.ts, which the tarball does not have',
        'exports ./workflow (default) points to dist/workflow/index.js, which the tarball does not have',
    ]);
});

test('a main, a bin or a string export that is not there is a problem', () => {
    assert.match(problemsOf({ main: './missing.js' }, packed)[0], /^main points to missing\.js/);
    assert.match(problemsOf({ bin: 'bin/gone.js' }, packed)[0], /^bin points to bin\/gone\.js/);
    assert.match(problemsOf({ exports: './dist/gone.js' }, packed)[0], /^exports \. points to dist\/gone\.js/);
});

test('an entry of "files" that packs nothing is a problem', () => {
    assert.deepEqual(problemsOf({ files: ['dist', 'schemas/'] }, packed), ['the tarball has nothing of "schemas/" (declared in "files")']);
});

test('Windows separators in the packed paths are read as /', () => {
    assert.deepEqual(problemsOf({ main: 'dist/index.js' }, ['dist\\index.js']), []);
});
