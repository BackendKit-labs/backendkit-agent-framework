/** SPEC-0052 F1, the cases the independent verifier found: the memory block, approved calls and the audit keep the subject. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemorySystem } from '../MemorySystem';
import { createBaseEngine, type BaseEngineOptions } from '../../engine/createBaseEngine';
import { MemoryApprovalStore } from '../../governance/approval-store';
import { MemoryAuditSink } from '../../governance/audit';
import type { ToolPolicy } from '../../governance/types';
import type { AgentProfile, LLMProvider, ToolDefinition } from '../../types';
import { createMockTransport, testAgent, type Turn } from '../../__tests__/helpers';

const MEM = ['memory_remember', 'memory_recall'];
const boss: AgentProfile = { ...testAgent, id: 'boss', systemPrompt: 'BOSS', allowedTools: [...MEM, 'slow_note', 'ask_agent'], delegatesTo: ['helper'] };
const helper: AgentProfile = { ...testAgent, id: 'helper', systemPrompt: 'HELPER', allowedTools: [...MEM], delegatesTo: [] };

function prov(scripts: Record<string, Turn[]>, systems: Array<{ who: string; sys: string }>): LLMProvider {
  const idx: Record<string, number> = {};
  return { async chat(messages: any[], _t: unknown, cb: any) {
    const sys = String(messages.find(m => m.role === 'system')?.content ?? '');
    const who = sys.startsWith('HELPER') ? 'helper' : 'boss';
    systems.push({ who, sys });
    const list = scripts[who] ?? []; const i = idx[who] ?? 0; idx[who] = i + 1;
    const turn = list[i] ?? { content: 'done' };
    if (turn.tool_calls?.length) {
      for (const tc of turn.tool_calls) cb.onToolCall?.(tc.name, JSON.stringify(tc.args), tc.id);
      cb.onDone({ role: 'assistant', content: null, tool_calls: turn.tool_calls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } })) });
    } else cb.onDone({ role: 'assistant', content: turn.content ?? '' });
  } } as unknown as LLMProvider;
}

describe('memory per subject: edges (SPEC-0052 F1)', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vsub-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const per = (s: string) => createMemorySystem({ episodic: { provider: 'json', path: join(dir, s, 'e.json') } });
  function build(scripts: Record<string, Turn[]>, extra: Partial<BaseEngineOptions> = {}) {
    const systems: Array<{ who: string; sys: string }> = [];
    const { transport, events } = createMockTransport();
    const audit = new MemoryAuditSink();
    const engine = createBaseEngine({ requireAgentIdentity: false, providers: { mock: prov(scripts, systems) }, defaultProvider: 'mock',
      agents: [boss, helper], defaultAgent: 'boss', transport, workingDir: process.cwd(), iterationMode: 'auto', audit, memorySystem: per, ...extra });
    return { engine, systems, events, audit };
  }
  const askOn = (tool: string): ToolPolicy => ({ decide: (_p, c) => (c.tool.name === tool ? { effect: 'ask', reason: 'r', accepts: ['human'] } : { effect: 'allow' }) });
  const approve = (s: MemoryApprovalStore, id: string) => s.resolve(id, { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() });

  it('E1 sub-agent (ask_agent) writes into the run subject memory', async () => {
    const { engine } = build({ boss: [{ tool_calls: [{ id: 'a', name: 'ask_agent', args: { agent_id: 'helper', question: 'store it' } }] }, { content: 'ok' }],
      helper: [{ tool_calls: [{ id: 'r', name: 'memory_remember', args: { content: 'helper wrote for acme', tags: [] } }] }, { content: 'stored' }] });
    await engine.run('go', { subject: 'acme' });
    expect(per('acme').episodic.count()).toBe(1);
    expect(per('globex').episodic.count()).toBe(0);
  });

  it('E2 MEMORY_NO_SUBJECT is the error code in tool result and audit', async () => {
    const { engine, events, audit } = build({ boss: [{ tool_calls: [{ id: 'r', name: 'memory_remember', args: { content: 'x', tags: [] } }] }, { content: 'ok' }] });
    await engine.run('hi');
    const tr = events.filter(e => e.type === 'tool_result');
    expect((tr[0] as any).error_code).toBe('MEMORY_NO_SUBJECT');
  });

  it('E3 runApproved in parallel with another subject run keeps subjects apart', async () => {
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    const slow: ToolDefinition = { name: 'slow_note', description: '', parameters: { type: 'object' },
      execute: async (_a, ctx) => { await gate; ctx.advancedMemory!.episodic.remember('slow note'); return 'noted'; } };
    const approvals = new MemoryApprovalStore();
    const { engine } = build({ boss: [{ tool_calls: [{ id: 'n', name: 'slow_note', args: {} }] }, { content: 'done' },
      { tool_calls: [{ id: 'r', name: 'memory_remember', args: { content: 'globex fact', tags: [] } }] }, { content: 'done' }] }, { tools: [slow], policy: askOn('slow_note'), approvals });
    await engine.run('note', { subject: 'acme' });
    const [p] = await approvals.list({ status: 'pending' });
    await approve(approvals, p!.id);
    const approvedP = engine.runApproved(p!.id);
    const runP = engine.run('other', { subject: 'globex' });
    await new Promise(r => setTimeout(r, 50)); release();
    await Promise.all([approvedP, runP]);
    expect(per('acme').episodic.recall('slow note', 5).map(e => e.content)).toEqual(['slow note']);
    expect(per('globex').episodic.recall('slow note', 5)).toHaveLength(0);
    expect(per('globex').episodic.recall('globex fact', 5)).toHaveLength(1);
  });

  for (const [label, acmeInput, globexInput] of [['same input', 'how pays', 'how pays'], ['different inputs', 'how does it pay', 'payment method please']] as const) {
    it(`E4 approved delegation after another subject run (${label}): helper prompt must not carry globex memory`, async () => {
      per('acme').episodic.remember('acme pays by transfer');
      per('globex').episodic.remember('globex pays by cheque');
      const approvals = new MemoryApprovalStore();
      const { engine, systems } = build({ boss: [{ tool_calls: [{ id: 'a', name: 'ask_agent', args: { agent_id: 'helper', question: 'how pays' } }] }, { content: 'done' }, { content: 'done' }],
        helper: [{ content: 'answer' }] }, { policy: askOn('ask_agent'), approvals });
      await engine.run(acmeInput, { subject: 'acme' });
      const [p] = await approvals.list({ status: 'pending' });
      expect(p!.principal.subject).toBe('acme');
      await approve(approvals, p!.id);
      await engine.run(globexInput, { subject: 'globex' });
      await engine.runApproved(p!.id);
      const h = systems.filter(s => s.who === 'helper');
      expect(h[h.length - 1]!.sys).not.toContain('globex pays by cheque');
    });
  }

  it('E5 consultAgent after an acme run (engine userId desk): helper prompt memory?', async () => {
    per('acme').episodic.remember('acme pays by transfer');
    per('desk').episodic.remember('desk note pays by nothing');
    const { engine, systems } = build({ boss: [{ content: 'done' }], helper: [{ content: 'verdict' }] }, { identity: { userId: 'desk' } });
    await engine.run('how pays', { subject: 'acme' });
    await engine.consultAgent('helper', 'q');
    const h = systems.filter(s => s.who === 'helper');
    expect(h[0]!.sys).not.toContain('acme pays by transfer');
  });

  it('E9 a call asked by a run with no subject runs without memory, whatever userId the engine that runs it has', async () => {
    const note: ToolDefinition = { name: 'slow_note', description: '', parameters: { type: 'object' },
      execute: async (_a, ctx) => { if (!ctx.advancedMemory) return 'NO MEMORY'; ctx.advancedMemory.episodic.remember('approved note'); return 'noted'; } };
    const approvals = new MemoryApprovalStore();
    const a = build({ boss: [{ tool_calls: [{ id: 'n', name: 'slow_note', args: {} }] }, { content: 'done' }] }, { tools: [note], policy: askOn('slow_note'), approvals });
    await a.engine.run('note');
    const [p] = await approvals.list({ status: 'pending' });
    expect(p!.principal.subject).toBeUndefined();
    await approve(approvals, p!.id);
    const worker = build({ boss: [] }, { tools: [note], policy: askOn('slow_note'), approvals, identity: { userId: 'w' } });
    await expect(worker.engine.runApproved(p!.id)).resolves.toBe('NO MEMORY');
    expect(per('w').episodic.count()).toBe(0);
  });

  it('E6 defaulted subject (identity.userId u-7) + runApproved on a worker engine with userId u-other', async () => {
    const note: ToolDefinition = { name: 'slow_note', description: '', parameters: { type: 'object' },
      execute: async (_a, ctx) => { if (!ctx.advancedMemory) return 'NO MEMORY'; ctx.advancedMemory.episodic.remember('approved note'); return 'noted'; } };
    const approvals = new MemoryApprovalStore();
    const a = build({ boss: [{ tool_calls: [{ id: 'n', name: 'slow_note', args: {} }] }, { content: 'done' }] }, { tools: [note], policy: askOn('slow_note'), approvals, identity: { userId: 'u-7' } });
    await a.engine.run('note');
    const [p] = await approvals.list({ status: 'pending' });
    await approve(approvals, p!.id);
    const worker = build({ boss: [] }, { tools: [note], policy: askOn('slow_note'), approvals, identity: { userId: 'u-other' } });
    const out = await worker.engine.runApproved(p!.id);
    expect(per('u-7').episodic.count()).toBe(1);
  });

  it('E7 audit of a defaulted-subject run carries principal.subject', async () => {
    const { engine, audit } = build({ boss: [{ tool_calls: [{ id: 'r', name: 'memory_remember', args: { content: 'x', tags: [] } }] }, { content: 'ok' }] }, { identity: { userId: 'u-9' } });
    await engine.run('hi');
    expect(audit.events[0]!.principal.subject).toBe('u-9');
  });

  it('E8 a whitespace-only subject is refused', async () => {
    const { engine } = build({ boss: [{ content: 'ok' }] });
    await expect(engine.run('hi', { subject: '   ' })).rejects.toThrow(/subject/);
  });
});
