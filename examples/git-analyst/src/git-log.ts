import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ToolDefinition } from '@backendkit-labs/agent-core';

/**
 * `git_log`: the one thing the analyst runs. It replaces `run_command`, so no shell is involved and the caller
 * only picks a repository, a count and a starting ref.
 *
 * - Only repositories under the allowed roots (`GIT_ANALYST_REPOS`, separated by the system path delimiter;
 *   default: the server's directory), given by their top folder. It must hold a real `.git` folder, also under a
 *   root, with no `commondir` or `alternates` naming another repository (a `.git` file is refused too). Git is
 *   told to read that folder (`GIT_DIR`), so it never walks up to a repository around it. `GIT_NO_REPLACE_OBJECTS=1`:
 *   a replace ref cannot swap in another commit.
 * - What is in the allowed roots is trusted as content: a repository planted there can still, with links inside
 *   its `.git` folder, show the history of another repository this server can read; with its config
 *   (`include.path`), make git read a file on a network path; with `info/grafts`, reorder its own history.
 *   It cannot run anything.
 * - `--no-show-signature`: a repository's own config (`log.showSignature` + `gpg.program`) would otherwise run a
 *   program of its choosing on every signed commit.
 * - `GIT_NO_LAZY_FETCH=1`: a repository set up as a partial clone would otherwise fetch a missing commit from its
 *   remote, through a program of its choosing (`core.sshCommand`).
 * - A starting ref begins with a letter, digit or `_`: `--output=x` is refused, never read as an option.
 * - Git called directly (no shell), by the absolute path found on PATH at start-up, with the repository passed
 *   with `-C`, never as the working directory.
 */
export interface GitLogOptions {
    /** Directories whose repositories may be read. */
    roots: string[];
    /** Absolute path of the git executable. Default: found on PATH. */
    gitPath?: string;
}

const REF = /^[A-Za-z0-9_][\w./-]*$/;
const MAX_COMMITS = 500;

export function gitLogTool(opts: GitLogOptions): ToolDefinition {
    const roots = opts.roots.map(canonical);
    const git = opts.gitPath ?? findGit();
    return {
        name: 'git_log',
        description: 'List commits of a repository, one line each (short hash and subject), newest first.',
        readOnly: true,
        parameters: {
            type: 'object',
            properties: {
                cwd: { type: 'string', description: 'Repository path' },
                max_commits: { type: 'number', description: `How many commits (1-${MAX_COMMITS}, default 20)` },
                from_ref: { type: 'string', description: 'Only commits after this tag or commit (e.g. v1.0.0)' },
            },
            required: ['cwd'],
        },
        async execute(raw) {
            const args = (raw ?? {}) as { cwd?: unknown; max_commits?: unknown; from_ref?: unknown };
            const repo = canonical(String(args.cwd ?? ''));
            if (!roots.some((root) => isInside(repo, root))) {
                throw new Error(`"${args.cwd}" is not under the repositories this analyst may read`);
            }
            checkRepository(repo, roots);
            const max = args.max_commits === undefined ? 20 : args.max_commits;
            if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > MAX_COMMITS) throw new Error(`max_commits must be an integer from 1 to ${MAX_COMMITS}`);
            const range: string[] = [];
            if (args.from_ref !== undefined) {
                const ref = String(args.from_ref);
                if (!REF.test(ref)) throw new Error(`"${ref}" is not a tag or commit`);
                range.push(`${ref}..HEAD`);
            }
            const argv = ['--no-pager', '-C', repo, 'log', '--no-show-signature', '--format=%h %s', `-n${max}`, ...range];
            return run(git, argv, path.join(repo, '.git'));
        },
    };
}

/** Files in a `.git` folder that send git to read another repository's refs or objects (a network path included). */
const REDIRECTS = ['commondir', 'objects/info/alternates'];

/**
 * Checks the `.git` folder of `repo` without asking git: asking would already follow a `.git` file to wherever it
 * points (another repository, a network path). It must be a real folder inside the allowed roots, and it must not
 * name another repository to read from.
 */
function checkRepository(repo: string, roots: string[]): void {
    const dir = path.join(repo, '.git');
    let isDir = false;
    try { isDir = statSync(dir).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new Error(`"${repo}" is not a git repository (it has no .git folder)`);
    if (!roots.some((root) => isInside(canonical(dir), root))) throw new Error(`"${repo}/.git" is not under the repositories this analyst may read`);
    for (const file of REDIRECTS) {
        if (existsSync(path.join(dir, file))) throw new Error(`"${repo}" reads from another repository (.git/${file})`);
    }
}

/** The allowed roots from the environment: `GIT_ANALYST_REPOS`, else `fallback`. */
export function rootsFromEnv(fallback: string): string[] {
    const list = (process.env.GIT_ANALYST_REPOS ?? '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
    return list.length ? list : [fallback];
}

/** First git executable on PATH, by absolute path. Relative PATH entries (like `.`) are skipped. */
export function findGit(): string {
    const names = process.platform === 'win32' ? ['git.exe'] : ['git'];
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
        if (!dir || !path.isAbsolute(dir)) continue;
        for (const name of names) {
            const candidate = path.join(dir, name);
            if (existsSync(candidate)) return candidate;
        }
    }
    throw new Error('git was not found on PATH');
}

function run(git: string, argv: string[], gitDir: string): Promise<string> {
    // GIT_DIR: git reads that folder and never looks for another one (an empty or broken .git would make it walk up).
    // GIT_NO_REPLACE_OBJECTS: a replace ref cannot swap a commit for another one.
    const env = { ...process.env, GIT_DIR: gitDir, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
    return new Promise((resolve, reject) => {
        execFile(git, argv, { env, windowsHide: true, maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }, (err, stdout, stderr) => {
            if (err) reject(new Error(`git log failed: ${(stderr || err.message).trim()}`));
            else resolve(stdout.trim() || '(no commits)');
        });
    });
}

/** Real path (symlinks and Windows short names resolved), lower-cased on Windows. */
function canonical(p: string): string {
    let real: string;
    try { real = realpathSync.native(path.resolve(p)); } catch { real = path.resolve(p); }
    return process.platform === 'win32' ? real.toLowerCase() : real;
}

function isInside(child: string, root: string): boolean {
    const rel = path.relative(root, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
