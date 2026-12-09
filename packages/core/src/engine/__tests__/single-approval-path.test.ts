/**
 * SPEC-0050: one approval path. What the legacy gate (onToolApproval with no policy) did, now through the policies and the adapted
 * callback: the same questions, the same answers, the same words. Ported from ApprovalGate.test.ts and fail-closed.test.ts.
 */
import { createBaseEngine } from '../createBaseEngine';
import { selfAssertedIdentities } from '../../governance/agent-identity';
import { MemoryAuditSink } from '../../governance/audit';
import { defineTool, z } from '../../tools/defineTool';
import { createMockTransport } from '../../__tests__/helpers';
import type { AgentEvent, LLMProvider, ToolApprovalDecision, ToolDefinition } from '../../types';

/** One tool call per turn, in order; the arguments are sent as given (a string that is not JSON included). */
function scripted(calls: Array<[string, string]>): LLMProvider {
    let i = 0;
    return {
        async chat(_m, _t, cb) {
            const c = calls[i++];
            if (!c) { cb.onChunk?.('done'); cb.onDone({ role: 'assistant', content: 'done' }); return; }
            const id = `c${i}`;
            cb.onToolCall?.(c[0], c[1], id);
            cb.onDone({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: c[0], arguments: c[1] } }] });
        },
    };
}
const tool = (name: string, facts: Partial<ToolDefinition> = {}): ToolDefinition => ({
    name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => `${name} ran`, ...facts,
});
const TOOLS = [
    tool('read', { readOnly: true }), tool('write', { readOnly: false }), tool('other'), tool('pay', { destructive: true }),
    tool('sh', { readOnly: false, alwaysAsk: args => typeof args.command === 'string' && args.command.startsWith('install') }),
    tool('boom', { readOnly: true, alwaysAsk: () => { throw new Error('bug in the check'); } }),
    tool('picky', { readOnly: true, alwaysAsk: () => false }),
    tool('write_file'), tool('run_command'),
];

interface Setup {
    answers?: unknown[];
    sandbox?: Record<string, 'none' | 'ask'>;
    allowUngovernedTools?: boolean;
}
async function run(calls: Array<[string, string]>, s: Setup = {}) {
    const asked: Array<{ tool: string; preview: string }> = [];
    const { transport, events } = createMockTransport();
    const audit = new MemoryAuditSink();
    const answers = s.answers ? [...s.answers] : undefined;
    const engine = createBaseEngine({
        agentIdentity: selfAssertedIdentities(), identity: { userId: 'dev' },
        providers: { mock: scripted(calls) }, defaultProvider: 'mock',
        agents: [{ id: 'main', name: 'main', icon: '-', description: '', systemPrompt: '', allowedTools: TOOLS.map(t => t.name), delegatesTo: [] }],
        defaultAgent: 'main', tools: TOOLS, transport, workingDir: process.cwd(), iterationMode: 'auto', maxIterations: 20, audit,
        ...(s.allowUngovernedTools ? { allowUngovernedTools: true } : {}),
        ...(s.sandbox ? { sandbox: { authorizeTool: () => ({ ok: true }), approvalFor: (_w: unknown, t: string) => s.sandbox![t] ?? 'none' } as never } : {}),
        ...(answers ? { onToolApproval: async (name: string, _a: string, preview: string) => { asked.push({ tool: name, preview }); return (answers.length > 0 ? answers.shift() : 'approve') as ToolApprovalDecision; } } : {}),
    });
    await engine.run('go');
    const results = events.filter((e): e is Extract<AgentEvent, { type: 'tool_result' }> => e.type === 'tool_result');
    return {
        asked: asked.map(a => a.tool), previews: asked.map(a => a.preview),
        ran: results.map(r => `${r.name}:${r.success}`), texts: results.map(r => String(r.preview)),
        announced: events.filter(e => e.type === 'tool_approval_request').map(e => (e as { tool_name: string }).tool_name),
        audit: audit.events,
    };
}

describe('only onToolApproval: decided by the facts a tool declares (ADR-0009)', () => {
    it('asks for every tool that does not declare readOnly: true, one that declares nothing included; a read never asks', async () => {
        const r = await run([['write', '{}'], ['read', '{}'], ['other', '{}'], ['write_file', '{}']], { answers: [] });
        expect(r.asked).toEqual(['write', 'other', 'write_file']);
    });

    it('after "approve all", ordinary calls stop asking and are not announced', async () => {
        const r = await run([['write', '{}'], ['write', '{}'], ['other', '{}']], { answers: ['approve_all'] });
        expect(r.asked).toEqual(['write']);
        expect(r.announced).toEqual(['write']);
        expect(r.ran).toEqual(['write:true', 'write:true', 'other:true']);
    });

    it('a call flagged by alwaysAsk is asked even after "approve all", and its rejection holds; an unflagged one is not asked', async () => {
        const r = await run([['write', '{}'], ['sh', '{"command":"install foo"}'], ['sh', '{"command":"install evil"}'], ['sh', '{"command":"test"}']],
            { answers: ['approve_all', 'approve', 'reject'] });
        expect(r.asked).toEqual(['write', 'sh', 'sh']);
        expect(r.ran).toEqual(['write:true', 'sh:true', 'sh:false', 'sh:true']);
    });

    it('a destructive tool asks every time: "approve all" never covers it', async () => {
        const r = await run([['write', '{}'], ['pay', '{}'], ['pay', '{}']], { answers: ['approve_all', 'approve', 'reject'] });
        expect(r.asked).toEqual(['write', 'pay', 'pay']);
        expect(r.ran).toEqual(['write:true', 'pay:true', 'pay:false']);
    });

    it('fails closed: an answer that is not approve or approve_all rejects; an alwaysAsk that throws, or unreadable arguments, ask', async () => {
        const r = await run([['write', '{}'], ['boom', '{"command":"install x"}'], ['picky', '{not json']], { answers: [undefined, 'reject', 'approve'] });
        expect(r.asked).toEqual(['write', 'boom', 'picky']);
        expect(r.ran.slice(0, 2)).toEqual(['write:false', 'boom:false']);
    });

    it('the person sees what they always saw: the first 200 characters as sent, and "rejected by the user"', async () => {
        const long = `{"x":"${'p'.repeat(300)}"}`;
        const r = await run([['write', long], ['write', '{ "spaced" :  1 }']], { answers: ['reject', 'approve'] });
        expect(r.previews).toEqual([long.slice(0, 200), '{ "spaced" :  1 }']);
        expect(r.texts[0]).toBe('Tool call "write" was rejected by the user.');
    });
});

describe('a sandbox policy decides approval', () => {
    it('what it lets through runs unasked (a file edit under auto-edit); what it asks for asks', async () => {
        const r = await run([['write_file', '{}'], ['run_command', '{}'], ['other', '{}']], { answers: [], sandbox: { run_command: 'ask' } });
        expect(r.asked).toEqual(['run_command']);
        expect(r.ran).toEqual(['write_file:true', 'run_command:true', 'other:true']);
    });

    it('something irreversible still asks a person, whatever the sandbox says', async () => {
        const r = await run([['pay', '{}']], { answers: ['approve'], sandbox: {} });
        expect(r.asked).toEqual(['pay']);
    });

    it('with nobody to ask, what the sandbox asks for is refused as SANDBOX_DENIED', async () => {
        const r = await run([['run_command', '{}'], ['write_file', '{}']], { sandbox: { run_command: 'ask' } });
        expect(r.ran).toEqual(['run_command:false', 'write_file:true']);
        expect(r.texts[0]).toContain('SANDBOX_DENIED');
        expect(r.audit[0]).toMatchObject({ tool: 'run_command', decision: 'sandbox_denied' });
    });

    it('with nobody to ask, a destructive call or one flagged by alwaysAsk is refused even when the sandbox asks for nothing (SPEC-0050 h)', async () => {
        const r = await run([['pay', '{}'], ['sh', '{"command":"install x"}'], ['sh', '{"command":"test"}']], { sandbox: {} });
        expect(r.ran).toEqual(['pay:false', 'sh:false', 'sh:true']);
    });
});

describe('nobody to ask at all', () => {
    it('only what declares it changes nothing runs, with its own words; allowUngovernedTools lets the rest run', async () => {
        const calls: Array<[string, string]> = [['read', '{}'], ['other', '{}'], ['picky', '{}'], ['sh', '{"command":"install x"}']];
        const strict = await run(calls);
        expect(strict.ran).toEqual(['read:true', 'other:false', 'picky:true', 'sh:false']);
        expect(strict.texts[1]).toContain('Tool call "other" refused: tool "other" needs approval and nobody can be asked');
        expect(strict.audit[1]).toMatchObject({ decision: 'deny', reason: 'tool "other" needs approval and nobody can be asked (it is neither readOnly nor ownState, or it flags this call with alwaysAsk): give the engine a policy or an approver, or set allowUngovernedTools: true' });
        const loose = await run(calls, { allowUngovernedTools: true });
        expect(loose.ran).toEqual(['read:true', 'other:true', 'picky:true', 'sh:true']);
    });
});
