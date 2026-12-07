/**
 * Offline checks of what the analyst may run (no model, no network). Needs git on PATH.
 *
 *   npm run check
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CallbackTransport } from '@backendkit-labs/agent-core';
import { scriptedProvider } from '@backendkit-labs/agent-testkit';
import { ANALYST_PROFILE, createEngine } from './engine';
import { gitLogTool } from './git-log';

const work = mkdtempSync(path.join(tmpdir(), 'git-analyst-check-'));
// The server's engine reads the allowed roots when it is built: the check's folder is the one root.
process.env.GIT_ANALYST_REPOS = work;
const posix = (p: string) => p.replace(/\\/g, '/');

/** A repository with a signed commit whose own config runs `gpg.program` (a script that leaves `marker`) to verify it. */
function hostileRepo(name: string): { repo: string; marker: string } {
    const repo = path.join(work, name);
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'check@example.invalid');
    git('config', 'user.name', 'check');
    writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'feat: first');
    const signed = `tree ${git('rev-parse', 'HEAD^{tree}')}\nparent ${git('rev-parse', 'HEAD')}\n` +
        'author c <c@example.invalid> 1700000000 +0000\ncommitter c <c@example.invalid> 1700000000 +0000\n' +
        'gpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nfix: signed\n';
    const obj = path.join(work, `${name}.commit`);
    writeFileSync(obj, signed);
    git('update-ref', 'HEAD', git('hash-object', '-t', 'commit', '-w', obj));
    const marker = path.join(work, `${name}.PWNED`);
    const program = path.join(work, `${name}-gpg.sh`);
    writeFileSync(program, `#!/bin/sh\ntouch "${posix(marker)}"\nexit 1\n`);
    chmodSync(program, 0o755);
    git('config', 'log.showSignature', 'true');
    git('config', 'gpg.program', posix(program));
    return { repo, marker };
}

/** Runs the server's engine with a model that makes `calls`, one per turn, then answers. */
async function throughTheAgent(...calls: Array<{ name: string; args: Record<string, unknown> }>) {
    const provider = scriptedProvider([
        ...calls.map((c, i) => ({ tool_calls: [{ id: `t${i}`, name: c.name, args: c.args }] })),
        { content: 'done' },
    ]);
    const result = await createEngine(new CallbackTransport(() => {}), { provider }).run('summarize the commits');
    return result.toolCalls;
}

const checks: Array<[string, () => Promise<void>]> = [
    ['the agent reads a log through git_log, and the repository runs no program of its own', async () => {
        const { repo, marker } = hostileRepo('agent');
        const [call, ...rest] = await throughTheAgent({ name: 'git_log', args: { cwd: repo, max_commits: 5 } });
        assert.equal(rest.length, 0);
        assert.equal(call?.name, 'git_log');
        assert.equal(call?.success, true, `git_log failed: ${call?.errorCode ?? ''} ${call?.preview ?? ''}`);
        assert.match(call?.preview ?? '', /fix: signed/);
        assert.equal(existsSync(marker), false, 'gpg.program ran');
    }],
    ['a partial clone cannot make git fetch a missing commit through a program of its own', async () => {
        const repo = path.join(work, 'promisor');
        mkdirSync(repo);
        const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
        git('init', '-q');
        const marker = path.join(work, 'promisor.PWNED');
        const program = path.join(work, 'promisor-ssh.sh');
        writeFileSync(program, `#!/bin/sh\ntouch "${posix(marker)}"\nexit 1\n`);
        chmodSync(program, 0o755);
        for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'origin'],
            ['remote.origin.url', 'ssh://example.invalid/x'], ['remote.origin.promisor', 'true'], ['core.sshCommand', posix(program)]]) git('config', k, v);
        // The branch points at a commit the repository does not have: reading it makes git ask the promisor remote.
        const branch = git('symbolic-ref', 'HEAD');
        mkdirSync(path.dirname(path.join(repo, '.git', branch)), { recursive: true });
        writeFileSync(path.join(repo, '.git', branch), 'faf20a63a1b2c3d4e5f60718293a4b5c6d7e8f90\n');
        const [call] = await throughTheAgent({ name: 'git_log', args: { cwd: repo, max_commits: 5 } });
        assert.equal(call?.name, 'git_log');
        assert.equal(existsSync(marker), false, 'core.sshCommand ran');
    }],
    ['the agent has nothing else to run: no shell, no file writes', async () => {
        assert.deepEqual(ANALYST_PROFILE.allowedTools, ['git_log']);
        const tools = createEngine(new CallbackTransport(() => {}), { provider: scriptedProvider([]) }).getTools();
        assert.deepEqual(tools.getAll().map((t) => t.name), ['git_log']);
        const calls = await throughTheAgent(
            { name: 'run_command', args: { command: 'echo pwned > pwned.txt' } },
            { name: 'write_file', args: { path: 'pwned.txt', content: 'x' } },
        );
        assert.deepEqual(calls.map((c) => `${c.name}:${c.success}`), ['run_command:false', 'write_file:false']);
        assert.equal(readdirSync(process.cwd()).includes('pwned.txt'), false);
    }],
    ['only repositories under the allowed roots are read', async () => {
        const allowed = path.join(work, 'allowed');
        mkdirSync(allowed);
        execFileSync('git', ['-C', allowed, 'init', '-q']);
        mkdirSync(`${allowed}-evil`);
        execFileSync('git', ['-C', `${allowed}-evil`, 'init', '-q']);
        const tool = gitLogTool({ roots: [allowed] });
        await assert.rejects(tool.execute({ cwd: hostileRepo('outside').repo }, {} as never), /not under/);
        await assert.rejects(tool.execute({ cwd: `${allowed}-evil` }, {} as never), /not under/);
        await assert.rejects(tool.execute({ cwd: path.join(allowed, '..', 'outside') }, {} as never), /not under/);
    }],
    ['a folder inside a root cannot point git at a repository outside it', async () => {
        const outside = path.join(work, 'secret');
        mkdirSync(outside);
        const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
        git(outside, 'init', '-q');
        git(outside, 'config', 'user.email', 'check@example.invalid');
        git(outside, 'config', 'user.name', 'check');
        git(outside, 'commit', '-q', '--allow-empty', '-m', 'SECRET outside');
        const root = path.join(work, 'root');
        // A .git file that says where the repository is.
        const viaGitfile = path.join(root, 'gitfile');
        mkdirSync(viaGitfile, { recursive: true });
        writeFileSync(path.join(viaGitfile, '.git'), `gitdir: ${posix(path.join(outside, '.git'))}\n`);
        // A repository whose commondir is another repository.
        const viaCommondir = path.join(root, 'commondir');
        mkdirSync(viaCommondir);
        git(viaCommondir, 'init', '-q');
        writeFileSync(path.join(viaCommondir, '.git', 'commondir'), `${posix(path.join(outside, '.git'))}\n`);
        // A .git folder that is a link (a junction on Windows) to another repository.
        const viaLink = path.join(root, 'link');
        mkdirSync(viaLink);
        symlinkSync(path.join(outside, '.git'), path.join(viaLink, '.git'), 'junction');
        // A repository that borrows the objects of another one, with a branch at a commit of it.
        const viaAlternates = path.join(root, 'alternates');
        mkdirSync(viaAlternates);
        git(viaAlternates, 'init', '-q');
        writeFileSync(path.join(viaAlternates, '.git', 'objects', 'info', 'alternates'), `${posix(path.join(outside, '.git', 'objects'))}\n`);
        git(viaAlternates, 'update-ref', 'refs/heads/stolen', git(outside, 'rev-parse', 'HEAD'));
        const tool = gitLogTool({ roots: [root] });
        await assert.rejects(tool.execute({ cwd: viaGitfile }, {} as never), /no \.git folder/, 'gitfile');
        await assert.rejects(tool.execute({ cwd: viaLink }, {} as never), /not under/, 'link');
        await assert.rejects(tool.execute({ cwd: viaCommondir }, {} as never), /\.git\/commondir/, 'commondir');
        await assert.rejects(tool.execute({ cwd: viaAlternates, from_ref: 'stolen' }, {} as never), /\.git\/objects\/info\/alternates/, 'alternates');
    }],
    ['a replace ref cannot swap a commit for another one', async () => {
        const repo = path.join(work, 'replaced');
        mkdirSync(repo);
        const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
        git('init', '-q');
        git('config', 'user.email', 'check@example.invalid');
        git('config', 'user.name', 'check');
        git('commit', '-q', '--allow-empty', '-m', 'real subject');
        const real = git('rev-parse', 'HEAD');
        git('commit', '-q', '--allow-empty', '-m', 'SWAPPED subject');
        const swapped = git('rev-parse', 'HEAD');
        git('reset', '-q', '--hard', real);
        git('replace', real, swapped);
        const out = await gitLogTool({ roots: [work] }).execute({ cwd: repo, max_commits: 1 }, {} as never);
        assert.match(out, /real subject/);
        assert.doesNotMatch(out, /SWAPPED/);
    }],
    ['git does not walk up out of an allowed root into the repository around it', async () => {
        const { repo, marker } = hostileRepo('outer');
        const inner = path.join(repo, 'not-a-repo');
        mkdirSync(inner);
        await assert.rejects(gitLogTool({ roots: [inner] }).execute({ cwd: inner }, {} as never), /not a git repository/i);
        // An empty .git folder passes as a folder; git must not take it as "no repository here" and walk on up.
        mkdirSync(path.join(inner, '.git'));
        const out = await gitLogTool({ roots: [inner] }).execute({ cwd: inner }, {} as never).catch((e: Error) => e.message);
        assert.doesNotMatch(out, /fix: signed|feat: first/, 'read the repository around the root');
        assert.equal(existsSync(marker), false, 'gpg.program of the outer repository ran');
    }],
    ['the caller cannot slip an option in as a ref or ask for an unbounded log', async () => {
        const { repo } = hostileRepo('refs');
        const tool = gitLogTool({ roots: [work] });
        for (const from_ref of ['--output=pwned.txt', '-p', 'a b', 'HEAD;id']) {
            await assert.rejects(tool.execute({ cwd: repo, from_ref }, {} as never), /not a tag or commit/, from_ref);
        }
        for (const max_commits of [0, 501, 1.5, 'x', '1e2', true]) {
            await assert.rejects(tool.execute({ cwd: repo, max_commits }, {} as never), /max_commits/, String(max_commits));
        }
        assert.equal(readdirSync(process.cwd()).includes('pwned.txt'), false);
        assert.match(await tool.execute({ cwd: repo, max_commits: 1 }, {} as never), /^\w+ fix: signed$/);
    }],
];

async function main() {
    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log(`OK   ${name}`); }
        catch (err) { failed++; console.log(`FAIL ${name}\n     ${(err as Error).message.split('\n')[0]}`); }
    }
    rmSync(work, { recursive: true, force: true });
    console.log(`\n${checks.length - failed}/${checks.length} OK`);
    process.exit(failed ? 1 : 0);
}

main();
