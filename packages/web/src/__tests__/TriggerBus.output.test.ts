import { AgentEngine, AgentRegistry, ProviderRegistry, ToolRegistry, piiGuardrail, type LLMProvider } from '@backendkit-labs/agent-core';
import { TriggerBus, type TriggerResult } from '../trigger/TriggerBus';

/**
 * `TriggerResult.output` is the engine's final answer (`RunResult.text`), not the tokens it streamed. Before, it was the raw tokens:
 * with an output guardrail in the default mode, `onComplete` received what the guardrail had redacted.
 */
function answering(text: string): LLMProvider {
    return { async chat(_m, _t, cb) { cb.onChunk?.(text); cb.onDone({ role: 'assistant', content: text }); } };
}

describe('TriggerBus — onComplete gets the final answer', () => {
    it('what an output guardrail redacted does not reach onComplete', async () => {
        const bus = new TriggerBus((_sessionId, transport) => {
            const agents = new AgentRegistry();
            agents.register({ id: 'ops', name: 'Ops', icon: 'O', description: 'Runs', systemPrompt: 'Answer.', allowedTools: [] });
            const providers = new ProviderRegistry();
            providers.register('mock', answering('Escalate to ana.perez@example.com now.'));
            return new AgentEngine({
                requireAgentIdentity: false, model: { provider: 'mock', id: 'mock' },
                agents, tools: new ToolRegistry(), providers, defaultProvider: 'mock', transport, defaultAgentId: 'ops',
                guardrails: [piiGuardrail()],
            });
        });
        let result: TriggerResult | undefined;
        await (bus as any).fire({ name: 'nightly', buildPrompt: () => 'check the queue', onComplete: (r: TriggerResult) => { result = r; } });
        expect(result?.output).toBe('Escalate to [REDACTED:email] now.');
    });
});
