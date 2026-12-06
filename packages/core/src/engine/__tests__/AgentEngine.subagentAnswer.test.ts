import { AgentEngine } from '../AgentEngine';
import type { AgentProfile, LLMMessage, LLMProvider, ToolDefinition } from '../../types';
import { buildRegistries, createMockTransport, testAgent } from '../../__tests__/helpers';
import { agentApprover } from '../../governance/approvers';
import type { ApprovalRequest } from '../../governance/types';

type Turn = { text?: string; tools?: string[]; streamText?: boolean };

/** Plays turns in order; a turn can carry text AND tool calls, and can give its text only in onDone (no onChunk). */
function scripted(turns: Turn[], seen?: LLMMessage[][]): LLMProvider {
    let i = 0;
    return {
        async chat(messages, _tools, cb) {
            seen?.push(messages.map(m => ({ ...m })));
            const t = turns[i++] ?? { text: '[script exhausted]' };
            const text = t.text ?? '';
            if (text && t.streamText !== false) cb.onChunk?.(text);
            const calls = (t.tools ?? []).map((name, k) => ({
                id: `c${i}_${k}`, type: 'function' as const,
                function: { name, arguments: name === 'ask_agent' ? JSON.stringify({ agent_id: 'worker', question: 'q' }) : '{}' },
            }));
            for (const c of calls) cb.onToolCall?.(c.function.name, c.function.arguments, c.id);
            cb.onDone({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
        },
    };
}

const PARTIAL = 'Let me look at the file';

function setup(worker: Turn[], opts: { maxIterations?: number; orchestrator?: Turn[]; extraTools?: ToolDefinition[]; abortOnLookup?: boolean } = {}) {
    const orchSeen: LLMMessage[][] = [];
    const orch: AgentProfile = { ...testAgent, delegatesTo: ['worker'], allowedTools: (opts.extraTools ?? []).map(t => t.name) };
    const { agents, tools, providers } = buildRegistries(scripted(opts.orchestrator ?? [{ tools: ['ask_agent'] }, { text: 'orchestrator done' }], orchSeen), orch);
    agents.upsert({ id: 'worker', name: 'worker', icon: '·', description: 'worker', systemPrompt: '', allowedTools: ['lookup'], delegatesTo: [], provider: 'worker' });
    providers.register('worker', scripted(worker));
    let engine!: AgentEngine;
    tools.register({
        name: 'lookup', description: 'l', readOnly: true, parameters: { type: 'object', properties: {} },
        execute: async () => { if (opts.abortOnLookup) engine.abort(); return 'data'; },
    });
    for (const t of opts.extraTools ?? []) tools.register(t);
    const { transport, events } = createMockTransport();
    engine = new AgentEngine({
        requireAgentIdentity: false, model: { provider: 'mock', id: 'mock' }, agents, tools, providers,
        defaultProvider: 'mock', transport, defaultAgentId: orch.id, iterationMode: 'auto', maxIterations: opts.maxIterations ?? 10,
    });
    /** What the orchestrator got back from its delegations, on its next request. */
    const received = () => (orchSeen[1] ?? []).filter(m => m.role === 'tool').map(m => String(m.content));
    const workerEnds = () => events.filter(e => e.type === 'block_end' && e.agent_id === 'worker').map(e => (e as { status: string }).status);
    const delegationResults = () => events.filter(e => e.type === 'tool_result' && e.name === 'ask_agent') as Array<{ success: boolean; preview: string }>;
    return { engine, events, received, workerEnds, delegationResults };
}

describe('AgentEngine — what a sub-agent hands back when it has no final answer', () => {
    it('a sub-agent that runs out of iterations while still working is an error, with its partial text attached', async () => {
        const p = setup(Array(10).fill({ text: PARTIAL, tools: ['lookup'] }), { maxIterations: 3 });
        await p.engine.run('go');
        const [got] = p.received();
        expect(got).toMatch(/^Error: agent "worker" stopped after 3 iterations without a final answer/);
        expect(got).toContain(`partial: ${PARTIAL}`);
        expect(p.workerEnds()).toEqual(['error']);
        expect(p.delegationResults()).toEqual([expect.objectContaining({ success: false })]);
    });

    it('the same holds for delegations that run in parallel', async () => {
        const p = setup(Array(20).fill({ text: PARTIAL, tools: ['lookup'] }), { maxIterations: 3, orchestrator: [{ tools: ['ask_agent', 'ask_agent'] }, { text: 'done' }] });
        await p.engine.run('go');
        const got = p.received();
        expect(got).toHaveLength(2);
        for (const g of got) expect(g).toMatch(/^Error: agent "worker" stopped after 3 iterations without a final answer/);
    });

    it('a last turn with no text is not answered with the text of an earlier turn', async () => {
        const p = setup([{ text: PARTIAL, tools: ['lookup'] }, { text: '' }]);
        await p.engine.run('go');
        const [got] = p.received();
        expect(got).toMatch(/^Error: agent "worker" ended without an answer/);
        expect(got).toContain(`partial: ${PARTIAL}`);
        expect(p.workerEnds()).toEqual(['error']);
    });

    it('a sub-agent that never writes text is an error, not an empty answer', async () => {
        const p = setup([{ tools: ['lookup'] }, { text: '' }]);
        await p.engine.run('go');
        const [got] = p.received();
        expect(got).toMatch(/^Error: agent "worker" ended without an answer/);
        expect(got).not.toContain('partial:');
    });

    it('an aborted delegation is recorded as failed, not as a success', async () => {
        const p = setup([{ text: PARTIAL, tools: ['lookup'] }, { text: 'final answer' }], { abortOnLookup: true });
        const r = await p.engine.run('go');
        expect(r.aborted).toBe(true);
        expect(p.workerEnds()).toEqual(['error']);
        expect(p.delegationResults()).toEqual([expect.objectContaining({ success: false })]);
        expect(r.toolCalls.find(c => c.name === 'ask_agent')).toMatchObject({ success: false });
        // the reason says it was stopped, not that it ran out of iterations
        expect(p.delegationResults()[0].preview).toMatch(/^Error: agent "worker" was stopped: the run was aborted/);
    });

    it('a tool that delegates with ctx.askAgent gets the error too', async () => {
        let got: string | undefined;
        const delegating: ToolDefinition = {
            name: 'delegate', description: 'd', readOnly: true, parameters: { type: 'object', properties: {} },
            execute: async (_a, ctx) => { got = await ctx.askAgent!('worker', 'q'); return got; },
        };
        const p = setup(Array(10).fill({ text: PARTIAL, tools: ['lookup'] }), { maxIterations: 3, extraTools: [delegating], orchestrator: [{ tools: ['delegate'] }, { text: 'done' }] });
        await p.engine.run('go');
        expect(got).toMatch(/^Error: agent "worker" stopped after 3 iterations without a final answer/);
    });

    it('an approving agent that wrote APPROVE on a turn that was not its answer does not approve', async () => {
        const p = setup([{ text: 'APPROVE, looks fine', tools: ['lookup'] }, { text: '' }]);
        const approver = agentApprover((id, q) => p.engine.consultAgent(id, q), 'worker');
        const outcome = await approver.request({
            id: 'r1', principal: { agentId: 'orchestrator', chain: ['orchestrator'] }, reason: 'it pays', createdAt: new Date().toISOString(),
            subject: { kind: 'tool_call', call: { tool: { name: 'pay' }, args: {} } },
        } as unknown as ApprovalRequest);
        expect(outcome.decision).toBe('reject');
    });

    it('a normal answer is unchanged: the text of the last turn, block_end ok', async () => {
        const p = setup([{ text: PARTIAL, tools: ['lookup'] }, { text: 'final answer' }]);
        await p.engine.run('go');
        expect(p.received()).toEqual(['final answer']);
        expect(p.workerEnds()).toEqual(['ok']);
        expect(p.delegationResults()).toEqual([expect.objectContaining({ success: true })]);
    });
});

describe('AgentEngine — a provider that gives its text only in onDone (onChunk is optional)', () => {
    it('a sub-agent answer is kept', async () => {
        const p = setup([{ text: 'the real answer', streamText: false }]);
        await p.engine.run('go');
        expect(p.received()).toEqual(['the real answer']);
    });

    it('the main agent answer is kept, and shown', async () => {
        const p = setup([], { orchestrator: [{ text: 'main answer', streamText: false }] });
        const r = await p.engine.run('go');
        expect(r.text).toBe('main answer');
        expect(p.events.filter(e => e.type === 'token').map(e => (e as { content: string }).content).join('')).toBe('main answer');
    });

    it('a tool llmCall gets the text', async () => {
        let got: string | undefined;
        const asking: ToolDefinition = {
            name: 'summarize', description: 's', readOnly: true, parameters: { type: 'object', properties: {} },
            execute: async (_a, ctx) => { got = await ctx.llmCall!('summarize this'); return got; },
        };
        const p = setup([], { extraTools: [asking], orchestrator: [{ tools: ['summarize'] }, { text: 'the summary', streamText: false }, { text: 'done' }] });
        await p.engine.run('go');
        expect(got).toBe('the summary');
    });
});
