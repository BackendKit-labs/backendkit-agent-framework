/** The memory belongs to a subject the run declares, not to the engine (SPEC-0052 F1, ADR-0012). */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemorySystem, type MemorySystem } from '../MemorySystem';
import { noRetrieval } from '../retrieval';
import { createBaseEngine, type BaseEngineOptions } from '../../engine/createBaseEngine';
import { MemoryApprovalStore } from '../../governance/approval-store';
import { MemoryAuditSink } from '../../governance/audit';
import type { ToolPolicy } from '../../governance/types';
import type { AgentProfile, LLMProvider, ToolDefinition } from '../../types';
import { createMockTransport, createScriptedProvider, testAgent, type Turn } from '../../__tests__/helpers';

const MEMORY_TOOLS = ['memory_remember', 'memory_recall', 'memory_save_knowledge', 'memory_search_knowledge'];
const agent: AgentProfile = { ...testAgent, id: 'collector', allowedTools: [...MEMORY_TOOLS, 'note_in_memory'], delegatesTo: [] };

const remember = (content: string): Turn => ({ tool_calls: [{ id: 'r', name: 'memory_remember', args: { content, tags: [] } }] });
const recall = (query: string): Turn => ({ tool_calls: [{ id: 'q', name: 'memory_recall', args: { query, limit: 5 } }] });
const done: Turn = { content: 'done' };

function build(script: Turn[], memorySystem: BaseEngineOptions['memorySystem'], extra: Partial<BaseEngineOptions> = {}) {
    const systems: string[] = [];
    const scripted = createScriptedProvider(script);
    const provider = { async chat(messages, t, cb, ...rest) {
        const sys = messages.find(m => m.role === 'system');
        if (sys?.content) systems.push(sys.content as string);
        return scripted.chat(messages, t, cb, ...rest);
    } } as LLMProvider;
    const { transport, events } = createMockTransport();
    const audit = new MemoryAuditSink();
    const engine = createBaseEngine({ requireAgentIdentity: false,
        providers: { mock: provider }, defaultProvider: 'mock', agents: [agent], defaultAgent: agent.id,
        transport, workingDir: process.cwd(), iterationMode: 'auto', audit, memorySystem, ...extra,
    });
    const results = () => events.filter(e => e.type === 'tool_result').map(e => (e as { preview: string }).preview);
    return { engine, systems, results, audit };
}

describe('memory per subject (SPEC-0052 F1)', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'memory-subject-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
    const perCustomer = (subject: string) => createMemorySystem({ episodic: { provider: 'json', path: join(dir, subject, 'episodes.json') } });

    it('one engine, two customers: what one remembers the other does not see, and a new process sees it again', async () => {
        const { engine, results } = build([
            remember('Promised to pay invoice 881 on Friday'), done,
            recall('promise pay invoice'), done,
        ], perCustomer);
        await engine.run('call acme', { subject: 'acme' });
        await engine.run('call globex', { subject: 'globex' });
        expect(results()[1]).toBe('No relevant episodes found.');
        expect(perCustomer('globex').episodic.count()).toBe(0);
        expect(perCustomer('acme').episodic.count()).toBe(1);

        // Another process, another engine, the same factory: acme's memory is there, and in its prompt.
        const again = build([recall('promise pay invoice'), done], perCustomer);
        await again.engine.run('promise to pay?', { subject: 'acme' });
        expect(again.results()[0]).toContain('Promised to pay invoice 881 on Friday');
        expect(again.systems[0]).toContain('Promised to pay invoice 881 on Friday');
    });

    it('the prompt of a run carries only the memory of its subject', async () => {
        perCustomer('acme').episodic.remember('acme pays by transfer');
        perCustomer('globex').episodic.remember('globex pays by cheque');
        const { engine, systems } = build([done, done], perCustomer);
        await engine.run('how pays', { subject: 'globex' });
        expect(systems[0]).toContain('globex pays by cheque');
        expect(systems[0]).not.toContain('acme');
    });

    it('without subject the subject is identity.userId', async () => {
        const { engine } = build([remember('likes email'), done], perCustomer, { identity: { userId: 'u-7' } });
        await engine.run('hi');
        expect(perCustomer('u-7').episodic.recall('email', 5).map(e => e.content)).toEqual(['likes email']);
    });

    it('with a factory and no subject at all there is no memory: the tool says so and nothing is written', async () => {
        const made: string[] = [];
        const { engine, results, systems } = build([remember('x'), done], (s: string) => { made.push(s); return perCustomer(s); });
        await engine.run('hi');
        expect(results()[0]).toMatch(/no subject/i);
        expect(made).toEqual([]);
        expect(readdirSync(dir)).toEqual([]);
        expect(systems[0]).not.toContain('Relevant Past Experiences');
    });

    it('a factory that hands the instance of one subject to another fails the run', async () => {
        const shared = createMemorySystem();
        const { engine } = build([done, done], () => shared);
        await engine.run('a', { subject: 'acme' });
        await expect(engine.run('b', { subject: 'globex' })).rejects.toThrow(/acme/);
    });

    it('the subject memory is resolved before the turn: a bad factory fails the run even when nothing reads memory', async () => {
        const shared = createMemorySystem();
        const { engine, systems } = build([done, done], () => shared, { memoryRetrieval: noRetrieval });
        await engine.run('a', { subject: 'acme' });
        await expect(engine.run('b', { subject: 'globex' })).rejects.toThrow(/acme/);
        expect(systems).toHaveLength(1);   // the model was not called for globex
    });

    it('the factory is called once per subject', async () => {
        const calls: string[] = [];
        const { engine } = build([remember('a'), done, remember('b'), done, done], (s: string) => { calls.push(s); return perCustomer(s); });
        await engine.run('1', { subject: 'acme' });
        await engine.run('2', { subject: 'acme' });
        await engine.run('3', { subject: 'globex' });
        expect(calls).toEqual(['acme', 'globex']);
    });

    it('an empty subject is refused', async () => {
        const { engine } = build([done], perCustomer);
        await expect(engine.run('x', { subject: '' })).rejects.toThrow(/subject/);
    });

    it('the audit says for which subject the call was made', async () => {
        const { engine, audit } = build([remember('a'), done], perCustomer);
        await engine.run('1', { subject: 'acme' });
        expect(audit.events[0]).toMatchObject({ tool: 'memory_remember', principal: { subject: 'acme' } });
    });

    it("a tool's ctx.advancedMemory is the run's subject memory, also when an approved call runs later", async () => {
        const note: ToolDefinition = {
            name: 'note_in_memory', description: '', parameters: { type: 'object' },
            execute: async (_a, ctx) => { ctx.advancedMemory!.episodic.remember('noted after approval'); return 'noted'; },
        };
        const ask: ToolPolicy = { decide: (_p, call) => (call.tool.name === 'note_in_memory' ? { effect: 'ask', reason: 'r', accepts: ['human'] } : { effect: 'allow' }) };
        const approvals = new MemoryApprovalStore();
        const { engine } = build([{ tool_calls: [{ id: 'n', name: 'note_in_memory', args: {} }] }, done, done], perCustomer, { tools: [note], policy: ask, approvals });
        await engine.run('note', { subject: 'acme' });
        const [pending] = await approvals.list({ status: 'pending' });
        expect(pending!.principal.subject).toBe('acme');
        await approvals.resolve(pending!.id, { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() });
        await engine.run('other customer meanwhile', { subject: 'globex' });
        await expect(engine.runApproved(pending!.id)).resolves.toBe('noted');
        expect(perCustomer('acme').episodic.recall('noted approval', 5)).toHaveLength(1);
        expect(perCustomer('globex').episodic.recall('noted approval', 5)).toHaveLength(0);
    });

    it('with an instance, as before: one memory for every run, whatever the subject', async () => {
        const one: MemorySystem = createMemorySystem();
        const { engine } = build([remember('shared fact'), done, done], one);
        await engine.run('1', { subject: 'acme' });
        await engine.run('2', { subject: 'globex' });
        expect(one.episodic.count()).toBe(1);
    });
});
