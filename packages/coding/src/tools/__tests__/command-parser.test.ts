import { extractAllBins } from '../command-parser';
import { runCommandTool } from '../run-command';

const ctx = {
    agentId: 'coder', sessionId: 'test', workingDir: process.cwd(),
    memory: { get: () => undefined, set: () => undefined, getAll: () => ({}) },
    askAgent: async () => '',
};

describe('extractAllBins — wrappers expose the wrapped binary', () => {
    it.each([
        ['env sh -c "id"',                    ['env', 'sh']],
        ['env -i FOO=1 sh -c id',             ['env', 'sh']],
        ['env -u HOME bash',                  ['env', 'bash']],
        ['env env sh',                        ['env', 'env', 'sh']],
        ['FOO=1 env sh',                      ['env', 'sh']],
        ["env 'sh' -c id",                    ['env', 'sh']],
        ['echo x | xargs sh -c "id"',         ['echo', 'xargs', 'sh']],
        ['xargs -I{} sh -c "{}"',             ['xargs', 'sh']],
        ['xargs -n 1 -P 4 sh -c id',          ['xargs', 'sh']],
        ['timeout 5 sh -c id',                ['timeout', 'sh']],
        ['timeout -s KILL 5 sh',              ['timeout', 'sh']],
        ['find . -name x -exec sh -c id \;', ['find', 'sh']],
        ['find . -execdir bash {} +',         ['find', 'bash']],
        ['find . -delete',                    ['find', 'rm']],
        ['env find . -exec env sh {} \;',    ['env', 'find', 'env', 'sh']],
        ['/usr/bin/env sh',                   ['env', 'sh']],
    ])('%s', (command, expected) => {
        expect(extractAllBins(command)).toEqual(expected);
    });

    it('does not invent wrapped bins for plain wrappers', () => {
        expect(extractAllBins('env')).toEqual(['env']);
        expect(extractAllBins('xargs')).toEqual(['xargs']);
        expect(extractAllBins('env git log -S foo')).toEqual(['env', 'git']);
        expect(extractAllBins('find . -name "*.ts"')).toEqual(['find']);
    });

    it('flags env -S (string splitting hides the command)', () => {
        expect(extractAllBins('env -S "sh -c id"')).toContain('env -S');
    });

    it('flags command substitution inside double quotes, allows it inside single quotes', () => {
        expect(extractAllBins('echo "$(id)"')).toContain('"$(…)"');
        expect(extractAllBins('echo "`id`"')).toContain('"$(…)"');
        expect(extractAllBins("echo '$(id)'")).toEqual(['echo']);
    });

    it('still validates unquoted substitution, chains and subshells', () => {
        expect(extractAllBins('echo $(sh -c id)')).toEqual(['echo', 'sh']);
        expect(extractAllBins('(sh -c id)')).toEqual(['sh']);
        expect(extractAllBins('git status && sh')).toEqual(['git', 'sh']);
        expect(extractAllBins('git status\nsh')).toEqual(['git', 'sh']);
    });

    it('does not treat redirect targets or quoted operators as commands', () => {
        expect(extractAllBins('npm test 2>&1 | tail -5')).toEqual(['npm', 'tail']);
        expect(extractAllBins('echo hi > out.txt')).toEqual(['echo']);
        expect(extractAllBins('echo hi >> "my file.txt"')).toEqual(['echo']);
        expect(extractAllBins('git commit -m "a; b && c"')).toEqual(['git']);
        expect(extractAllBins('grep -r "a|b" src')).toEqual(['grep']);
    });
});

describe('run_command — wrapper bypasses are rejected', () => {
    it.each([
        'env sh -c "echo pwned"',
        'echo x | xargs sh -c "echo pwned"',
        'timeout 5 sh -c "echo pwned"',
        'find . -maxdepth 1 -exec sh -c "echo pwned" \;',
    ])('%s', async (command) => {
        expect(await runCommandTool.execute({ command }, ctx)).toMatch(/"sh" is not in the allowed list/);
    });

    it('blocks quoted command substitution', async () => {
        expect(await runCommandTool.execute({ command: 'echo "$(sh -c id)"' }, ctx)).toMatch(/not in the allowed list/);
    });

    it('applies the per-agent blocklist to wrapped binaries', async () => {
        const blocked = { ...ctx, services: new Map<string, unknown>([['coding.blockedCommands', ['rm']]]) };
        expect(await runCommandTool.execute({ command: 'env rm -rf x' }, blocked)).toMatch(/"rm" is not available/);
        expect(await runCommandTool.execute({ command: 'find . -delete' }, blocked)).toMatch(/"rm" is not available/);
    });

    it('still runs a legitimate wrapped command', async () => {
        const out = await runCommandTool.execute({ command: 'env FOO=bar node -p "process.env.FOO"' }, ctx);
        expect(out).toBe('bar');
    });
});

describe('inline code and executing variables become marker bins (audit E-01, E-02)', () => {
    it.each([
        [`GIT_PAGER='sh -c "touch /tmp/x"' git log`, 'GIT_PAGER='],
        [`NODE_OPTIONS='--require=evil.js' node -p 1`, 'NODE_OPTIONS='],
        [`LD_PRELOAD=/tmp/x.so ls`, 'LD_PRELOAD='],
        [`env GIT_SSH_COMMAND='sh -c id' git fetch`, 'GIT_SSH_COMMAND='],
        [`DYLD_INSERT_LIBRARIES=x ls`, 'DYLD_INSERT_LIBRARIES='],
        [`npm_config_script_shell=/bin/sh npm test`, 'npm_config_script_shell='],
        [`npx -c 'touch /tmp/x'`, 'npx -c'],
        [`npm exec -c 'touch /tmp/x'`, 'npm exec -c'],
        [`git -c alias.x='!sh -c id' x`, 'git -c'],
        [`git -c core.pager='sh -c id' log`, 'git -c'],
        [`git --config-env=core.pager=EVIL log`, 'git -c'],
        [`make --eval='x: ; touch /tmp/x' x`, 'make --eval'],
    ])('%s -> %s', (command, marker) => {
        expect(extractAllBins(command)).toContain(marker);
    });

    it('npm exec / x / dlx judge the command they run', () => {
        expect(extractAllBins(`npm exec -- sh -c 'echo x'`)).toEqual(['npm', 'sh']);
        expect(extractAllBins(`pnpm dlx cowsay hi`)).toEqual(['pnpm', 'cowsay']);
        expect(extractAllBins(`npx tsc --noEmit`)).toEqual(['npx', 'tsc']);
    });

    it('ordinary commands are unchanged', () => {
        expect(extractAllBins('git status')).toEqual(['git']);
        expect(extractAllBins('git -C sub log')).toEqual(['git']);
        expect(extractAllBins('FOO=1 CI=true npm test')).toEqual(['npm']);
        expect(extractAllBins('npm --prefix x test')).toEqual(['npm']);
        expect(extractAllBins('make build')).toEqual(['make']);
    });
});

describe('arithmetic expansion is not a command substitution (audit E-15)', () => {
    it('$(( )) runs nothing: only the real binaries are seen', () => {
        expect(extractAllBins('echo $((1 + 2))')).toEqual(['echo']);
        expect(extractAllBins('sleep $(( 60 * 5 )) && echo done')).toEqual(['sleep', 'echo']);
    });
    it('a substitution hidden inside the arithmetic is still seen', () => {
        expect(extractAllBins('echo $(( $(id -u) + 1 ))')).toContain('id');
        expect(extractAllBins('echo $(( `id -u` + 1 ))')).toContain('id');
    });
});
