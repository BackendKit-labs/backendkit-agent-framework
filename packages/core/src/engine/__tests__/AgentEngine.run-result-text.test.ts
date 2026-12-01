import { AgentEngine } from '../AgentEngine';
import { denyListGuardrail, piiGuardrail } from '../../guardrails/builtins';
import type { Guardrail } from '../../guardrails/types';
import { defineTool, z } from '../../tools/defineTool';
import type { EngineHooks } from '../../governance/hooks';
import type { LLMProvider } from '../../types';
import { buildRegistries, createMockTransport, testAgent } from '../../__tests__/helpers';

/**
 * `RunResult.text` is what the agent said at the end of the turn: its final answer, as the user is meant to get it. Before, it was
 * the tokens streamed after the last tool call, glued together: an `afterTurn` pass appended its answer to the previous one with no
 * separator, and in the default output mode (`after`) it kept the raw text an output guardrail had redacted.
 */

function answering(...answers: string[]): LLMProvider {
    let i = 0;
    return {
        async chat(_messages, _tools, cb) {
            const text = answers[i++] ?? 'done';
            cb.onChunk?.(text);
            cb.onDone({ role: 'assistant', content: text });
        },
    };
}

function build(provider: LLMProvider, extra: Partial<ConstructorParameters<typeof AgentEngine>[0]> = {}, allowedTools: string[] = []) {
    const { agents, tools, providers } = buildRegistries(provider, { ...testAgent, allowedTools });
    tools.register(defineTool({ name: 'lookup', description: 'lookup', readOnly: true, input: z.object({}), execute: async () => 'nothing' }));
    const { transport, events } = createMockTransport();
    const engine = new AgentEngine({
        requireAgentIdentity: false,
        model: { provider: 'mock', id: 'mock' }, agents, tools, providers,
        defaultProvider: 'mock', transport, defaultAgentId: 'test-agent', ...extra,
    });
    return { engine, events };
}

describe('RunResult.text is the final answer of the turn', () => {
    it('after an afterTurn pass, it is the last answer, not both glued together', async () => {
        let asked = false;
        const review: EngineHooks = {
            afterTurn: () => {
                if (asked) return;
                asked = true;
                return { action: 'continue', message: 'Rewrite it without a date.' };
            },
        };
        const { engine } = build(answering('It will arrive tomorrow.', 'It shipped on 3 March.'), { hooks: [review] });
        const result = await engine.run('Where is my order?');
        expect(result.text).toBe('It shipped on 3 March.');
    });

    it('with an output guardrail in the default mode, it is the redacted answer', async () => {
        const { engine, events } = build(answering('Write to ana.perez@example.com for a refund.'), { guardrails: [piiGuardrail()] });
        const result = await engine.run('Who do I write to?');
        expect(result.text).toBe('Write to [REDACTED:email] for a refund.');
        expect(result.text).not.toContain('ana.perez@example.com');
        // The transport still streamed the raw tokens first and then the correction (documented): that is the `after` mode.
        expect(events.some(e => e.type === 'guardrail' && e.replacement === 'Write to [REDACTED:email] for a refund.')).toBe(true);
    });

    it('a plain turn is unchanged: the answer after the last tool call', async () => {
        const { engine } = build(answering('Hello there.'));
        const result = await engine.run('hi');
        expect(result.text).toBe('Hello there.');
    });
it('an output guardrail that redacts the whole answer leaves it empty, not the raw tokens', async () => {
        const wipe: Guardrail = { name: 'wipe', phases: ['output'], check: () => ({ action: 'redact', content: '', reason: 'nothing may leave' }) };
        const { engine } = build(answering('Your SSN is 123-45-6789'), { guardrails: [wipe] });
        const result = await engine.run('What is my SSN?');
        expect(result.text).toBe('');
    });

    it('a second turn whose input is blocked does not report the answer of the first turn', async () => {
        const { engine } = build(answering('Hello first.'), { guardrails: [denyListGuardrail({ patterns: ['forbidden'], phases: ['input'] })] });
        expect((await engine.run('hi')).text).toBe('Hello first.');
        const blocked = await engine.run('this is forbidden');
        expect(blocked.errors.join(' ')).toContain('Input blocked');
        expect(blocked.text).toBe('');
    });

    it('a review pass that ends in tool calls (maxIterations) has no answer: not the one the hook sent back', async () => {
        let i = 0;
        const provider: LLMProvider = {
            async chat(_m, _t, cb) {
                if (i++ === 0) { cb.onChunk?.('First answer.'); cb.onDone({ role: 'assistant', content: 'First answer.' }); return; }
                const id = `t${i}`;
                cb.onToolCall?.('lookup', '{}', id);
                cb.onDone({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'lookup', arguments: '{}' } }] });
            },
        };
        let once = false;
        let afterRunText: string | undefined;
        const review: EngineHooks = {
            afterTurn: () => (once ? undefined : (once = true, { action: 'continue' as const, message: 'Check again.' })),
            afterRun: (_ctx, r) => { afterRunText = r.text; },
        };
        const { engine } = build(provider, { hooks: [review], maxIterations: 3 }, ['lookup']);
        const result = await engine.run('go');
        expect(result.text).toBe('');
        expect(afterRunText).toBe('');   // not the answer the hook sent back
    });

    it('a review pass aborted mid-stream reports what that pass streamed, not the previous answer', async () => {
        let i = 0;
        let engineRef: AgentEngine | undefined;
        const provider: LLMProvider = {
            async chat(_m, _t, cb) {
                if (i++ === 0) { cb.onChunk?.('First answer.'); cb.onDone({ role: 'assistant', content: 'First answer.' }); return; }
                cb.onChunk?.('second partial');
                engineRef!.abort();
                cb.onDone({ role: 'assistant', content: 'second partial' });
            },
        };
        let once = false;
        let afterRunText: string | undefined;
        const review: EngineHooks = {
            afterTurn: () => (once ? undefined : (once = true, { action: 'continue' as const, message: 'Again.' })),
            afterRun: (_ctx, r) => { afterRunText = r.text; },
        };
        const { engine } = build(provider, { hooks: [review] });
        engineRef = engine;
        const result = await engine.run('go');
        expect(result.aborted).toBe(true);
        expect(result.text).toBe('second partial');
        expect(afterRunText).toBe('');   // the pass settled no answer; not the one the hook sent back
    });
});
