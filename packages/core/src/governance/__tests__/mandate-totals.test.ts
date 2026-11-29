/**
 * SPEC-0047 F1c: a mandate says "up to N in total" on any measure, and how many times it may be used, and the policy holds it through a real
 * engine: reserve before the call, count after (a failure too), release when it never started, an approved call beyond the mandate counts,
 * listings reserve nothing, and two engines over one file never pass the total together.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBaseEngine } from '../../engine/createBaseEngine';
import { MemoryAuditSink } from '../audit';
import { mandateMeasures, mandatePolicy, type Mandate, type MandatePolicyOptions } from '../mandate';
import { FileUsageStore, MemoryUsageStore, type UsageStore } from '../usage';
import { createMockTransport, createScriptedProvider, testAgent, type Turn } from '../../__tests__/helpers';
import type { Approver, ToolPolicy } from '../types';
import type { ToolDefinition } from '../../types';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const base: Mandate = { id: 'm-1', issuer: 'bank', subject: 'carlos', agent: testAgent.id, actions: ['pay'] };
const mandate = (limits: Mandate['limits'], over: Partial<Mandate> = {}): Mandate => ({ ...base, limits, ...over });
const measureOf = { amount: (a: Record<string, unknown>) => (typeof a.amount === 'number' ? { value: a.amount, unit: 'EUR' } : undefined) };

function engine(m: Mandate, script: Turn[], opts: { usage?: UsageStore; extra?: Partial<MandatePolicyOptions>; policies?: ToolPolicy[]; approver?: Approver; tool?: Partial<ToolDefinition> } = {}) {
    const ran: unknown[] = [];
    const pay: ToolDefinition = { name: 'pay', description: 'pay', parameters: { type: 'object' }, destructive: true, execute: async (a) => { ran.push(a); return 'paid'; }, ...opts.tool };
    const audit = new MemoryAuditSink();
    const policy = mandatePolicy({ verifier: { verify: async () => ({ ok: true, mandate: m }) }, measureOf, ...(opts.usage ? { usage: opts.usage } : {}), ...opts.extra });
    const { transport } = createMockTransport();
    const e = createBaseEngine({
        requireAgentIdentity: false, providers: { mock: createScriptedProvider(script) }, defaultProvider: 'mock',
        agents: [{ ...testAgent, allowedTools: ['pay'], delegatesTo: [] }], defaultAgent: testAgent.id,
        tools: [pay], transport, workingDir: process.cwd(), audit, identity: { userId: 'carlos' },
        policy: [policy, ...(opts.policies ?? [])], ...(opts.approver ? { approver: opts.approver } : {}),
    } as never);
    return { run: (msg = 'pay') => e.run(msg), ran, audit };
}
const pays = (...amounts: number[]): Turn[] => [...amounts.map((amount, i) => ({ tool_calls: [{ id: `c${i}`, name: 'pay', args: { amount, n: i } }] })), { content: 'done' }];

describe('a total on a measure', () => {
    it('40 + 40 fit in a total of 100; the third 40 does not run, and the audit says what is used', async () => {
        const usage = new MemoryUsageStore();
        const { run, ran, audit } = engine(mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] }), pays(40, 40, 40), { usage });
        await run();
        expect(ran).toHaveLength(2);
        const events = audit.events.filter(e => e.tool === 'pay');
        expect(events[1].mandate?.usage).toEqual({ measures: [{ name: 'amount', used: 80, total: 100 }] });
        expect(events[2].decision).not.toBe('allow');
        expect(events[2].reason).toMatch(/the mandate allows 100 amount in total, 80 used, this call needs 40/);
        expect(await usage.pending('m-1')).toEqual([]);   // every reservation was settled
    });

    it('a max per operation and a total at once: both hold', async () => {
        const usage = new MemoryUsageStore();
        const { run, ran } = engine(mandate({ measures: [{ name: 'amount', max: 50, total: 100, unit: 'EUR' }] }), pays(60, 50, 50, 10), { usage });
        await run();
        expect(ran.map(a => (a as { amount: number }).amount)).toEqual([50, 50]);   // 60 is above the max; the last 10 is beyond the total
    });

    it('a call that fails after starting counts (it may have had an effect)', async () => {
        const usage = new MemoryUsageStore();
        const m = mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] });
        await engine(m, pays(70), { usage, tool: { execute: async () => { throw new Error('timeout at the bank'); } } }).run();
        const second = engine(m, pays(40), { usage });
        await second.run();
        expect(second.ran).toHaveLength(0);
    });

    it('a call another policy denies never started: its reservation is released', async () => {
        const usage = new MemoryUsageStore();
        const m = mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] });
        await engine(m, pays(100), { usage, policies: [{ decide: () => ({ effect: 'deny', reason: 'not today' }) }] }).run();
        const after = engine(m, pays(100), { usage });
        await after.run();
        expect(after.ran).toHaveLength(1);
    });

    it('the same call twice in one run has the key the tool gets: counted once, as the tool dedupes it; another call counts again', async () => {
        const usage = new MemoryUsageStore();
        const same: Turn[] = [{ tool_calls: [{ id: 'a', name: 'pay', args: { amount: 30 } }] }, { tool_calls: [{ id: 'b', name: 'pay', args: { amount: 30 } }] }, { tool_calls: [{ id: 'c', name: 'pay', args: { amount: 30, memo: 'x' } }] }, { content: 'done' }];
        const { run, audit } = engine(mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] }), same, { usage });
        await run();
        const used = audit.events.filter(e => e.tool === 'pay').map(e => e.mandate?.usage?.measures[0].used);
        expect(used).toEqual([30, 30, 60]);
    });

    it('a window: what falls out of it is free again', async () => {
        const usage = new MemoryUsageStore();
        let clock = new Date('2026-01-01T10:00:00Z');
        const m = mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR', window: { seconds: 3600 } }] });
        const extra = { now: () => clock };
        await engine(m, pays(100), { usage, extra }).run();
        const blocked = engine(m, pays(1), { usage, extra });
        await blocked.run();
        expect(blocked.ran).toHaveLength(0);
        clock = new Date('2026-01-01T11:01:00Z');   // the end of its minute plus the hour
        const later = engine(m, pays(100), { usage, extra });
        await later.run();
        expect(later.ran).toHaveLength(1);
    });
});

describe('uses', () => {
    it('a mandate of 2 uses: the third call does not run', async () => {
        const usage = new MemoryUsageStore();
        const { run, ran, audit } = engine(mandate({ uses: { total: 2 } }), pays(1, 1, 1), { usage });
        await run();
        expect(ran).toHaveLength(2);
        expect(audit.events.filter(e => e.tool === 'pay')[2].reason).toMatch(/the mandate allows 2 uses in total, 2 used/);
    });
});

describe('what a total needs, or it covers nothing', () => {
    it('without a usage store', async () => {
        const { run, ran, audit } = engine(mandate({ uses: { total: 5 } }), pays(1));
        await run();
        expect(ran).toHaveLength(0);
        expect(audit.events.find(e => e.tool === 'pay')!.reason).toMatch(/caps "uses" in total and this policy keeps no usage/);
    });

    it('a mandate not bound to an agent', async () => {
        const { run, ran, audit } = engine(mandate({ uses: { total: 5 } }, { agent: undefined }), pays(1), { usage: new MemoryUsageStore() });
        await run();
        expect(ran).toHaveLength(0);
        expect(audit.events.find(e => e.tool === 'pay')!.reason).toMatch(/not bound to an agent/);
    });

    it('a usage store that fails: the call is denied, not let through', async () => {
        const broken: UsageStore = { reserve: async () => { throw new Error('redis down'); }, settle: async () => undefined, pending: async () => [], release: async () => undefined };
        const { run, ran, audit } = engine(mandate({ uses: { total: 5 } }), pays(1), { usage: broken });
        await run();
        expect(ran).toHaveLength(0);
        expect(audit.events.find(e => e.tool === 'pay')).toMatchObject({ decision: 'deny', reason: expect.stringContaining('redis down') });
    });

    it.each([
        [{ measures: [{ name: 'amount' }] }, 'no cap'],
        [{ measures: [{ name: 'amount', total: -1 }] }, 'total'],
        [{ measures: [{ name: 'amount', max: 5, window: { seconds: 60 } }] }, 'window'],
        [{ measures: [{ name: 'amount', total: 5, window: { seconds: 0 } }] }, 'window'],
        [{ uses: { total: Number.NaN } }, 'uses'],
        [{ uses: { total: 3, window: { seconds: -5 } } }, 'uses'],
    ])('limits %j are not read: %s', (limits, what) => {
        const r = mandateMeasures({ limits } as never);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toContain(what);
    });
});

describe('a call beyond the mandate that a person approves counts (D10)', () => {
    it('150 against a total of 100: asked, approved, run, counted; the next call is out', async () => {
        const usage = new MemoryUsageStore();
        const approver: Approver = { ref: { kind: 'human', id: 'ana' }, request: async () => ({ decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() }) };
        const m = mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] });
        const first = engine(m, pays(150), { usage, approver });
        await first.run();
        expect(first.ran).toHaveLength(1);
        const next = engine(m, pays(1), { usage });
        await next.run();
        expect(next.ran).toHaveLength(0);
    });

    it('one a person rejects never ran: nothing is counted', async () => {
        const usage = new MemoryUsageStore();
        const approver: Approver = { ref: { kind: 'human', id: 'ana' }, request: async () => ({ decision: 'reject', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() }) };
        const m = mandate({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] });
        await engine(m, pays(150), { usage, approver }).run();
        const next = engine(m, pays(100), { usage });
        await next.run();
        expect(next.ran).toHaveLength(1);
    });
});

describe('only deciding reserves nothing', () => {
    it('tool_search lists the tool under a mandate with totals: no reservation is left pending, and the total is intact', async () => {
        const usage = new MemoryUsageStore();
        const reserve = jest.spyOn(usage, 'reserve');
        const m = mandate({ uses: { total: 1 } });
        const lister = engine(m, [{ tool_calls: [{ id: 's', name: 'tool_search', args: { query: 'pay' } }] }, { content: 'done' }], { usage, tool: { defer: true }, extra: { appliesTo: t => t.name === 'pay' } });
        await lister.run('find');
        expect(lister.audit.events.find(e => e.tool === 'tool_search')?.decision).toBe('allow');   // the listing did happen
        expect(reserve).not.toHaveBeenCalled();   // not even for a moment: a listing must not hold the budget of a real call
        expect(await usage.pending('m-1')).toEqual([]);
        const payer = engine(m, pays(1), { usage });
        await payer.run();
        expect(payer.ran).toHaveLength(1);
    });
});

describe('two engines over one usage file (two processes)', () => {
    it('three uses in total, three calls each at the same time: exactly three run', async () => {
        const d = mkdtempSync(join(tmpdir(), 'usage-e2e-')); dirs.push(d);
        const file = join(d, 'usage.json');
        const m = mandate({ uses: { total: 3 } });
        const a = engine(m, pays(1, 2, 3), { usage: new FileUsageStore(file) });
        const b = engine(m, pays(4, 5, 6), { usage: new FileUsageStore(file) });
        await Promise.all([a.run(), b.run()]);
        expect(a.ran.length + b.ran.length).toBe(3);
        expect(await new FileUsageStore(file).pending('m-1')).toEqual([]);
    }, 60_000);
});

describe('delegations (ask_agent) settle too (found by the independent verification of the first slice)', () => {
    function delegating(m: Mandate, usage: UsageStore, policies: ToolPolicy[] = []) {
        const { transport } = createMockTransport();
        const audit = new MemoryAuditSink();
        const script: Turn[] = [
            { tool_calls: [{ id: 'd1', name: 'ask_agent', args: { agent_id: 'helper', question: 'check the invoice' } }] },
            { content: 'the helper answers' },
            { content: 'done' },
        ];
        const e = createBaseEngine({
            requireAgentIdentity: false, providers: { mock: createScriptedProvider(script) }, defaultProvider: 'mock',
            agents: [{ ...testAgent, allowedTools: [], delegatesTo: ['helper'] }, { ...testAgent, id: 'helper', name: 'Helper', allowedTools: [], delegatesTo: [] }],
            defaultAgent: testAgent.id, tools: [], transport, workingDir: process.cwd(), audit, identity: { userId: 'carlos' },
            policy: [mandatePolicy({ verifier: { verify: async () => ({ ok: true, mandate: m }) }, usage }), ...policies],
        } as never);
        return { run: () => e.run('delegate'), audit };
    }
    const m = mandate({ uses: { total: 2 } }, { actions: ['ask_agent'] });

    it('an allowed delegation is counted, and nothing is left pending', async () => {
        const usage = new MemoryUsageStore();
        const { run, audit } = delegating(m, usage);
        await run();
        expect(audit.events.find(e => e.tool === 'ask_agent')).toMatchObject({ decision: 'allow', outcome: 'ok' });
        expect(await usage.pending('m-1')).toEqual([]);
        const r = await usage.reserve({ mandateId: 'm-1', key: 'probe', amounts: [], uses: { total: 2 } });
        expect(r.ok && r.usage.uses).toEqual({ used: 2, total: 2 });   // the delegation used 1, the probe 1
    });

    it('a delegation another policy denies is released: nothing pending, the total intact', async () => {
        const usage = new MemoryUsageStore();
        const { run, audit } = delegating(m, usage, [{ decide: () => ({ effect: 'deny', reason: 'another policy says no' }) }]);
        await run();
        expect(audit.events.find(e => e.tool === 'ask_agent')).toMatchObject({ decision: 'deny' });
        expect(await usage.pending('m-1')).toEqual([]);
        const r = await usage.reserve({ mandateId: 'm-1', key: 'probe', amounts: [], uses: { total: 2 } });
        expect(r.ok && r.usage.uses).toEqual({ used: 1, total: 2 });
    });
});

describe('every path that runs a delegation settles it (the gaps the second verification found)', () => {
    const helper = { ...testAgent, id: 'helper', name: 'Helper', allowedTools: [], delegatesTo: [] };
    const used = async (usage: UsageStore) => {
        const r = await usage.reserve({ mandateId: 'm-1', key: `probe-${Math.random()}`, amounts: [], uses: { total: 1000 }, beyond: true });
        if (!r.ok) return -1;
        await usage.settle(r.token, 'released');   // the probe leaves nothing behind
        return (r.usage.uses?.used ?? 0) - 1;   // minus the probe itself
    };
    const askOnly = (deny: string): ToolPolicy => ({ decide: (_p, c) => (c.tool.name === deny ? { effect: 'deny', reason: 'no delegations today' } : { effect: 'allow' }) });

    function build(m: Mandate, usage: UsageStore, script: Turn[], extra: Record<string, unknown> = {}, tools: ToolDefinition[] = [], policies: ToolPolicy[] = []) {
        const { transport } = createMockTransport();
        const audit = new MemoryAuditSink();
        const engine = createBaseEngine({
            requireAgentIdentity: false, providers: { mock: createScriptedProvider(script) }, defaultProvider: 'mock',
            agents: [{ ...testAgent, allowedTools: tools.map(t => t.name), delegatesTo: ['helper'] }, helper], defaultAgent: testAgent.id,
            tools, transport, workingDir: process.cwd(), audit, identity: { userId: 'carlos' },
            policy: [mandatePolicy({ verifier: { verify: async () => ({ ok: true, mandate: m }) }, usage }), ...policies], ...extra,
        } as never);
        return { engine, audit };
    }

    it('a tool that delegates (ctx.askAgent): counted when it runs, released when another policy denies it', async () => {
        const research: ToolDefinition = { name: 'research', description: 'r', parameters: { type: 'object' }, destructive: true, execute: async (_a, ctx) => ctx.askAgent!('helper', 'look it up') };
        const m = mandate({ uses: { total: 10 } }, { actions: ['research', 'ask_agent'] });
        const script: Turn[] = [{ tool_calls: [{ id: 't1', name: 'research', args: {} }] }, { content: 'found' }, { content: 'done' }];

        const allowed = new MemoryUsageStore();
        await build(m, allowed, script, {}, [research]).engine.run('go');
        expect(await allowed.pending('m-1')).toEqual([]);
        expect(await used(allowed)).toBe(2);   // the tool and its delegation

        const denied = new MemoryUsageStore();
        await build(m, denied, script, {}, [research], [askOnly('ask_agent')]).engine.run('go');
        expect(await denied.pending('m-1')).toEqual([]);
        expect(await used(denied)).toBe(1);    // only the tool: the denied delegation gave its use back
    });

    it('a delegation run from a stored approval (runApproved): released while it waits, counted once it runs', async () => {
        const { MemoryApprovalStore } = await import('../approval-store');
        const approvals = new MemoryApprovalStore();
        const usage = new MemoryUsageStore();
        const m = mandate({ uses: { total: 10 } }, { actions: ['ask_agent'] });
        const asks: ToolPolicy = { decide: (_p, c) => (c.tool.name === 'ask_agent' && !c.approved ? { effect: 'ask', reason: 'a person decides' } : { effect: 'allow' }) };
        const script: Turn[] = [{ tool_calls: [{ id: 'd1', name: 'ask_agent', args: { agent_id: 'helper', question: 'check it' } }] }, { content: 'done' }, { content: 'helper ok' }];
        const { engine } = build(m, usage, script, { approvals }, [], [asks]);
        await engine.run('delegate');
        expect(await usage.pending('m-1')).toEqual([]);
        expect(await used(usage)).toBe(0);
        const [pending] = await approvals.list({ status: 'pending' });
        await approvals.resolve(pending.id, { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() });
        await engine.runApproved(pending.id);
        expect(await usage.pending('m-1')).toEqual([]);
        expect(await used(usage)).toBe(1);
    });

    it('delegations in parallel whose run fails: they started, so each counts, and none is left pending', async () => {
        const usage = new MemoryUsageStore();
        const m = mandate({ uses: { total: 10 } }, { actions: ['ask_agent'] });
        const script: Turn[] = [{ tool_calls: [
            { id: 'd1', name: 'ask_agent', args: { agent_id: 'helper', question: 'one' } },
            { id: 'd2', name: 'ask_agent', args: { agent_id: 'helper', question: 'two' } },
        ] }, { content: 'done' }];
        const { engine } = build(m, usage, script);
        jest.spyOn((engine as unknown as { bus: { runParallel: () => Promise<unknown> } }).bus, 'runParallel').mockRejectedValue(new Error('bus down'));
        await engine.run('delegate').catch(() => undefined);
        expect(await usage.pending('m-1')).toEqual([]);
        expect(await used(usage)).toBe(2);
    });

    it('an authorization that throws halfway through a turn: the delegations already authorized are released', async () => {
        const usage = new MemoryUsageStore();
        const m = mandate({ uses: { total: 10 } }, { actions: ['ask_agent'] });
        const script: Turn[] = [{ tool_calls: [
            { id: 'd1', name: 'ask_agent', args: { agent_id: 'helper', question: 'one' } },
            { id: 'd2', name: 'ask_agent', args: { agent_id: 'helper', question: 'two' } },
        ] }, { content: 'done' }];
        const { engine } = build(m, usage, script);
        const target = engine as unknown as { authorizeDelegation: (...a: unknown[]) => Promise<unknown> };
        const real = target.authorizeDelegation.bind(engine);
        let n = 0;
        jest.spyOn(target, 'authorizeDelegation').mockImplementation(async (...a: unknown[]) => { if (n++ === 1) throw new Error('directory down'); return real(...a); });
        await engine.run('delegate').catch(() => undefined);
        expect(n).toBe(2);
        expect(await usage.pending('m-1')).toEqual([]);
        expect(await used(usage)).toBe(0);
    });
});
