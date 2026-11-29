import { createHash } from 'crypto';
import { existsSync, renameSync, statSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The key before audit D-06: the path with every character that is not a letter, a digit or `-` turned into `-`.
 * Different projects could share it (`my app` and `my-app`, `a/b` and `a-b`, `api.v2` and `api-v2`), and with it their
 * memory, session, lessons and audits. Kept only to find, and move, a project's folder from before.
 */
export function legacyProjectKey(cwd: string): string {
    return cwd
        .replace(/[/\\]$/, '')
        .replace(/:[/\\]/g, '--')
        .replace(/[^a-zA-Z0-9-]/g, '-');
}

/** The path as one string per directory: absolute, `/` separators, no trailing `/`, and case-folded on Windows. */
function canonicalPath(cwd: string): string {
    const abs = path.resolve(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * The folder name of a project: the readable key, plus a hash of the exact path so that two directories never share it
 * (audit D-06). Use `resolveProjectDir` to get the folder: it also moves the folder of the old key the first time.
 */
export function cwdToProjectKey(cwd: string): string {
    const hash = createHash('sha256').update(canonicalPath(cwd)).digest('hex').slice(0, 10);
    return `${legacyProjectKey(cwd)}-${hash}`;
}

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * `<projectsRoot>/<key>` for `cwd`. The first time, when that folder does not exist yet but the one of the old key does,
 * the old one is renamed to it, so nobody loses their memory on upgrading. Folders that two projects already shared under
 * the old key go to the first of them opened: they cannot be told apart. If the rename fails (the folder is in use) the
 * old folder is used, and the move is tried again next time.
 */
export function resolveProjectDir(projectsRoot: string, cwd: string): string {
    const dir = path.join(projectsRoot, cwdToProjectKey(cwd));
    if (existsSync(dir)) return dir;
    const legacy = path.join(projectsRoot, legacyProjectKey(cwd));
    if (!isDir(legacy)) return dir;
    try {
        renameSync(legacy, dir);
        return dir;
    } catch {
        // Another process moved it meanwhile: the new one is there. Otherwise keep using the old one.
        return existsSync(dir) ? dir : legacy;
    }
}

/** The app name becomes a directory under the home dir: only [a-zA-Z0-9_-] so it cannot climb out of it. */
function assertSafeAppName(appName: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(appName)) {
        throw new Error(`Invalid appName: "${appName}" (only letters, digits, hyphen and underscore)`);
    }
    return appName;
}

export function getFrameworkDir(appName: string): string {
    const home = process.env.USERPROFILE ?? process.env.HOME ?? os.homedir();
    return path.join(home, `.${assertSafeAppName(appName)}`);
}

export function getProjectDir(appName: string, cwd: string = process.cwd()): string {
    return resolveProjectDir(path.join(getFrameworkDir(appName), 'projects'), cwd);
}
