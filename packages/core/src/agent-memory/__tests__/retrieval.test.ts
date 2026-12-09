/** SPEC-0048 F2: relevanceRetrieval (threshold, budget, what it measures against) and combineRetrieval. */
import { createMemorySystem, type MemorySystem } from '../MemorySystem';
import { combineRetrieval, relevanceRetrieval, type MemoryRetrieval, type MemoryRetrievalContext } from '../retrieval';
import type { AgentProfile } from '../../types';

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
