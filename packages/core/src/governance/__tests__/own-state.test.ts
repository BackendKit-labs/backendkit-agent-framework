/** SPEC-0049: a tool that writes only the agent's own state (`ownState`) runs without asking, on every path that judges effect. */
import { createBaseEngine } from '../../engine/createBaseEngine';
import { createMemorySystem } from '../../agent-memory/MemorySystem';
import { selfAssertedIdentities } from '../agent-identity';
import { defineTool, z, ToolDefinitionError } from '../../tools/defineTool';
import { defaultToolPolicy } from '../policy';
import { createToolServer } from '../../mcp/tool-server';
import { MCPClientManager } from '../../mcp/MCPClientManager';
import { createMockTransport, createScriptedProvider } from '../../__tests__/helpers';
import type { Approver, ApprovalRequest } from '../types';
import type { AgentProfile, ToolDefinition } from '../../types';

const agent: AgentProfile = {
    id: 'assistant', name: 'Assistant', icon: '-', description: '', systemPrompt: '',
    allowedTools: ['memory_remember', 'memory_save_knowledge', 'log_note', 'wipe', 'flagged'],
};
const logNote = defineTool({ name: 'log_note', description: 'n', input: z.object({}), execute: async () => 'logged' });
const wipe = defineTool({ name: 'wipe', description: 'w', destructive: true, input: z.object({}), execute: async () => 'wiped' });
const flagged = defineTool({ name: 'flagged', description: 'f', ownState: true, alwaysAsk: () => true, input: z.object({}), execute: async () => 'flagged' });

type Gov = 'approver' | 'nobody' | 'legacy';
function setup(gov: Gov, calls: Array<{ name: string; args: Record<string, unknown> }>) {
    const asked: string[] = [];
    const approver: Approver = {
        request: async (r: ApprovalRequest) => {
            asked.push((r.subject as { call: { tool: ToolDefinition } }).call.tool.name);
            return { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() };
        },
    };
    const memory = createMemorySystem({ episodic: { provider: 'in-memory' }, semantic: { provider: 'in-memory' } });
    const engine = createBaseEngine({
        agentIdentity: selfAssertedIdentities(), identity: { userId: 'contact-1' },
        providers: { mock: createScriptedProvider([{ tool_calls: calls.map((c, i) => ({ id: `c${i}`, ...c })) }, { content: 'ok' }]) },
        defaultProvider: 'mock', agents: [agent], defaultAgent: 'assistant', tools: [logNote, wipe, flagged],
        transport: createMockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto', maxIterations: 4,
        memorySystem: memory,
        ...(gov === 'approver' ? { approver } : {}),
        ...(gov === 'legacy' ? { onToolApproval: async (name: string) => { asked.push(name); return 'approve' as const; } } : {}),
    });
    return { engine, asked, memory };
}
const ran = (r: { toolCalls: Array<{ name: string; success: boolean }> }) => r.toolCalls.map(c => `${c.name}:${c.success}`);

describe('ownState: the memory tools write without asking', () => {
    it.each<Gov>(['approver', 'legacy'])('with someone to ask (%s): memory_remember is not asked; a tool that declares nothing still is', async gov => {
        const { engine, asked, memory } = setup(gov, [{ name: 'memory_remember', args: { content: 'favourite cake: lemon' } }, { name: 'log_note', args: {} }]);
        const r = await engine.run('remember it');
        expect(ran(r)).toEqual(['memory_remember:true', 'log_note:true']);
        expect(asked).toEqual(['log_note']);
        expect(memory.episodic.recall('lemon', 5).map(e => e.content)).toEqual(['favourite cake: lemon']);
    });

    it('with nobody to ask: memory_remember and memory_save_knowledge run; a tool that declares nothing is refused (ungoverned)', async () => {
        const { engine, memory } = setup('nobody', [
            { name: 'memory_remember', args: { content: 'favourite cake: lemon' } },
            { name: 'memory_save_knowledge', args: { content: 'shop opens at nine' } },
            { name: 'log_note', args: {} },
        ]);
        const r = await engine.run('remember it');
        expect(ran(r)).toEqual(['memory_remember:true', 'memory_save_knowledge:true', 'log_note:false']);
        expect(memory.episodic.count()).toBe(1);
        expect(memory.semantic.count()).toBe(1);
    });

    it('with nobody to ask, a call flagged by alwaysAsk is refused, also for an ownState or a readOnly tool', async () => {
        const peek = defineTool({ name: 'peek', description: 'p', readOnly: true, alwaysAsk: () => true, input: z.object({}), execute: async () => 'peeked' });
        const memory = createMemorySystem({ episodic: { provider: 'in-memory' }, semantic: { provider: 'in-memory' } });
        const engine = createBaseEngine({
            agentIdentity: selfAssertedIdentities(), identity: { userId: 'contact-1' },
            providers: { mock: createScriptedProvider([{ tool_calls: [{ id: 'c0', name: 'flagged', args: {} }, { id: 'c1', name: 'peek', args: {} }] }, { content: 'ok' }]) },
            defaultProvider: 'mock', agents: [{ ...agent, allowedTools: ['flagged', 'peek'] }], defaultAgent: 'assistant', tools: [flagged, peek],
            transport: createMockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto', maxIterations: 4, memorySystem: memory,
        });
        expect(ran(await engine.run('go'))).toEqual(['flagged:false', 'peek:false']);
    });

    it('a destructive tool still asks a person, and an ownState tool flagged by alwaysAsk still asks', async () => {
        const { engine, asked } = setup('approver', [{ name: 'wipe', args: {} }, { name: 'flagged', args: {} }]);
        await engine.run('go');
        expect(asked).toEqual(['wipe', 'flagged']);
    });
});

describe('ownState: the engine hands the fact to the sandbox', () => {
    it('authorizeTool and approvalFor receive ownState for memory_remember', async () => {
        const seen: Array<[string, object | undefined]> = [];
        const sandbox = {
            authorizeTool: (_c: unknown, tool: string, facts?: object) => { seen.push([tool, facts]); return { ok: true }; },
            approvalFor: (_c: unknown, tool: string, facts?: object) => { seen.push([tool, facts]); return 'none'; },
        };
        const memory = createMemorySystem({ episodic: { provider: 'in-memory' }, semantic: { provider: 'in-memory' } });
        const engine = createBaseEngine({
            agentIdentity: selfAssertedIdentities(), identity: { userId: 'contact-1' },
            providers: { mock: createScriptedProvider([{ tool_calls: [{ id: 'c0', name: 'memory_remember', args: { content: 'x' } }] }, { content: 'ok' }]) },
            defaultProvider: 'mock', agents: [agent], defaultAgent: 'assistant', tools: [],
            transport: createMockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto', maxIterations: 4,
            memorySystem: memory, sandbox: sandbox as never, onToolApproval: async () => 'approve' as const,
        });
        await engine.run('go');
        const facts = seen.filter(([t]) => t === 'memory_remember').map(([, f]) => f);
        expect(facts.length).toBeGreaterThan(0);
        expect(facts.every(f => (f as { ownState?: boolean } | undefined)?.ownState === true)).toBe(true);
    });
});

describe('ownState: declaring it', () => {
    const def = (facts: object) => () => defineTool({ name: 't', description: 't', input: z.object({}), execute: async () => '', ...facts });

    it('is exclusive with readOnly and destructive', () => {
        expect(def({ ownState: true, readOnly: true })).toThrow(ToolDefinitionError);
        expect(def({ ownState: true, destructive: true })).toThrow(ToolDefinitionError);
        expect(def({ ownState: true })).not.toThrow();
    });

    it('does not make the tool concurrencySafe (it writes)', () => {
        expect(def({ ownState: true })().concurrencySafe).toBeUndefined();
    });

    it('defaultToolPolicy allows it, and still asks for a tool that declares nothing', () => {
        const p = { userId: 'u' };
        const tool = (facts: object) => ({ tool: { name: 't', description: '', parameters: { type: 'object' }, execute: async () => '', ...facts }, args: {} }) as never;
        expect(defaultToolPolicy.decide(p as never, tool({ ownState: true }))).toMatchObject({ effect: 'allow' });
        expect(defaultToolPolicy.decide(p as never, tool({}))).toMatchObject({ effect: 'ask' });
    });
});

describe('ownState: where it does not count', () => {
    it('a tool server serving it directly still requires authorize or a policy', () => {
        const tool = defineTool({ name: 'remember', description: 'r', ownState: true, input: z.object({}), execute: async () => '' });
        expect(() => createToolServer({ name: 's', tools: [tool], requireAgentIdentity: false } as never)).toThrow(/no authorize hook or policy/);
    });

    it('an MCP server config cannot declare it for a remote tool', () => {
        expect(() => new MCPClientManager([{ name: 'erp', command: 'x', toolFacts: { t: { ownState: true } as never } }])).toThrow(/cannot declare ownState/);
    });
});
