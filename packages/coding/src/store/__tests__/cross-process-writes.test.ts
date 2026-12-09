/**
 * Another process writing the same memory file at the same time must not lose its write, nor make us lose ours.
 * The test plays "the other process" with a real child: it holds `<file>.lock`, rewrites the file after a moment and
 * releases the lock. A writer that skips the lock writes first and is then overwritten; one that takes it waits,
 * re-reads and keeps both.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { PersistentMemory } from '../PersistentMemory';
import { ProjectStore } from '../ProjectStore';
import { routeLearning, type RouterCtx } from '../LearningRouter';
import { compactSession } from '../../cli/checkpoint';

/** Holds the lock of `file` now; after `ms` the child writes `content` to it and releases the lock. */
function otherProcessWriting(file: string, content: string, ms = 300): Promise<number | null> {
    writeFileSync(`${file}.lock`, 'held by the other process');
    const script = `setTimeout(() => { const fs = require('fs'); fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(content)}); fs.unlinkSync(${JSON.stringify(`${file}.lock`)}); }, ${ms});`;
    const child: ChildProcess = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
    return new Promise((resolve) => child.on('exit', resolve));
}

const quirkLLM = (onCompact?: () => string) => async (prompt: string): Promise<string> => {
    if (prompt.startsWith('Classify')) return '{"type":"tool_quirk","target_agent":"backend","skill_name":"","scope":"project"}';
    if (prompt.startsWith('Compact')) return onCompact ? onCompact() : 'COMPACTED';
    return '{"is_duplicate":false}';
};

describe('memory writes from two processes', () => {
    let dir: string;
    const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'bk-xproc-'));
        process.env.HOME = dir; process.env.USERPROFILE = dir;   // ProjectStore lives under homedir()
    });
    afterEach(() => {
        process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
        rmSync(dir, { recursive: true, force: true });
    });

    it('PersistentMemory.set keeps the key the other process wrote', async () => {
        const file = join(dir, 'memory.json');
        writeFileSync(file, JSON.stringify({ a: '1' }));
        const mem = new PersistentMemory(dir);
        const other = otherProcessWriting(file, JSON.stringify({ a: '1', b: 'theirs' }));
        mem.set('c', 'mine');
        await other;
        expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ a: '1', b: 'theirs', c: 'mine' });
        expect(mem.get('b')).toBe('theirs');
    });

    it('appendUserPreference keeps the preference the other process wrote', async () => {
        const store = new ProjectStore(join(dir, 'proj'));
        const file = join(store.homeDir, 'USER.md');
        writeFileSync(file, 'old');
        const other = otherProcessWriting(file, 'old\n\ntheirs');
        store.appendUserPreference('mine');
        await other;
        expect(readFileSync(file, 'utf-8')).toBe('old\n\ntheirs\n\nmine');
    });

    it('appendContext keeps the context the other process wrote', async () => {
        const store = new ProjectStore(join(dir, 'proj'));
        const file = join(store.projectDir, 'memory', 'contexto-proyecto.md');
        writeFileSync(file, 'old');
        const other = otherProcessWriting(file, 'old\n\ntheirs');
        store.appendContext('mine');
        await other;
        expect(readFileSync(file, 'utf-8')).toBe('old\n\ntheirs\n\nmine');
    });

    it('updateSession keeps the decision the other process wrote', async () => {
        const store = new ProjectStore(join(dir, 'proj'));
        const file = join(store.projectDir, 'memory', 'session.md');
        const base = readFileSync(file, 'utf-8');
        const other = otherProcessWriting(file, base.replace('## Decisions\n', '## Decisions\n- theirs\n'));
        store.updateSession({ decisions: ['mine'] });
        await other;
        expect(readFileSync(file, 'utf-8')).toMatch(/## Decisions\n- theirs\n- mine\n/);
    });

    it('a second ProjectStore on the same project does not reset its session.md', () => {
        const first = new ProjectStore(join(dir, 'proj'));
        first.updateSession({ decisions: ['kept'] });
        new ProjectStore(join(dir, 'proj'));
        expect(readFileSync(join(first.projectDir, 'memory', 'session.md'), 'utf-8')).toContain('- kept');
    });

    it('compactSession (checkpoint) keeps the decision the other process wrote', async () => {
        const store = new ProjectStore(join(dir, 'proj'));
        const file = join(store.projectDir, 'memory', 'session.md');
        const base = readFileSync(file, 'utf-8');
        const other = otherProcessWriting(file, base.replace('## Decisions\n', '## Decisions\n- theirs\n'));
        await compactSession(store.projectDir, 'feature-x', 'cp-1');
        await other;
        const after = readFileSync(file, 'utf-8');
        expect(after).toContain('- theirs');
        expect(after).toContain('last_checkpoint: "feature-x"');
    });

    it('routeLearning keeps the note the other process wrote', async () => {
        const ctx: RouterCtx = { projectDir: join(dir, 'p'), homeDir: dir, llm: quirkLLM() };
        const file = join(ctx.projectDir, 'agent-notes', 'backend.md');
        mkdirSync(join(ctx.projectDir, 'agent-notes'), { recursive: true });
        writeFileSync(file, '- old');
        // The other process takes the lock after this process classified and deduplicated (outside the lock).
        const llm = quirkLLM();
        let other: Promise<number | null> | undefined;
        ctx.llm = async (p) => { const r = await llm(p); if (p.startsWith('Does')) other = otherProcessWriting(file, '- old\n- theirs'); return r; };
        await routeLearning('mine', ctx);
        await other;
        expect(readFileSync(file, 'utf-8')).toBe('- old\n- theirs\n- mine');
    });
});

describe('routeLearning in one process', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bk-router-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('an llm that throws before returning a promise falls back like one that rejects', async () => {
        const llm = ((): Promise<string> => { throw new Error('sync boom'); }) as RouterCtx['llm'];
        const rejecting: RouterCtx['llm'] = async () => { throw new Error('async boom'); };
        const ctx = { projectDir: join(dir, 'p'), homeDir: dir };
        const expected = await routeLearning('a note', { ...ctx, llm: rejecting });
        await expect(routeLearning('a note', { ...ctx, llm })).resolves.toEqual(expected);
    });

    it('two notes routed at once are both kept', async () => {
        const base = quirkLLM();
        const llm = async (p: string) => { await new Promise((r) => setTimeout(r, 20)); return base(p); };
        const ctx: RouterCtx = { projectDir: join(dir, 'p'), homeDir: dir, llm };
        mkdirSync(join(dir, 'p', 'agent-notes'), { recursive: true });
        writeFileSync(join(dir, 'p', 'agent-notes', 'backend.md'), '- old');   // not empty: the dedup asks the LLM between read and write
        await Promise.all([routeLearning('first', ctx), routeLearning('second', ctx)]);
        const notes = readFileSync(join(dir, 'p', 'agent-notes', 'backend.md'), 'utf-8');
        expect(notes).toContain('- first');
        expect(notes).toContain('- second');
    });

    it('a note appended while the LLM compacts is kept after the compacted text', async () => {
        const file = join(dir, 'p', 'agent-notes', 'backend.md');
        mkdirSync(join(dir, 'p', 'agent-notes'), { recursive: true });
        writeFileSync(file, `- ${'x'.repeat(1_600)}`);   // over the 1.5 KB cap with the next note
        const ctx: RouterCtx = {
            projectDir: join(dir, 'p'), homeDir: dir,
            llm: quirkLLM(() => { writeFileSync(file, `${readFileSync(file, 'utf-8')}\n- late`); return 'COMPACTED'; }),
        };
        await routeLearning('new', ctx);
        expect(readFileSync(file, 'utf-8')).toBe('COMPACTED\n- late');
    });

    it('compaction is skipped, not forced, when the file was rewritten meanwhile', async () => {
        const file = join(dir, 'p', 'agent-notes', 'backend.md');
        mkdirSync(join(dir, 'p', 'agent-notes'), { recursive: true });
        writeFileSync(file, `- ${'x'.repeat(1_600)}`);
        const ctx: RouterCtx = {
            projectDir: join(dir, 'p'), homeDir: dir,
            llm: quirkLLM(() => { writeFileSync(file, '- rewritten by someone else'); return 'COMPACTED'; }),
        };
        await routeLearning('new', ctx);
        expect(readFileSync(file, 'utf-8')).toBe('- rewritten by someone else');
    });
});
