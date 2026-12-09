/** SPEC-0048 F2: relevanceRetrieval (threshold, budget, what it measures against) and combineRetrieval. */
import { createMemorySystem, type MemorySystem } from '../MemorySystem';
import { combineRetrieval, relevanceRetrieval, type MemoryRetrieval, type MemoryRetrievalContext } from '../retrieval';
import type { AgentProfile } from '../../types';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const agent = { id: 'legal', name: 'Legal', icon: '-', description: '', systemPrompt: '', allowedTools: [] } as AgentProfile;
const ctxOf = (memory: MemorySystem, over: Partial<MemoryRetrievalContext> = {}): MemoryRetrievalContext =>
    ({ agent, task: 'notice period clause seven', userRequest: 'prepare the acme renewal', memory, budget: 4_000, ...over });

const recallCounts = (m: MemorySystem): Record<string, number> => Object.fromEntries(
    (m.episodic as unknown as { backend: { getAll(): Array<{ content: string; recallCount: number }> } }).backend.getAll()
        .map(r => [r.content, r.recallCount]),
);

function withNoise(n: number): MemorySystem {
    const m = createMemorySystem();
    for (let i = 0; i < n; i++) m.episodic.remember(`acme renewal note number ${i}: send the draft to procurement`, ['acme']);
    m.episodic.remember('clause seven requires a ninety day notice period', ['contract']);
    return m;
}

describe('relevanceRetrieval', () => {
    it('among 300 memories, the agent gets what matches its task, not what matches the request', async () => {
        const m = withNoise(300);
        const block = await relevanceRetrieval()(ctxOf(m));
        expect(block).toContain('ninety day notice period');
        expect(block).not.toContain('procurement');
    });

    it('below the threshold nothing goes in; minRelevance moves it', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice is mentioned here only', []);   // 1 of 4 task words: 0.25
        expect(await relevanceRetrieval({ minRelevance: 0.5 })(ctxOf(m))).toBe('');
        expect(await relevanceRetrieval()(ctxOf(m))).toContain('notice is mentioned');   // default 0.2
    });

    it('never goes over the budget, cuts whole entries, and a shorter one further down still fits', async () => {
        const m = createMemorySystem();
        m.episodic.remember(`notice period clause seven ${'x'.repeat(300)}`, []);   // best match, too long
        m.episodic.remember('notice period clause', []);                            // shorter, lower score
        const block = await relevanceRetrieval()(ctxOf(m, { budget: 120 }));
        expect(block.length).toBeLessThanOrEqual(120);
        expect(block).toContain('notice period clause');
        expect(block).not.toContain('xxx');
    });

    it('measures against the task by default, the request on demand, and both with a weight', async () => {
        const m = createMemorySystem();
        m.episodic.remember('clause seven notice period is ninety days', []);
        m.episodic.remember('acme renewal goes to procurement', []);
        const byTask = await relevanceRetrieval()(ctxOf(m));
        const byRequest = await relevanceRetrieval({ query: 'userRequest' })(ctxOf(m));
        const both = await relevanceRetrieval({ query: 'both', minRelevance: 0.1 })(ctxOf(m));
        expect(byTask).toContain('ninety days'); expect(byTask).not.toContain('procurement');
        expect(byRequest).toContain('procurement'); expect(byRequest).not.toContain('ninety days');
        expect(both).toContain('ninety days'); expect(both).toContain('procurement');
        expect(both.indexOf('ninety days')).toBeLessThan(both.indexOf('procurement'));   // the task weighs more
    });

    it('only the episodes that go in count as recalled', async () => {
        const m = withNoise(3);
        await relevanceRetrieval()(ctxOf(m));
        const counts = recallCounts(m);
        expect(counts['clause seven requires a ninety day notice period']).toBe(1);
        expect(Object.entries(counts).filter(([k]) => k.startsWith('acme')).every(([, n]) => n === 0)).toBe(true);
    });

    it('knowledge with an embedFn is scored by cosine similarity, threshold 0.3', async () => {
        // A toy embedding: [mentions notice, mentions renewal]
        const embedFn = async (t: string) => [/notice|plazo|preaviso/i.test(t) ? 1 : 0, /renewal|renovar/i.test(t) ? 1 : 0];
        const m = createMemorySystem({ semantic: { embedFn } });
        await m.semantic.index('El preaviso es de noventa días');   // no shared words with the task: only embeddings find it
        await m.semantic.index('Renovar con Acme cada año');
        const block = await relevanceRetrieval()(ctxOf(m));
        expect(block).toContain('## Relevant Knowledge');
        expect(block).toContain('noventa días');
        expect(block).not.toContain('Renovar');
    });

    it('with embeddings, a similarity of 0.25 stays out (it would pass the keyword threshold of 0.2)', async () => {
        const vectors: Record<string, number[]> = { weak: [0.25, Math.sqrt(1 - 0.0625)], strong: [0.9, Math.sqrt(1 - 0.81)] };
        const embedFn = async (t: string) => vectors[t] ?? [1, 0];   // the task embeds as [1, 0]
        const m = createMemorySystem({ semantic: { embedFn } });
        await m.semantic.index('weak'); await m.semantic.index('strong');
        const block = await relevanceRetrieval()(ctxOf(m));
        expect(block).toContain('- strong');
        expect(block).not.toContain('- weak');
    });

    it('the budget is exact: headers count, and the block fills it to the character', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice period clause seven', []);
        const full = await relevanceRetrieval()(ctxOf(m));
        expect(await relevanceRetrieval()(ctxOf(m, { budget: full.length }))).toBe(full);
        expect(await relevanceRetrieval()(ctxOf(m, { budget: full.length - 1 }))).toBe('');   // line alone fits, header + line does not
    });

    it('an episode above the threshold that the budget leaves out is not counted as recalled', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice period clause seven short', []);
        m.episodic.remember(`notice period clause seven ${'y'.repeat(200)}`, []);   // same score, does not fit
        await relevanceRetrieval()(ctxOf(m, { budget: 100 }));
        const counts = recallCounts(m);
        expect(counts['notice period clause seven short']).toBe(1);
        expect(counts[`notice period clause seven ${'y'.repeat(200)}`]).toBe(0);
    });

    it('both: the task weighs 0.7 by default (0.3 for the task alone gives 0.21, in; at 0.5 it would be 0.15, out)', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice alpha bravo', []);   // 3 of the 10 task words, none of the request: 0.3 for the task
        const ctx = ctxOf(m, { task: 'notice alpha bravo charlie delta echo foxtrot golf hotel india', userRequest: 'nothing shared here' });
        expect(await relevanceRetrieval({ query: 'both' })(ctx)).toContain('notice alpha bravo');                      // 0.21
        expect(await relevanceRetrieval({ query: 'both', taskWeight: 0.5 })(ctx)).not.toContain('notice alpha bravo');  // 0.15
    });

    it('options.budget overrides the budget the engine passes', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice period clause seven', []);
        expect(await relevanceRetrieval({ budget: 10 })(ctxOf(m, { budget: 4_000 }))).toBe('');
        expect(await relevanceRetrieval({ budget: 4_000 })(ctxOf(m, { budget: 10 }))).toContain('clause seven');
    });

    it('an embedFn whose entries have no embedding (it failed) is scored by keywords, with the keyword threshold', async () => {
        const embedFn = async (): Promise<number[]> => { throw new Error('embedding service down'); };
        const m = createMemorySystem({ semantic: { embedFn } });
        await m.semantic.index('notice is here only').catch(() => undefined);   // index fails: nothing stored
        // store one without embedding through a memory without embedFn sharing the backend is not possible here, so index directly
        const backend = (m.semantic as unknown as { backend: { insert(r: object): void } }).backend;
        backend.insert({ id: 'k1', content: 'notice is mentioned here', metadata: {}, createdAt: new Date().toISOString() });   // 0.25
        expect(await relevanceRetrieval()(ctxOf(m))).toContain('notice is mentioned here');
    });

    it('knowledge stored with embeddings, opened without an embedFn: scored by keywords, keyword threshold', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bk-retr-'));
        try {
            const path = join(dir, 'kb.json');
            const before = createMemorySystem({ semantic: { provider: 'json', path, embedFn: async () => [1, 0] } });
            await before.semantic.index('notice is mentioned here');   // stored with an embedding; 0.25 by keywords
            const after = createMemorySystem({ semantic: { provider: 'json', path } });
            expect(await relevanceRetrieval()(ctxOf(after))).toContain('notice is mentioned here');
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it('two sections: the blank line between them counts in the budget', async () => {
        const m = createMemorySystem();
        m.episodic.remember('notice period clause seven episode', []);
        await m.semantic.index('notice period clause seven knowledge');
        const full = await relevanceRetrieval()(ctxOf(m));
        expect(full).toContain('## Relevant Knowledge');
        expect(await relevanceRetrieval()(ctxOf(m, { budget: full.length }))).toBe(full);
        const short = await relevanceRetrieval()(ctxOf(m, { budget: full.length - 1 }));
        expect(short.length).toBeLessThanOrEqual(full.length - 1);
        expect(short).not.toContain('## Relevant Knowledge');
    });

    it('sources limits where it looks', async () => {
        const m = createMemorySystem();
        m.episodic.remember('clause seven notice period episode', []);
        await m.semantic.index('clause seven notice period knowledge');
        const block = await relevanceRetrieval({ sources: ['semantic'] })(ctxOf(m));
        expect(block).toContain('knowledge'); expect(block).not.toContain('episode');
    });
});

describe('combineRetrieval', () => {
    it('blocks in order, each with the budget the previous ones left', async () => {
        const budgets: number[] = [];
        const a: MemoryRetrieval = async ({ budget }) => { budgets.push(budget); return 'A'.repeat(40); };
        const b: MemoryRetrieval = async ({ budget }) => { budgets.push(budget); return 'B'; };
        const out = await combineRetrieval(a, b)(ctxOf(createMemorySystem(), { budget: 100 }));
        expect(out).toBe(`${'A'.repeat(40)}\n\nB`);
        expect(budgets).toEqual([100, 58]);
    });

    it('one that fails (also before returning a promise) is left out; the others go in', async () => {
        const syncBoom = (() => { throw new Error('boom'); }) as unknown as MemoryRetrieval;
        const asyncBoom: MemoryRetrieval = async () => { throw new Error('boom'); };
        const ok: MemoryRetrieval = async () => 'OK';
        await expect(combineRetrieval(syncBoom, asyncBoom, ok)(ctxOf(createMemorySystem()))).resolves.toBe('OK');
    });

    it('once the budget is spent, the rest are not called', async () => {
        const later = jest.fn(async () => 'later');
        const out = await combineRetrieval(async () => 'X'.repeat(50), later)(ctxOf(createMemorySystem(), { budget: 50 }));
        expect(out).toBe('X'.repeat(50));
        expect(later).not.toHaveBeenCalled();
    });
});
