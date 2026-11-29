/** Audit 2026-11-26, D-06: projects whose paths differ only in punctuation shared one folder of memory. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cwdToProjectKey, getFrameworkDir, legacyProjectKey, resolveProjectDir } from '../project-key';

describe('project keys do not collide (D-06)', () => {
    it.each([
        ['/work/my app', '/work/my-app'],
        ['/home/ana/a/b', '/home/ana/a-b'],
        ['/work/api.v2', '/work/api-v2'],
    ])('%s and %s shared the old key, and have different keys now', (a, b) => {
        expect(legacyProjectKey(a)).toBe(legacyProjectKey(b));
        expect(cwdToProjectKey(a)).not.toBe(cwdToProjectKey(b));
    });

    it('the same directory always gets the same key, with or without a trailing slash, and it stays readable', () => {
        expect(cwdToProjectKey('/work/api')).toBe(cwdToProjectKey('/work/api/'));
        expect(cwdToProjectKey('/work/api')).toMatch(/^-work-api-[0-9a-f]{10}$/);
    });
});

describe('resolveProjectDir moves the folder of the old key once (D-06)', () => {
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bk-pk-')); });
    afterEach(() => rmSync(root, { recursive: true, force: true }));
    const cwd = '/work/my-app';

    it('an existing project keeps its memory on upgrading: the old folder becomes the new one', () => {
        const old = join(root, legacyProjectKey(cwd));
        mkdirSync(join(old, 'memory'), { recursive: true });
        writeFileSync(join(old, 'memory', 'session.md'), 'my session');
        const dir = resolveProjectDir(root, cwd);
        expect(dir).toBe(join(root, cwdToProjectKey(cwd)));
        expect(readFileSync(join(dir, 'memory', 'session.md'), 'utf8')).toBe('my session');
        expect(existsSync(old)).toBe(false);
        expect(resolveProjectDir(root, cwd)).toBe(dir);          // idempotent
    });

    it('after the move, the other project of the old shared key starts its own folder', () => {
        mkdirSync(join(root, legacyProjectKey(cwd)), { recursive: true });
        const first = resolveProjectDir(root, '/work/my-app');
        const second = resolveProjectDir(root, '/work/my app');
        expect(first).not.toBe(second);
        expect(existsSync(first)).toBe(true);
        expect(existsSync(second)).toBe(false);                   // nothing to move for it any more: it starts empty
    });

    it('a new folder that already exists is used as is, the old one is left alone', () => {
        mkdirSync(join(root, legacyProjectKey(cwd)), { recursive: true });
        mkdirSync(join(root, cwdToProjectKey(cwd)), { recursive: true });
        expect(resolveProjectDir(root, cwd)).toBe(join(root, cwdToProjectKey(cwd)));
        expect(existsSync(join(root, legacyProjectKey(cwd)))).toBe(true);
    });

    it('no old folder: the new path, nothing created', () => {
        const dir = resolveProjectDir(root, cwd);
        expect(dir).toBe(join(root, cwdToProjectKey(cwd)));
        expect(existsSync(dir)).toBe(false);
    });
});

describe('getFrameworkDir', () => {
    it('builds the dot-directory for a valid app name', () => {
        expect(getFrameworkDir('my-app_2')).toMatch(/[\\/]\.my-app_2$/);
    });

    it.each(['../evil', 'a/b', 'a\\b', '', 'app name', '..'])('rejects %j', (name) => {
        expect(() => getFrameworkDir(name)).toThrow(/Invalid appName/);
    });
});
