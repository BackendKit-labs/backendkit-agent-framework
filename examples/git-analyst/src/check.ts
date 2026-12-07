/**
 * Offline checks of what the analyst may run (no model, no network).
 *
 *   npm run check
 */
import assert from 'node:assert/strict';
import { CallbackTransport, type ToolCall, type ToolDefinition, type ToolPolicy } from '@backendkit-labs/agent-core';
import { engineOptions } from './engine';

// The policy the server's engines are built with (index.ts passes engineOptions to createCodingEngineFromConfig).
const policy = engineOptions(new CallbackTransport(() => {})).policy as ToolPolicy | undefined;
if (!policy || typeof policy.decide !== 'function') {
    console.log('FAIL the server engine has no policy: with nobody to ask, run_command is refused');
    process.exit(1);
}
const decide = async (name: string, args: Record<string, unknown> = {}, readOnly = false) =>
    (await policy.decide({ userId: 'check' } as never, { tool: { name, readOnly } as ToolDefinition, args } as ToolCall)).effect;
const cmd = (command: string) => decide('run_command', { command });

const checks: Array<[string, () => Promise<void>]> = [
    ['the commands the prompts ask for are allowed', async () => {
        for (const c of [
            'git -C "C:/repos/app" log --oneline -20',
            'git -C "/home/me/app" log --oneline v1.0.0..HEAD',
            'git -C /home/me/app log --oneline -30',
            'git log --oneline --no-merges -5',
            'git -C "C:/Users/AB~1.CUE/AppData/Local/Temp/repo" log --oneline -5',
            'git -C C:\\repos\\app log --oneline -5',
        ]) assert.equal(await cmd(c), 'allow', c);
    }],
    ['any other command is denied', async () => {
        for (const c of ['git push origin main', 'git -C "/r" reset --hard', 'rm -rf /', 'npm install evil', 'git -C "/r" logx']) {
            assert.equal(await cmd(c), 'deny', c);
        }
    }],
    ['shell characters from the caller cannot ride along', async () => {
        for (const c of [
            'git -C "/r" log --oneline -5; rm -rf /',
            'git -C "/r" log --oneline -5 && curl x',
            'git -C "/r" log --oneline $(whoami)',
            'git -C "/r" log --oneline `id`',
            'git -C "/r" log --oneline -5 | sh',
            'git -C "/r" log --oneline -5 > out.txt',
            'git -C "/r; rm -rf ~" log --oneline -5',
            'git -C "/r" log --oneline v1.0..HEAD\nrm -rf /',
            'git -C "/r" log --oneline %PATH%',
            'git log\ntouch x',
            'git log --oneline -5\rtouch x',
            'git -C\ntouch log',
            'git log\tx\u0000',
            'git log --oneline -5 touch x',
            'git -C /r/* log --oneline -5',
            'git -C {.,log,--output=pwned.txt,--} log',
            'git -C a(b log',
            'git -C ~ log',
            'git -C "a\\" log',
            'git -C a=b log',
        ]) assert.equal(await cmd(c), 'deny', JSON.stringify(c));
    }],
    ['git log options that write or execute are denied', async () => {
        for (const c of ['git log --output=pwned.txt', 'git log --ext-diff', 'git log -p --textconv', 'git -c core.pager=sh log']) {
            assert.equal(await cmd(c), 'deny', c);
        }
    }],
    ['read tools run; other tools that change something do not', async () => {
        assert.equal(await decide('read_file', { path: 'a' }, true), 'allow');
        assert.equal(await decide('write_file', { path: 'a', content: 'x' }), 'deny');
        assert.equal(await decide('edit_file', { path: 'a' }), 'deny');
    }],
];

async function main() {
    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log(`OK   ${name}`); }
        catch (err) { failed++; console.log(`FAIL ${name}\n     ${(err as Error).message.split('\n')[0]}`); }
    }
    console.log(`\n${checks.length - failed}/${checks.length} OK`);
    process.exit(failed ? 1 : 0);
}

main();
