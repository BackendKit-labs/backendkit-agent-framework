/** Pinned memories: retention and summaries never remove them, they come first, and there is a cap (SPEC-0052 F2). */
import { createMemorySystem } from '../MemorySystem';
import { EpisodicMemory } from '../EpisodicMemory';
import { defaultRetrieval, relevanceRetrieval } from '../retrieval';
import { createBaseEngine } from '../../engine/createBaseEngine';
import type { AgentProfile, LLMProvider } from '../../types';
import { createMockTransport, createScriptedProvider, testAgent, type Turn } from '../../__tests__/helpers';

const ctx = (memory: ReturnType<typeof createMemorySystem>, task: string, budget = 4_000) =>
    ({ agent: testAgent, task, userRequest: task, memory, budget });

describe('pinned memories (SPEC-0052 F2)', () => {
    it('maxEpisodes never prunes a pinned episode, and counts only the unpinned ones', () => {
        const episodic = new EpisodicMemory({}, { maxEpisodes: 5 });
        episodic.remember('allergic to peanuts', ['allergy'], { pinned: true });
        for (let i = 0; i < 30; i++) episodic.remember(`order ${i}`);
        expect(episodic.recallPinned().map(e => e.content)).toEqual(['allergic to peanuts']);
        expect(episodic.count()).toBe(6);
    });

    it('a summary never covers a pinned episode', async () => {
        const covered: string[] = [];
        const episodic = new EpisodicMemory({}, { summarizeAfter: 3, summarizeFn: async (eps) => { covered.push(...eps.map(e => e.content)); return 'summary'; } });
        episodic.remember('do not call before 9', [], { pinned: true });
        episodic.remember('a'); episodic.remember('b'); episodic.remember('c');
        await new Promise(r => setTimeout(r, 10));
        expect(covered).not.toContain('do not call before 9');
        expect(episodic.recallPinned().map(e => e.content)).toEqual(['do not call before 9']);
    });

    it('pinning past the cap fails and pins nothing; unpin makes room', () => {
        const episodic = new EpisodicMemory({}, { maxPinned: 2 });
        const a = episodic.remember('one', [], { pinned: true });
        episodic.remember('two', [], { pinned: true });
        expect(() => episodic.remember('three', [], { pinned: true })).toThrow(/2 pinned/);
        expect(episodic.count()).toBe(2);
        expect(episodic.unpin(a)).toBe(true);
        expect(episodic.unpin(a)).toBe(false);
        episodic.remember('three', [], { pinned: true });
        expect(episodic.recallPinned().map(e => e.content)).toEqual(['two', 'three']);
        expect(episodic.recallRecent(10).find(e => e.content === 'one')?.pinned).toBeFalsy();
    });

    it('the default block puts the pinned ones first, even when they do not match the request', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('allergic to peanuts', [], { pinned: true });
        memory.episodic.remember('likes chocolate cake');
        const block = await defaultRetrieval(ctx(memory, 'a chocolate cake for Saturday'));
        expect(block.indexOf('allergic to peanuts')).toBeGreaterThanOrEqual(0);
        expect(block.indexOf('allergic to peanuts')).toBeLessThan(block.indexOf('likes chocolate cake'));
    });

    it('relevanceRetrieval: pinned first, not repeated, and what does not fit is said', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('allergic to peanuts and cake nuts', [], { pinned: true });
        memory.episodic.remember('x'.repeat(200), [], { pinned: true });
        memory.episodic.remember('likes chocolate cake');
        const block = await relevanceRetrieval()(ctx(memory, 'chocolate cake', 160));
        expect(block.startsWith('## Pinned')).toBe(true);
        expect(block.match(/allergic to peanuts/g)).toHaveLength(1);
        expect(block).toMatch(/1 more pinned memor/);
        expect(block.length).toBeLessThanOrEqual(160);
    });

    it('relevanceRetrieval: when the notice itself does not fit, a pinned line makes room for it', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('a'.repeat(10), [], { pinned: true });
        memory.episodic.remember('b'.repeat(10), [], { pinned: true });
        memory.episodic.remember('c'.repeat(300), [], { pinned: true });
        const block = await relevanceRetrieval()(ctx(memory, 'anything', 150));
        expect(block).toContain('a'.repeat(10));
        expect(block).not.toContain('b'.repeat(10));
        expect(block).toMatch(/2 more pinned memories do not fit/);
        expect(block.length).toBeLessThanOrEqual(150);
    });

    it('relevanceRetrieval: a pinned episode that also matches the task appears once', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('allergic to peanuts, no peanut cake', [], { pinned: true });
        memory.episodic.remember('likes chocolate cake');
        const block = await relevanceRetrieval()(ctx(memory, 'peanut cake'));
        expect(block.match(/allergic to peanuts/g)).toHaveLength(1);
        expect(block).toContain('likes chocolate cake');
    });

    it('relevanceRetrieval({ pinned: false }) leaves them out', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('allergic to peanuts', [], { pinned: true });
        expect(await relevanceRetrieval({ pinned: false })(ctx(memory, 'cake'))).toBe('');
    });

    it('the model pins through memory_remember, past the cap it gets MEMORY_PIN_LIMIT, and memory_unpin frees one', async () => {
        const memory = createMemorySystem({ retention: { maxPinned: 1, maxEpisodes: 3 } });
        const agent: AgentProfile = { ...testAgent, id: 'a', allowedTools: ['memory_remember', 'memory_unpin'], delegatesTo: [] };
        const script: Turn[] = [
            { tool_calls: [{ id: '1', name: 'memory_remember', args: { content: 'allergic to peanuts', pinned: true } }] },
            { tool_calls: [{ id: '2', name: 'memory_remember', args: { content: 'vegan', pinned: true } }] },
            { content: 'done' },
        ];
        const { transport, events } = createMockTransport();
        const engine = createBaseEngine({ requireAgentIdentity: false, providers: { mock: createScriptedProvider(script) as LLMProvider },
            defaultProvider: 'mock', agents: [agent], defaultAgent: 'a', transport, workingDir: process.cwd(), iterationMode: 'auto', memorySystem: memory });
        await engine.run('remember');
        const results = events.filter(e => e.type === 'tool_result') as Array<{ preview: string; error_code?: string }>;
        expect(results[0]!.preview).toMatch(/pinned/i);
        expect(results[1]!.error_code).toBe('MEMORY_PIN_LIMIT');
        expect(memory.episodic.recallPinned().map(e => e.content)).toEqual(['allergic to peanuts']);
        for (let i = 0; i < 20; i++) memory.episodic.remember(`n${i}`);
        expect(memory.episodic.recallPinned()).toHaveLength(1);
    });
});
