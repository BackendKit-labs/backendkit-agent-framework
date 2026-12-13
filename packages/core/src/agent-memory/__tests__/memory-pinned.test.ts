/** Pinned memories: retention and summaries never remove them, they come first, and there is a cap (SPEC-0052 F2). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

    it('the cap holds across processes: a store loaded before another process pinned sees that pin', () => {
        const dir = mkdtempSync(join(tmpdir(), 'pinned-'));
        try {
            const path = join(dir, 'episodes.json');
            const a = new EpisodicMemory({ provider: 'json', path }, { maxPinned: 1 });
            const b = new EpisodicMemory({ provider: 'json', path }, { maxPinned: 1 });
            const c = new EpisodicMemory({ provider: 'json', path }, { maxPinned: 1 });
            expect(b.count()).toBe(0);                       // b and c have loaded the file, empty
            expect(c.count()).toBe(0);
            const first = a.remember('P0 pin', [], { pinned: true });
            expect(c.unpin(first)).toBe(true);               // c never re-read since: unpin itself sees a's pin
            const id = a.remember('P1 pin', [], { pinned: true });
            expect(() => b.remember('P2 pin', [], { pinned: true })).toThrow(/1 pinned memory/);
            expect(b.recallPinned().map(e => e.content)).toEqual(['P1 pin']);
            expect(b.unpin(id)).toBe(true);
            expect(a.recallPinned()).toEqual([]);
            a.remember('P2 pin', [], { pinned: true });
            expect(new EpisodicMemory({ provider: 'json', path }).recallPinned().map(e => e.content)).toEqual(['P2 pin']);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it('the default block: pinned within the budget, said when they do not fit, never repeated below, and still 5 relevant ones', async () => {
        const memory = createMemorySystem();
        for (let i = 0; i < 3; i++) memory.episodic.remember(`cake rule ${i} ${'z'.repeat(400)}`, [], { pinned: true });
        for (let i = 0; i < 6; i++) memory.episodic.remember(`cake order ${i}`);
        const block = await defaultRetrieval(ctx(memory, 'cake', 1_000));
        expect(block.match(/cake rule/g)).toHaveLength(2);
        expect(block).toMatch(/1 more pinned memory does not fit/);
        expect(block.match(/cake order/g)).toHaveLength(5);
        const unbounded = await memory.buildContextBlock('cake');
        expect(unbounded.match(/cake rule/g)).toHaveLength(3);
    });

    it('relevanceRetrieval: a pinned line and the notice that fit exactly stay; one character less, the line gives way', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('a'.repeat(10), [], { pinned: true });
        memory.episodic.remember('c'.repeat(300), [], { pinned: true });
        const lineA = (await relevanceRetrieval()(ctx(memory, 'zzz', 10_000))).split('\n')[1]!;
        const exact = `## Pinned\n${lineA}\n- (1 more pinned memory does not fit)`;
        expect(await relevanceRetrieval()(ctx(memory, 'zzz', exact.length))).toBe(exact);
        expect(await relevanceRetrieval()(ctx(memory, 'zzz', exact.length - 1))).toBe('## Pinned\n- (2 more pinned memories do not fit)');
    });

    it('relevanceRetrieval: a pinned line that fits exactly goes in', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('exactly', [], { pinned: true });
        const full = await relevanceRetrieval()(ctx(memory, 'zzz'));
        expect(await relevanceRetrieval()(ctx(memory, 'zzz', full.length))).toBe(full);
        expect(await relevanceRetrieval()(ctx(memory, 'zzz', full.length - 1))).not.toContain('exactly');
    });

    it('memory_unpin through the engine unpins by the id shown in the prompt', async () => {
        const memory = createMemorySystem();
        const id = memory.episodic.remember('allergic to peanuts', [], { pinned: true });
        const agent: AgentProfile = { ...testAgent, id: 'a', allowedTools: ['memory_unpin'], delegatesTo: [] };
        const systems: string[] = [];
        const scripted = createScriptedProvider([{ tool_calls: [{ id: '1', name: 'memory_unpin', args: { id } }] }, { tool_calls: [{ id: '2', name: 'memory_unpin', args: { id } }] }, { content: 'done' }]);
        const provider = { async chat(messages, t, cb, ...rest) { systems.push(String(messages.find(m => m.role === 'system')?.content ?? '')); return scripted.chat(messages, t, cb, ...rest); } } as LLMProvider;
        const { transport, events } = createMockTransport();
        const engine = createBaseEngine({ requireAgentIdentity: false, providers: { mock: provider }, defaultProvider: 'mock',
            agents: [agent], defaultAgent: 'a', transport, workingDir: process.cwd(), iterationMode: 'auto', memorySystem: memory });
        await engine.run('forget the pin');
        expect(systems[0]).toContain(`(id: ${id})`);
        const results = events.filter(e => e.type === 'tool_result') as Array<{ preview: string; error_code?: string }>;
        expect(results[0]!.preview).toContain('Unpinned');
        expect(results[1]!.error_code).toBe('MEMORY_NOT_PINNED');
        expect(memory.episodic.recallPinned()).toEqual([]);
        expect(memory.episodic.count()).toBe(1);
    });

    it('unpinning counts against maxEpisodes again at once', () => {
        const episodic = new EpisodicMemory({}, { maxEpisodes: 2 });
        const id = episodic.remember('pinned one', [], { pinned: true });
        episodic.remember('a'); episodic.remember('b');
        expect(episodic.count()).toBe(3);
        episodic.unpin(id);
        expect(episodic.count()).toBe(2);
    });

    it('maxPinned 0 disables pinning, and says so', () => {
        expect(() => new EpisodicMemory({}, { maxPinned: 0 }).remember('x', [], { pinned: true })).toThrow(/disabled/);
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
