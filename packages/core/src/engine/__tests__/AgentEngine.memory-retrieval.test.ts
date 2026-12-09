/**
 * SPEC-0048 F1: which memory each agent gets is a function (`memoryRetrieval`) that receives the agent's own task. Without
 * one, the prompt carries what it carries today: the block for the user's request, the same for every agent.
 */
import { createBaseEngine, type BaseEngineOptions } from '../createBaseEngine';
import { createMemorySystem } from '../../agent-memory/MemorySystem';
import { defaultRetrieval, noRetrieval, type MemoryRetrieval, type MemoryRetrievalContext } from '../../agent-memory/retrieval';
import type { AgentProfile } from '../../types';
import { createMockTransport, createScriptedProvider, testAgent, type Turn } from '../../__tests__/helpers';

const lead: AgentProfile = { ...testAgent, id: 'lead', allowedTools: [], delegatesTo: ['helper'] };
const helper: AgentProfile = { ...testAgent, id: 'helper', name: 'Helper', allowedTools: [], delegatesTo: [] };

/** The lead delegates "check clause 7" to the helper, the helper answers, the lead closes. */
const delegation: Turn[] = [
    { tool_calls: [{ id: 'c1', name: 'ask_agent', args: { agent_id: 'helper', question: 'check clause 7' } }] },
    { content: 'clause 7 is fine' },
    { content: 'done' },
];

function build(agents: AgentProfile[], extra: Partial<BaseEngineOptions> = {}) {
    const { transport, events } = createMockTransport();
    const memorySystem = createMemorySystem();
    memorySystem.episodic.remember('the Acme renewal is due in March', ['acme']);
    const engine = createBaseEngine({
        requireAgentIdentity: false,
        providers: { mock: createScriptedProvider(delegation) }, defaultProvider: 'mock',
        agents, defaultAgent: 'lead', tools: [], transport, workingDir: process.cwd(), iterationMode: 'auto',
        emitSystemPrompt: true, memorySystem,
        ...extra,
    });
    const promptOf = (agentId: string): string => {
        const e = events.find((x) => x.type === 'system_prompt' && (x as { agent_id?: string }).agent_id === agentId) as { text: string } | undefined;
        if (!e) throw new Error(`no system prompt for ${agentId}`);
        return e.text;
    };
    return { engine, memorySystem, promptOf };
}

const REQUEST = 'prepare the Acme renewal';

describe('memoryRetrieval (SPEC-0048 F1)', () => {
    it('a sub-agent with its own retrieval receives its task, not only the user request', async () => {
        const seen: MemoryRetrievalContext[] = [];
        const retrieval: MemoryRetrieval = async (ctx) => { seen.push(ctx); return `MEMORY FOR: ${ctx.task}`; };
        const { engine, promptOf } = build([lead, { ...helper, memoryRetrieval: retrieval }]);
        await engine.run(REQUEST);
        expect(promptOf('helper')).toContain('MEMORY FOR: check clause 7');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({ task: 'check clause 7', userRequest: REQUEST, budget: 4_000 });
        expect(seen[0]!.agent.id).toBe('helper');
    });

    it('without a retrieval, every agent gets the block for the user request, as before', async () => {
        const { engine, promptOf } = build([lead, helper]);
        await engine.run(REQUEST);
        expect(promptOf('lead')).toContain('the Acme renewal is due in March');
        expect(promptOf('helper')).toContain('the Acme renewal is due in March');   // matched by the request, not by "check clause 7"
        expect(promptOf('helper')).toContain('## Relevant Past Experiences');
    });

    it('defaultRetrieval recalls once per run, as before (recallCount does not grow per agent)', async () => {
        const { engine, memorySystem } = build([lead, helper]);
        await engine.run(REQUEST);
        const all = (memorySystem.episodic as unknown as { backend: { getAll(): Array<{ recallCount: number }> } }).backend.getAll();
        expect(all[0]!.recallCount).toBe(1);
    });

    it('noRetrieval on an agent: that agent gets no memory block, the others still do', async () => {
        const { engine, promptOf } = build([lead, { ...helper, memoryRetrieval: noRetrieval }]);
        await engine.run(REQUEST);
        expect(promptOf('lead')).toContain('the Acme renewal is due in March');
        expect(promptOf('helper')).not.toContain('Relevant Past Experiences');
    });

    it('the engine retrieval applies to every agent; a profile retrieval wins for its agent', async () => {
        const engineWide: MemoryRetrieval = async ({ agent }) => `ENGINE ${agent.id}`;
        const own: MemoryRetrieval = async () => 'OWN';
        const { engine, promptOf } = build([lead, { ...helper, memoryRetrieval: own }], { memoryRetrieval: engineWide, memoryBudget: 900 });
        await engine.run(REQUEST);
        expect(promptOf('lead')).toContain('ENGINE lead');
        expect(promptOf('helper')).toContain('OWN');
        expect(promptOf('helper')).not.toContain('ENGINE');
    });

    it('a retrieval that throws leaves that agent without memory; the run goes on', async () => {
        const broken: MemoryRetrieval = async () => { throw new Error('store down'); };
        const { engine, promptOf } = build([lead, { ...helper, memoryRetrieval: broken }]);
        const result = await engine.run(REQUEST);
        expect(result.text).toBe('done');
        expect(promptOf('helper')).not.toContain('Relevant Past Experiences');
    });

    it('a retrieval that throws before returning a promise: the sub-agent still runs, without memory', async () => {
        const broken = (() => { throw new Error('sync boom'); }) as unknown as MemoryRetrieval;
        const { engine, promptOf } = build([lead, { ...helper, memoryRetrieval: broken }]);
        const result = await engine.run(REQUEST);
        expect(result.text).toBe('done');
        expect(promptOf('helper')).not.toContain('Relevant Past Experiences');
    });

    it('a retrieval that throws before returning a promise on the lead agent: the run goes on', async () => {
        const broken = (() => { throw new Error('sync boom'); }) as unknown as MemoryRetrieval;
        const { engine } = build([lead, helper], { memoryRetrieval: broken });
        await expect(engine.run(REQUEST)).resolves.toMatchObject({ text: 'done' });
    });

    it('consultAgent before any run: no memory block, as before (nothing recalled)', async () => {
        const { engine, memorySystem, promptOf } = build([lead, helper]);
        await engine.consultAgent('helper', 'the Acme renewal is due when?');
        expect(promptOf('helper')).not.toContain('Relevant Past Experiences');
        const all = (memorySystem.episodic as unknown as { backend: { getAll(): Array<{ recallCount: number }> } }).backend.getAll();
        expect(all[0]!.recallCount).toBe(0);
    });

    it('the default block is retrieved before the beforeRun hooks, as before', async () => {
        let memoryRef: ReturnType<typeof createMemorySystem> | undefined;
        const hook = { name: 'writer', beforeRun: () => { memoryRef!.episodic.remember('Acme renewal hook note', []); } };
        const { engine, memorySystem, promptOf } = build([lead, helper], { hooks: [hook] });
        memoryRef = memorySystem;
        await engine.run(REQUEST);
        expect(promptOf('lead')).toContain('the Acme renewal is due in March');
        expect(promptOf('lead')).not.toContain('hook note');
    });

    it('the lead agent\'s task is the user request', async () => {
        const seen: MemoryRetrievalContext[] = [];
        const { engine } = build([lead, helper], { memoryRetrieval: async (ctx) => { seen.push(ctx); return ''; } });
        await engine.run(REQUEST);
        expect(seen.find((c) => c.agent.id === 'lead')).toMatchObject({ task: REQUEST, userRequest: REQUEST });
    });

    it('defaultRetrieval is the memory system\'s block for the user request', async () => {
        const memory = createMemorySystem();
        memory.episodic.remember('alpha beta', []);
        const block = await defaultRetrieval({ agent: lead, task: 'other', userRequest: 'alpha', memory, budget: 4_000 });
        expect(block).toContain('alpha beta');
    });
});
