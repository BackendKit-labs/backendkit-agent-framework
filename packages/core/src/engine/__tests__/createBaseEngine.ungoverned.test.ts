import { createBaseEngine } from '../createBaseEngine';
import { defineTool, z } from '../../tools/defineTool';
import type { AuditEvent } from '../../governance/types';
import type { LLMProvider, ToolDefinition } from '../../types';
import { createMockTransport, testAgent } from '../../__tests__/helpers';

/**
 * An engine with nobody to ask (no policy, approver, approvals, onToolApproval or sandbox policy) does not run a tool that may change
 * something: one that does not declare `readOnly: true`. An ask with nobody to answer it is a refusal, as the default policy, the
 * sandbox and approvals already do. Before 0.51 the legacy gate ran it unasked. `allowUngovernedTools: true` restores that, explicitly.
 */

function calling(tool: string): LLMProvider {
    let i = 0;
    return {
        async chat(_m, _t, cb) {
            if (i++ === 0) {
                cb.onToolCall?.(tool, '{}', 'c1');
                cb.onDone({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: tool, arguments: '{}' } }] });
                return;
            }
            cb.onChunk?.('done');
            cb.onDone({ role: 'assistant', content: 'done' });
        },
    };
}

function setup(tool: ToolDefinition, extra: Record<string, unknown> = {}) {
    const audit: AuditEvent[] = [];
    const engine = createBaseEngine({
        requireAgentIdentity: false,
        providers: { mock: calling(tool.name) }, defaultProvider: 'mock',
        agents: [{ ...testAgent, allowedTools: [tool.name] }], defaultAgent: testAgent.id, tools: [tool],
        transport: createMockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
        audit: { write: (e) => { audit.push(e); } },
        ...extra,
    });
    return { engine, audit };
}

function counted(facts: { readOnly?: boolean; destructive?: boolean }) {
    const state = { runs: 0 };
    const tool = defineTool({ name: 'act', description: 'does something', ...facts, input: z.object({}), execute: async () => { state.runs++; return 'did it'; } });
    return { tool, state };
}

describe('createBaseEngine — with nobody to ask, a tool that may change something is refused', () => {
    it.each([
        ['destructive', { destructive: true }],
        ['declaring nothing', {}],
        ['readOnly: false', { readOnly: false }],
    ])('a tool %s does not run, and the audit says why', async (_label, facts) => {
        const { tool, state } = counted(facts);
        const { engine, audit } = setup(tool);
        const result = await engine.run('do it');

        expect(state.runs).toBe(0);
        expect(result.toolCalls).toEqual([expect.objectContaining({ name: 'act', success: false })]);
        expect(result.toolCalls[0].preview).toContain('nobody can be asked');
        const event = audit.find(e => e.tool === 'act');
        expect(event).toMatchObject({ decision: 'deny' });
        expect(event?.reason).toContain('give the engine a policy or an approver, or set allowUngovernedTools: true');
    });

    it('a readOnly tool still runs', async () => {
        const { tool, state } = counted({ readOnly: true });
        const { engine } = setup(tool);
        await engine.run('look');
        expect(state.runs).toBe(1);
    });

    it('allowUngovernedTools: true lets it run unasked, as before', async () => {
        const { tool, state } = counted({ destructive: true });
        const { engine } = setup(tool, { allowUngovernedTools: true });
        const result = await engine.run('do it');
        expect(state.runs).toBe(1);
        expect(result.toolCalls[0].success).toBe(true);
    });

    it('with an approver, the tool is asked about, not refused', async () => {
        const { tool, state } = counted({ destructive: true });
        let asked = 0;
        const { engine } = setup(tool, {
            approver: { ref: { kind: 'human', id: 'ana' }, request: async () => { asked++; return { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() }; } },
        });
        await engine.run('do it');
        expect(asked).toBe(1);
        expect(state.runs).toBe(1);
    });
});

describe('the tools core gives an agent declare what they do', () => {
    it('the memory tools that only read declare readOnly; the ones that write do not (with nobody to ask they are refused)', async () => {
        const { createMemorySystem } = await import('../../agent-memory/MemorySystem');
        const memory = createMemorySystem({ episodic: { provider: 'in-memory' }, semantic: { provider: 'in-memory' }, procedural: { provider: 'in-memory' } });
        const facts = Object.fromEntries(memory.getTools().map(t => [t.name, t.readOnly === true]));
        expect(facts).toEqual({
            memory_remember: false, memory_recall: true, memory_save_knowledge: false, memory_search_knowledge: true, memory_learn_pattern: false,
        });
    });
});

describe('tool_search, built per agent, counts as the read it declares', () => {
    it('with nobody to ask and no opt-in, an agent with deferred tools can search and run a read it finds', async () => {
        let runs = 0;
        const find = defineTool({ name: 'crm_find_deal', description: 'finds a deal in the CRM', readOnly: true, input: z.object({}), execute: async () => { runs++; return 'deal D-1'; } });
        let i = 0;
        const provider: LLMProvider = {
            async chat(_m, _t, cb) {
                const step = i++;
                const call = (name: string, args: string, id: string) => {
                    cb.onToolCall?.(name, args, id);
                    cb.onDone({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: args } }] });
                };
                if (step === 0) return call('tool_search', JSON.stringify({ query: 'crm deal' }), 's1');
                if (step === 1) return call('crm_find_deal', '{}', 'f1');
                cb.onChunk?.('done'); cb.onDone({ role: 'assistant', content: 'done' });
            },
        };
        const engine = createBaseEngine({
            requireAgentIdentity: false,
            providers: { mock: provider }, defaultProvider: 'mock',
            agents: [{ ...testAgent, allowedTools: ['crm_find_deal'], deferTools: ['crm_*'] }], defaultAgent: testAgent.id, tools: [find],
            transport: createMockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
        });
        const result = await engine.run('find the deal');
        expect(result.toolCalls.map(c => `${c.name}:${c.success}`)).toEqual(['tool_search:true', 'crm_find_deal:true']);
        expect(runs).toBe(1);
    });
});

describe('a raw ToolDefinition that says both readOnly and destructive', () => {
    it('counts as destructive: with nobody to ask it is refused', async () => {
        let runs = 0;
        const tool: ToolDefinition = { name: 'act', description: 'x', readOnly: true, destructive: true, parameters: { type: 'object', properties: {} }, execute: async () => { runs++; return 'ok'; } };
        const { engine } = setup(tool);
        await engine.run('do it');
        expect(runs).toBe(0);
    });
});
