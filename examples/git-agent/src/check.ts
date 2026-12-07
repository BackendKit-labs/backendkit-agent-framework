/**
 * Offline checks of the git tools (no LLM, no network). Everything runs inside a throwaway repository.
 *
 *   npm run check
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CallbackTransport, type Approver, type ApprovalRequest, type ToolDefinition } from '@backendkit-labs/agent-core';
import { scriptedProvider } from '@backendkit-labs/agent-testkit';
import {
    gitStatus, gitLog, gitShow, gitCheckout, gitCommit, gitRebase, gitBranch, gitAdd, READ_ONLY_GIT_TOOLS, ALL_GIT_TOOLS,
} from './tools/git-tools';
import { createGitEngine } from './engine';
import type { Config } from './config';

const offlineConfig: Config = { llmApiKey: 'offline', llmBaseUrl: 'http://127.0.0.1:9', llmModel: 'scripted', structuredOutput: 'none', readOnly: false };

/** The orchestrator hands a commit to the committer, which checks the status, stages and commits. */
async function commitThroughTheAgent(repo: string, approver?: Approver) {
    const file = `f-${Date.now()}.txt`;
    writeFileSync(join(repo, file), 'x\n');
    const provider = scriptedProvider([
        { tool_calls: [{ id: 'o1', name: 'ask_agent', args: { agent_id: 'committer', question: `commit ${file}` } }] },
        { tool_calls: [{ id: 'c1', name: 'git_status', args: { cwd: repo } }] },
        { tool_calls: [{ id: 'c2', name: 'git_add', args: { cwd: repo, files: [file] } }] },
        { tool_calls: [{ id: 'c3', name: 'git_commit', args: { cwd: repo, message: `chore: add ${file}` } }] },
        { content: 'done' },
        { content: 'done' },
    ]);
    const engine = createGitEngine(new CallbackTransport(() => {}), { config: offlineConfig, provider, userId: 'check', ...(approver ? { approver } : {}) });
    const result = await engine.run(`commit ${file}`);
    return { calls: result.toolCalls.map((c) => `${c.name}:${c.success}`), file };
}

/** An approver that answers `decision` and records which tools it was asked about. */
function answering(decision: 'approve' | 'reject') {
    const asked: string[] = [];
    const approver: Approver = {
        ref: { kind: 'human', id: 'check' },
        request: async (req: ApprovalRequest) => {
            if (req.subject.kind === 'tool_call' && 'call' in req.subject) asked.push(req.subject.call.tool.name);
            return { decision, by: { kind: 'human', id: 'check' }, at: new Date().toISOString() };
        },
    };
    return { approver, asked };
}

const run = (tool: ToolDefinition, args: Record<string, unknown>) => tool.execute(args, {} as never);
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();

const dir = mkdtempSync(join(tmpdir(), 'git-agent-check-'));
const canary = join(dir, 'PWNED');

const checks: Array<[string, () => Promise<void>]> = [
    ['values are never interpreted by a shell (author / grep / path)', async () => {
        for (const evil of [`x"; touch "${canary}"; echo "`, `$(touch ${canary})`, `\`touch ${canary}\``, `x & echo > ${canary}`]) {
            await run(gitLog, { cwd: dir, author: evil, grep: evil, path: evil, count: 5 });
            assert.equal(existsSync(canary), false, `shell ran for: ${evil}`);
        }
    }],
    ['refs that look like options are rejected, not passed to git', async () => {
        await assert.rejects(run(gitShow, { cwd: dir, ref: `--output=${canary}` }), /must not start with "-"/);
        await assert.rejects(run(gitCheckout, { cwd: dir, target: '--orphan=x' }), /must not start with "-"/);
        assert.equal(existsSync(canary), false);
    }],
    ['a required value that is missing fails clearly instead of running git with "undefined"', async () => {
        await assert.rejects(run(gitRebase, { cwd: dir }), /onto is required/);
        await assert.rejects(run(gitBranch, { cwd: dir, action: 'create' }), /name is required/);
    }],
    ['commit messages with quotes and shell characters are stored verbatim', async () => {
        const message = `fix: handle "quoted" $HOME and \`ticks\` & more`;
        writeFileSync(join(dir, 'f.txt'), 'x\n');
        await run(gitAdd, { cwd: dir, files: ['f.txt'] });
        await run(gitCommit, { cwd: dir, message });
        assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), message);
    }],
    ['results reported on stderr (checkout) are no longer lost', async () => {
        const out = await run(gitCheckout, { cwd: dir, target: 'feat/x', create: true });
        assert.match(out, /Switched to a new branch/);
    }],
    ['concurrent read-only calls do not collide on the index lock', async () => {
        const results = await Promise.all(Array.from({ length: 6 }, () => run(gitStatus, { cwd: dir })));
        for (const r of results) assert.doesNotMatch(r, /index\.lock|Error:/);
    }],
    ['reading the status does not start the repository\'s fsmonitor program', async () => {
        const repo = mkdtempSync(join(tmpdir(), 'git-agent-fsmonitor-'));
        try {
            sh(repo, 'init', '-q');
            const marker = join(repo, 'FSMONITOR-RAN');
            const program = join(repo, 'fsmonitor.sh');
            writeFileSync(program, `#!/bin/sh\ntouch "${marker.replace(/\\/g, '/')}"\n`);
            chmodSync(program, 0o755);
            sh(repo, 'config', 'core.fsmonitor', program.replace(/\\/g, '/'));
            writeFileSync(join(repo, 'dirty.txt'), 'x\n');
            await run(gitStatus, { cwd: repo });
            assert.equal(existsSync(marker), false, 'core.fsmonitor ran');
        } finally { rmSync(repo, { recursive: true, force: true }); }
    }],
    ['outside a repository the tool returns the git error as text', async () => {
        const outside = mkdtempSync(join(tmpdir(), 'not-a-repo-'));
        try { assert.match(await run(gitStatus, { cwd: outside }), /^Error: .*not a git repository/i); }
        finally { rmSync(outside, { recursive: true, force: true }); }
    }],
    ['the read-only set contains only read tools', async () => {
        const names = READ_ONLY_GIT_TOOLS.map((t) => t.name).sort();
        assert.deepEqual(names, ['git_blame', 'git_diff', 'git_log', 'git_reflog', 'git_show', 'git_status']);
        assert.ok(ALL_GIT_TOOLS.length > READ_ONLY_GIT_TOOLS.length);
        // The engine runs a tool unasked only when it says so: exactly these declare it.
        assert.deepEqual(ALL_GIT_TOOLS.filter((t) => t.readOnly).map((t) => t.name).sort(), names);
    }],
    ['with nobody to ask, the agent reads the repository but does not change it', async () => {
        const before = sh(dir, 'rev-list', '--count', 'HEAD');
        const { calls } = await commitThroughTheAgent(dir);
        assert.deepEqual(calls, ['git_status:true', 'git_add:false', 'git_commit:false', 'ask_agent:true']);
        assert.equal(sh(dir, 'rev-list', '--count', 'HEAD'), before);
    }],
    ['with an approver, it asks before each change, never before a read, and the commit lands', async () => {
        const { approver, asked } = answering('approve');
        const { calls, file } = await commitThroughTheAgent(dir, approver);
        assert.deepEqual(calls, ['git_status:true', 'git_add:true', 'git_commit:true', 'ask_agent:true']);
        assert.deepEqual(asked, ['git_add', 'git_commit']);
        assert.match(sh(dir, 'log', '-1', '--format=%s'), new RegExp(file.replace('.', '\\.')));
    }],
    ['a rejected change does not run', async () => {
        const before = sh(dir, 'rev-list', '--count', 'HEAD');
        const { approver } = answering('reject');
        const { calls } = await commitThroughTheAgent(dir, approver);
        assert.deepEqual(calls, ['git_status:true', 'git_add:false', 'git_commit:false', 'ask_agent:true']);
        assert.equal(sh(dir, 'rev-list', '--count', 'HEAD'), before);
    }],
];

async function main() {
    sh(dir, 'init', '-q', '-b', 'main');
    sh(dir, 'config', 'user.email', 'check@example.com');
    sh(dir, 'config', 'user.name', 'Check');
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    sh(dir, 'add', 'seed.txt');
    sh(dir, 'commit', '-q', '-m', 'chore: seed');

    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log(`OK   ${name}`); }
        catch (err) { failed++; console.log(`FAIL ${name}\n     ${(err as Error).message.split('\n')[0]}`); }
    }
    rmSync(dir, { recursive: true, force: true });
    console.log(`\n${checks.length - failed}/${checks.length} OK`);
    process.exit(failed ? 1 : 0);
}

main();
