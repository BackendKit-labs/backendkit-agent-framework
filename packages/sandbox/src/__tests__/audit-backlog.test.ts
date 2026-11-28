/** Audit 2026-11-26 backlog: E-12 (shadowed rules), E-13 (deep new paths), E-14 (a container that could not be stopped). */
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createSandboxPolicy, realPathOf } from '../index';
import { stopContainer } from '../backends/docker';

describe('a rule an earlier broader one always matches is refused (E-12)', () => {
    it('a specific rule after a general one for the same agent never applies: config error', () => {
        expect(() => createSandboxPolicy({ preset: 'ask', rules: [{ agentId: 'coder', mode: 'read-only' }, { agentId: 'coder', tool: 'run_command', mode: 'workspace-write' }] }))
            .toThrow(/rules\[1\].*never applies/);
        expect(() => createSandboxPolicy({ preset: 'ask', rules: [{ mode: 'read-only' }, { agentId: 'qa', mode: 'workspace-write' }] }))
            .toThrow(/never applies/);
    });
    it('the specific one first, then the general one, is fine', () => {
        expect(() => createSandboxPolicy({ preset: 'ask', rules: [{ agentId: 'coder', tool: 'run_command', mode: 'workspace-write' }, { agentId: 'coder', mode: 'read-only' }] }))
            .not.toThrow();
    });
});

describe('a new path far below the last existing directory resolves (E-13)', () => {
    it('50 missing levels are not "too many symbolic links"', () => {
        const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'bk-deep-')));
        try {
            const deep = join(base, ...Array.from({ length: 50 }, (_, i) => `d${i}`), 'file.txt');
            expect(realPathOf(deep)).toBe(deep);
        } finally { rmSync(base, { recursive: true, force: true }); }
    });
});

describe('stopContainer says when a container could not be stopped (E-14)', () => {
    it('with a daemon that does not answer, it tries kill and rm -f, then warns with the name', async () => {
        const lines: string[] = [];
        const ok = await stopContainer('bk-no-such-docker-binary', 'bk-run-1', 500, l => lines.push(l));
        expect(ok).toBe(false);
        expect(lines.join('\n')).toMatch(/could not stop container "bk-run-1".*rm -f bk-run-1/);
    });
});
