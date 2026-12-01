import { AgentEngine } from '../AgentEngine';
import { piiGuardrail } from '../../guardrails/builtins';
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

function build(provider: LLMProvider, extra: Partial<ConstructorParameters<typeof AgentEngine>[0]> = {}) {
    const { agents, tools, providers } = buildRegistries(provider, testAgent);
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
});
