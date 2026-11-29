/**
 * SPEC-0047 F1b: what a policy set aside before a call is settled exactly once, by whoever runs the call, with how it ended. `not_started`
 * releases (it never began); anything else counts. The engine, the MCP tool server and the steps of a flow, and the composition of
 * policies, which hands the outcome to every decision, the losing ones too. Calls that only decide (a listing, a check of an approver) pass
 * `preview` and are settled as `not_started`.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBaseEngine } from '../../engine/createBaseEngine';
import { MemoryAuditSink } from '../audit';
import { MemoryApprovalStore } from '../approval-store';
import { combineDecisions } from '../policy';
import { createToolServer } from '../../mcp/tool-server';
import { defineTool, z } from '../../tools/defineTool';
import { runFlow } from '../../flow/run';
import { FlowDefinitionSchema } from '../../flow/types';
import { createMockTransport, createScriptedProvider, testAgent, type Turn } from '../../__tests__/helpers';
import type { Approver, PolicyDecision, SettleOutcome, ToolCall, ToolPolicy } from '../types';
import type { ExecutionContext, ToolDefinition } from '../../types';

/** A policy that answers `decision` and records every settle it gets, and every call it was asked about. */
function recorder(decision: (call: ToolCall) => Omit<PolicyDecision, 'settle'> = () => ({ effect: 'allow' })) {
    const settled: SettleOutcome[] = [];
    const calls: ToolCall[] = [];
    const policy: ToolPolicy = { decide: (_p, call) => { calls.push(call); return { ...decision(call), settle: o => { settled.push(o); } } as PolicyDecision; } };
    return { policy, settled, calls };
}

const call = (name: string, args: Record<string, unknown> = {}, id = 'c1'): Turn => ({ tool_calls: [{ id, name, args }] });
const done: Turn = { content: 'done' };

function engineWith(tools: ToolDefinition[], script: Turn[], extra: Record<string, unknown>) {
    const { transport } = createMockTransport();
    const audit = new MemoryAuditSink();
    const engine = createBaseEngine({
        requireAgentIdentity: false, providers: { mock: createScriptedProvider(script) }, defaultProvider: 'mock',
        agents: [{ ...testAgent, allowedTools: tools.map(t => t.name), delegatesTo: [] }], defaultAgent: testAgent.id,
        tools, transport, workingDir: process.cwd(), audit, ...extra,
    } as never);
    return { engine, audit };
}

const seenCtx: ExecutionContext[] = [];
const ok: ToolDefinition = { name: 'pay', description: 'pay', parameters: { type: 'object' }, destructive: true, execute: async (_a, ctx) => { seenCtx.push(ctx); return 'paid'; } };
const failing: ToolDefinition = { name: 'pay', description: 'pay', parameters: { type: 'object' }, destructive: true, execute: async () => { throw new Error('the bank said no'); } };
const slow: ToolDefinition = { name: 'pay', description: 'pay', parameters: { type: 'object' }, destructive: true, timeoutMs: 20, execute: () => new Promise(r => setTimeout(() => r('late'), 500)) };
beforeEach(() => { seenCtx.length = 0; });

describe('combineDecisions hands the outcome to every decision', () => {
    it('the losing ones too: a mandate that allowed and reserved, another policy that denied', async () => {
        const got: string[] = [];
        const d = combineDecisions([
            { effect: 'allow', settle: o => { got.push(`a:${o}`); } },
            { effect: 'deny', reason: 'no', settle: o => { got.push(`b:${o}`); } },
            { effect: 'ask', reason: 'why' },
        ]);
        expect(d.effect).toBe('deny');
        await d.settle!('not_started');
        expect(got).toEqual(['a:not_started', 'b:not_started']);
    });
    it('every hook runs even when one throws; the first error is thrown after', async () => {
        const got: string[] = [];
        const d = combineDecisions([
            { effect: 'allow', settle: () => { throw new Error('store down'); } },
            { effect: 'allow', settle: o => { got.push(o); } },
        ]);
        await expect(Promise.resolve(d.settle!('ok'))).rejects.toThrow('store down');
        expect(got).toEqual(['ok']);
    });
    it('no hook, no settle', () => {
        expect('settle' in combineDecisions([{ effect: 'allow' }, { effect: 'deny', reason: 'x' }])).toBe(false);
    });
});

describe('the engine settles once, with how the call ended', () => {
    it('a call that ran: ok; the policy saw the idempotency key the tool got', async () => {
        const r = recorder();
        const { engine } = engineWith([ok], [call('pay', { amount: 1 }), done], { policy: r.policy });
        await engine.run('pay');
        expect(r.settled).toEqual(['ok']);
        expect(r.calls[0].idempotencyKey).toBeDefined();
        expect(r.calls[0].idempotencyKey).toBe(seenCtx[0].idempotencyKey);
    });

    it('a tool that throws: error (it may have had an effect, so it counts)', async () => {
        const r = recorder();
        const { engine } = engineWith([failing], [call('pay'), done], { policy: r.policy });
        await engine.run('pay');
        expect(r.settled).toEqual(['error']);
    });

    it('a tool past its time limit: timeout', async () => {
        const r = recorder();
        const { engine } = engineWith([slow], [call('pay'), done], { policy: r.policy });
        await engine.run('pay');
        expect(r.settled).toEqual(['timeout']);
    });

    it('allowed by one policy, denied by another: the one that allowed gets not_started', async () => {
        const allowing = recorder();
        const denying: ToolPolicy = { decide: () => ({ effect: 'deny', reason: 'not today' }) };
        const { engine } = engineWith([ok], [call('pay'), done], { policy: [allowing.policy, denying] });
        await engine.run('pay');
        expect(seenCtx).toHaveLength(0);
        expect(allowing.settled).toEqual(['not_started']);
    });

    it('an ask left pending in the store: not_started; the approved run later settles again, with its own outcome', async () => {
        const r = recorder(() => ({ effect: 'ask', reason: 'a person decides' }));
        const approvals = new MemoryApprovalStore();
        const { engine } = engineWith([ok], [call('pay'), done], { policy: r.policy, approvals });
        await engine.run('pay');
        expect(r.settled).toEqual(['not_started']);
        const [pending] = await approvals.list({ status: 'pending' });
        await approvals.resolve(pending.id, { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() });
        await engine.runApproved(pending.id);
        expect(r.settled).toEqual(['not_started', 'ok']);
    });

    it('an ask a person approves at once: the call runs and the ask is settled ok', async () => {
        const r = recorder(() => ({ effect: 'ask', reason: 'a person decides' }));
        const approver: Approver = { ref: { kind: 'human', id: 'ana' }, request: async () => ({ decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() }) };
        const { engine } = engineWith([ok], [call('pay'), done], { policy: r.policy, approver });
        await engine.run('pay');
        expect(r.settled).toEqual(['ok']);
    });

    it('a settle that fails does not break the call: the result stands and the audit says so', async () => {
        const policy: ToolPolicy = { decide: () => ({ effect: 'allow', settle: () => { throw new Error('usage store down'); } }) };
        const { engine, audit } = engineWith([ok], [call('pay'), done], { policy });
        await engine.run('pay');
        expect(seenCtx).toHaveLength(1);
        const event = audit.events.find(e => e.tool === 'pay')!;
        expect(event).toMatchObject({ decision: 'allow', outcome: 'ok', settleError: 'usage store down' });
    });

    it('tool_search only lists: the policies see preview, and are settled not_started', async () => {
        const r = recorder();
        const deferred: ToolDefinition = { ...ok, defer: true };
        const { engine } = engineWith([deferred], [call('tool_search', { query: 'pay' }), done], { policy: r.policy });
        await engine.run('find it');
        // The call of tool_search itself is governed like any call (it ran: ok); the tools it only listed were a preview.
        const listed = r.calls.filter(c => c.tool.name === 'pay');
        expect(listed.length).toBeGreaterThan(0);
        expect(listed.every(c => c.preview === true)).toBe(true);
        expect(r.settled.filter(o => o === 'not_started')).toHaveLength(listed.length);
        expect(seenCtx).toHaveLength(0);
    });
});

describe('the MCP tool server settles once', () => {
    const pay = defineTool({ name: 'pay', description: '', destructive: true, input: z.object({ amount: z.number() }), execute: async () => 'paid' });
    const broken = defineTool({ name: 'broken', description: '', destructive: true, input: z.object({}), execute: async () => { throw new Error('down'); } });
    async function connect(policy: ToolPolicy | ToolPolicy[], approver?: Approver) {
        const server = createToolServer({ requireAgentIdentity: false, name: 's', tools: [pay, broken], policy, ...(approver ? { approver } : {}) } as never);
        const [c, s] = InMemoryTransport.createLinkedPair();
        await server.connect(s);
        const client = new Client({ name: 'c', version: '0' });
        await client.connect(c);
        return { client, close: async () => { await client.close(); await server.close(); } };
    }

    it('ok when it ran, error when the tool failed, not_started when another policy denied; each request its own key', async () => {
        const r = recorder();
        const { client, close } = await connect(r.policy);
        try {
            await client.callTool({ name: 'pay', arguments: { amount: 1 } });
            await client.callTool({ name: 'pay', arguments: { amount: 1 } });
            await client.callTool({ name: 'broken', arguments: {} });
        } finally { await close(); }
        expect(r.settled).toEqual(['ok', 'ok', 'error']);
        expect(new Set(r.calls.map(c => c.idempotencyKey)).size).toBe(3);   // two identical payments are two calls

        const allowing = recorder();
        const denied = await connect([allowing.policy, { decide: () => ({ effect: 'deny', reason: 'no' }) }]);
        try { await denied.client.callTool({ name: 'pay', arguments: { amount: 1 } }); } finally { await denied.close(); }
        expect(allowing.settled).toEqual(['not_started']);
    });

    it('the check of whether an agent approver could act is a preview, settled not_started', async () => {
        const r = recorder(c => (c.preview ? { effect: 'allow' } : { effect: 'ask', reason: 'a person or an agent' }));
        const approver: Approver = { ref: { kind: 'agent', id: 'boss' }, request: async () => ({ decision: 'approve', by: { kind: 'agent', id: 'boss' }, at: new Date().toISOString() }) };
        const { client, close } = await connect(r.policy, approver);
        try { await client.callTool({ name: 'pay', arguments: { amount: 1 } }); } finally { await close(); }
        const previews = r.calls.filter(c => c.preview);
        expect(previews.length).toBeGreaterThan(0);
        expect(r.settled.filter(o => o === 'not_started').length).toBeGreaterThanOrEqual(previews.length);
    });
});

describe('the steps of a flow settle with the step', () => {
    const step = { id: 'pay', agent: 'x', prompt: 'p', kind: 'tool', tool: { name: 'pay', args: { amount: 5 } } };
    const flow = (s = step) => FlowDefinitionSchema.parse({ flow: 'f', trigger: { type: 'manual' }, steps: [s] });

    it('a tool step the policy allows: settled with how the step ended, keyed by runId:stepId:attempt', async () => {
        const r = recorder();
        const store = new MemoryApprovalStore();
        const res = await runFlow(flow(), { runId: 'r1', executor: { run: async () => ({ content: 'paid' }) }, approvals: { store, policy: r.policy } });
        expect(res.status).toBe('completed');
        expect(r.settled).toEqual(['ok']);
        expect(r.calls[0].idempotencyKey).toBe('r1:pay:1');

        const r2 = recorder();
        await runFlow(flow(), { runId: 'r2', executor: { run: async () => { throw new Error('bank down'); } }, approvals: { store, policy: r2.policy } });
        expect(r2.settled).toEqual(['error']);
    });

    it('a step whose approval is left pending, or denied: not_started', async () => {
        const store = new MemoryApprovalStore();
        const asking = recorder(() => ({ effect: 'ask', reason: 'a person' }));
        const res = await runFlow(flow(), { runId: 'r3', executor: { run: async () => ({ content: 'paid' }) }, approvals: { store, policy: asking.policy } });
        expect(res.status).toBe('awaiting_approval');
        expect(asking.settled).toEqual(['not_started']);
        const denying = recorder(() => ({ effect: 'deny', reason: 'no' }));
        await runFlow(flow(), { runId: 'r4', executor: { run: async () => ({ content: 'paid' }) }, approvals: { store, policy: denying.policy } });
        expect(denying.settled).toEqual(['not_started']);
    });

    it('a review after the step: it already ran, so it is settled ok whatever the review says', async () => {
        const store = new MemoryApprovalStore();
        const asking = recorder(() => ({ effect: 'ask', reason: 'review it' }));
        const agentStep = flow({ id: 'draft', agent: 'x', prompt: 'write' } as never);
        await runFlow(agentStep, { runId: 'r5', executor: { run: async () => ({ content: 'text' }) }, approvals: { store, policy: asking.policy, when: 'after' } });
        expect(asking.settled).toEqual(['ok']);
    });
});
