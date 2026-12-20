import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { defineTool, z } from '../../tools/defineTool';
import { MemoryAuditSink } from '../../governance/audit';
import { hashArgs } from '../../shared/utils/canonical-json';
import type { Approver, ApproverRef, ToolPolicy } from '../../governance/types';
import type { ExecutionContext } from '../../types';
import { createToolServer, type ToolServerOptions } from '../tool-server';

const seen: ExecutionContext[] = [];
const balances = defineTool({
    name: 'balances', description: '', readOnly: true, input: z.object({ date: z.string() }),
    execute: async (_a, ctx) => { seen.push(ctx); return 'ok'; },
});
const pay = defineTool({
    name: 'pay', description: '', destructive: true, input: z.object({ amount: z.number() }),
    execute: async (_a, ctx) => { seen.push(ctx); return ctx.dryRun ? 'simulated' : 'paid'; },
});

async function connect(opts: ToolServerOptions) {
    const server = createToolServer({ requireAgentIdentity: false, ...opts });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(c);
    return { client, close: async () => { await client.close(); await server.close(); } };
}
const textOf = (r: unknown) => ((r as { content?: Array<{ text?: string }> }).content ?? []).map(x => x.text ?? '').join('');
const approverAs = (by: ApproverRef, decision: 'approve' | 'reject' = 'approve'): Approver => ({ ref: by, request: async () => ({ decision, by, at: new Date().toISOString() }) });

beforeEach(() => { seen.length = 0; });

describe('createToolServer — SPEC-0014 contracts (F4)', () => {
    it('a destructive tool may be gated by a policy instead of authorize', () => {
        expect(() => createToolServer({ name: 's', tools: [pay] })).toThrow(/no authorize hook or policy/);
        expect(() => createToolServer({ name: 's', tools: [pay], policy: { decide: () => ({ effect: 'allow' }) } })).not.toThrow();
    });

    it('policy deny refuses, and auditSink gets the engine AuditEvent with the principal and a hash', async () => {
        const sink = new MemoryAuditSink();
        const policy: ToolPolicy = { decide: (p, c) => c.tool.name === 'pay' ? { effect: 'deny', reason: `no payments for ${p.tenantId}` } : { effect: 'allow' } };
        const { client, close } = await connect({ name: 'treasury', tools: [balances, pay], policy, identity: { tenantId: 'acme' }, auditSink: sink });
        try {
            const denied = await client.callTool({ name: 'pay', arguments: { amount: 5 } });
            expect(denied.isError).toBe(true);
            expect(textOf(denied)).toContain('no payments for acme');
            expect(textOf(await client.callTool({ name: 'balances', arguments: { date: 'd' } }))).toBe('ok');
        } finally {
            await close();
        }
        expect(sink.events.map(e => [e.tool, e.decision, e.outcome, e.reason])).toEqual([
            ['pay', 'deny', undefined, 'no payments for acme'],
            ['balances', 'allow', 'ok', undefined],
        ]);
        expect(sink.events[0].principal).toEqual({ agentId: 'treasury', sessionId: 'mcp', chain: ['treasury'], tenantId: 'acme' });
        expect(sink.events[1].argsHash).toBe(hashArgs({ date: 'd' }));
        expect(seen[0].principal).toMatchObject({ agentId: 'treasury', tenantId: 'acme' });
    });

    it('ask goes to the approver; a person may approve a destructive call, an agent may not', async () => {
        const policy: ToolPolicy = { decide: (_p, c) => c.tool.destructive ? { effect: 'ask', reason: 'payment', accepts: ['human'] } : { effect: 'allow' } };

        const human = new MemoryAuditSink();
        const ok = await connect({ name: 't', tools: [pay], policy, approver: approverAs({ kind: 'human', id: 'ana' }), auditSink: human });
        try {
            expect(textOf(await ok.client.callTool({ name: 'pay', arguments: { amount: 1 } }))).toBe('paid');
        } finally { await ok.close(); }
        expect(human.events[0]).toMatchObject({ decision: 'allow', outcome: 'ok', approval: { by: { kind: 'human', id: 'ana' } } });

        const agent = new MemoryAuditSink();
        const no = await connect({ name: 't', tools: [pay], policy, approver: approverAs({ kind: 'agent', id: 'bot' }), auditSink: agent });
        try {
            const r = await no.client.callTool({ name: 'pay', arguments: { amount: 1 } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toMatch(/invalid approval: this action needs approval by human/);
        } finally { await no.close(); }
        expect(agent.events[0]).toMatchObject({ decision: 'deny' });
    });

    it('ask without an approver is refused', async () => {
        const { client, close } = await connect({ name: 't', tools: [balances], policy: { decide: () => ({ effect: 'ask', reason: 'four eyes' }) } });
        try {
            const r = await client.callTool({ name: 'balances', arguments: { date: 'd' } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toContain('needs approval (four eyes) and no approver is configured');
            expect(seen).toEqual([]);
        } finally { await close(); }
    });

    it('allow with dry_run runs the tool with ctx.dryRun; sandboxed without a sandbox is refused', async () => {
        const dry = await connect({ name: 't', tools: [pay], policy: { decide: () => ({ effect: 'allow', mode: 'dry_run' }) } });
        try {
            expect(textOf(await dry.client.callTool({ name: 'pay', arguments: { amount: 1 } }))).toBe('simulated');
        } finally { await dry.close(); }

        const boxed = await connect({ name: 't', tools: [pay], policy: { decide: () => ({ effect: 'allow', mode: 'sandboxed' }) } });
        try {
            const r = await boxed.client.callTool({ name: 'pay', arguments: { amount: 1 } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toContain('requires a sandbox');
        } finally { await boxed.close(); }
    });

    it('authorize still runs first, and the legacy audit hook keeps its format', async () => {
        const records: Array<{ outcome: string }> = [];
        const { client, close } = await connect({
            name: 't', tools: [balances], authorize: () => false, policy: { decide: () => ({ effect: 'allow' }) },
            audit: r => { records.push(r); },
        });
        try {
            expect((await client.callTool({ name: 'balances', arguments: { date: 'd' } })).isError).toBe(true);
        } finally { await close(); }
        expect(records).toEqual([expect.objectContaining({ outcome: 'denied', server: 't', tool: 'balances' })]);
    });
});

// A tool's alwaysAsk asks a person over MCP too, whatever authorize or a policy allows: the server never ran it (it ran unasked, even rejected).
describe('createToolServer — a tool\'s alwaysAsk asks a person', () => {
    const ran: Array<{ table: string; dryRun?: boolean }> = [];
    const deleteRows = defineTool({
        name: 'delete_rows', description: '', destructive: true, input: z.object({ table: z.string() }),
        alwaysAsk: a => a.table === 'customers',
        execute: async (a, ctx) => { ran.push({ table: a.table, ...(ctx.dryRun ? { dryRun: true } : {}) }); return ctx.dryRun ? 'simulated' : 'deleted'; },
    });
    const allowAll: ToolPolicy = { decide: () => ({ effect: 'allow' }) };
    const counting = (by: ApproverRef, decision: 'approve' | 'reject' = 'approve') => {
        const calls: string[] = [];
        const approver: Approver = { ref: by, request: async (r) => { calls.push(r.reason); return { decision, by, at: new Date().toISOString() }; } };
        return { approver, calls };
    };
    beforeEach(() => { ran.length = 0; });

    it('a policy allows, the call is flagged and the person rejects: the tool never runs and the audit says deny', async () => {
        const sink = new MemoryAuditSink();
        const { approver, calls } = counting({ kind: 'human', id: 'ana' }, 'reject');
        const { client, close } = await connect({ name: 'db', tools: [deleteRows], policy: allowAll, approver, auditSink: sink });
        try {
            const r = await client.callTool({ name: 'delete_rows', arguments: { table: 'customers' } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toContain('rejected by the approver');
        } finally { await close(); }
        expect(ran).toEqual([]);
        expect(calls).toEqual(['"delete_rows" is flagged by the tool as needing a person']);
        expect(sink.events.map(e => [e.decision, e.outcome])).toEqual([['deny', undefined]]);
    });

    it('only authorize gates the server: a flagged call with no approver is refused, with a person it runs and the audit has the approval', async () => {
        const none = await connect({ name: 'db', tools: [deleteRows], authorize: () => true });
        try {
            const r = await none.client.callTool({ name: 'delete_rows', arguments: { table: 'customers' } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toContain('no approver is configured');
        } finally { await none.close(); }
        expect(ran).toEqual([]);

        const sink = new MemoryAuditSink();
        const { approver } = counting({ kind: 'human', id: 'ana' });
        const ok = await connect({ name: 'db', tools: [deleteRows], authorize: () => true, approver, auditSink: sink });
        try {
            expect(textOf(await ok.client.callTool({ name: 'delete_rows', arguments: { table: 'customers' } }))).toBe('deleted');
        } finally { await ok.close(); }
        expect(ran).toEqual([{ table: 'customers' }]);
        expect(sink.events[0]).toMatchObject({ decision: 'allow', outcome: 'ok', reason: '"delete_rows" is flagged by the tool as needing a person', approval: { by: { kind: 'human', id: 'ana' } } });
    });

    it('a call the tool does not flag runs without asking anyone', async () => {
        const { approver, calls } = counting({ kind: 'human', id: 'ana' }, 'reject');
        const { client, close } = await connect({ name: 'db', tools: [deleteRows], policy: allowAll, approver });
        try {
            expect(textOf(await client.callTool({ name: 'delete_rows', arguments: { table: 'sessions' } }))).toBe('deleted');
        } finally { await close(); }
        expect(calls).toEqual([]);
        expect(ran).toEqual([{ table: 'sessions' }]);
    });

    it('only a person approves a flagged call: an agent approver is refused', async () => {
        const { approver } = counting({ kind: 'agent', id: 'bot' });
        const { client, close } = await connect({ name: 'db', tools: [deleteRows], policy: allowAll, approver });
        try {
            const r = await client.callTool({ name: 'delete_rows', arguments: { table: 'customers' } });
            expect(r.isError).toBe(true);
            expect(textOf(r)).toMatch(/invalid approval: this action needs approval by human/);
        } finally { await close(); }
        expect(ran).toEqual([]);
    });

    it('an alwaysAsk that throws asks (a check that cannot be made asks, ADR-0010)', async () => {
        const broken = { ...deleteRows, alwaysAsk: () => { throw new Error('boom'); } };
        const { approver, calls } = counting({ kind: 'human', id: 'ana' }, 'reject');
        const { client, close } = await connect({ name: 'db', tools: [broken], policy: allowAll, approver });
        try {
            expect((await client.callTool({ name: 'delete_rows', arguments: { table: 'sessions' } })).isError).toBe(true);
        } finally { await close(); }
        expect(calls).toHaveLength(1);
        expect(ran).toEqual([]);
    });

    it('a policy allows it as dry_run: approved, the flagged call stays a simulation', async () => {
        const { approver, calls } = counting({ kind: 'human', id: 'ana' });
        const { client, close } = await connect({ name: 'db', tools: [deleteRows], policy: { decide: () => ({ effect: 'allow', mode: 'dry_run' }) }, approver });
        try {
            expect(textOf(await client.callTool({ name: 'delete_rows', arguments: { table: 'customers' } }))).toBe('simulated');
        } finally { await close(); }
        expect(calls).toHaveLength(1);
        expect(ran).toEqual([{ table: 'customers', dryRun: true }]);
    });

    it('the server still refuses to start a tool that changes things with no authorize or policy, alwaysAsk or not', () => {
        expect(() => createToolServer({ name: 'db', tools: [deleteRows], approver: counting({ kind: 'human', id: 'ana' }).approver })).toThrow(/no authorize hook or policy/);
    });
});
