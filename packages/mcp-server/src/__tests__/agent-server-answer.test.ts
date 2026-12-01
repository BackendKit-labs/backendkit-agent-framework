import { AgentEngine, AgentRegistry, ProviderRegistry, ToolRegistry, piiGuardrail, type LLMProvider } from '@backendkit-labs/agent-core';
import { AgentMCPServer } from '../agent-server';

/**
 * A prompt tool answers with the engine's final answer (`RunResult.text`), not with the tokens it streamed. Before, it returned
 * the raw tokens: with an output guardrail in the default mode, what the guardrail had redacted went back to the MCP client.
 */
function answering(text: string): LLMProvider {
    return { async chat(_m, _t, cb) { cb.onChunk?.(text); cb.onDone({ role: 'assistant', content: text }); } };
}

function server(text: string) {
    return new AgentMCPServer({
        name: 'support', port: 0,
        tools: [],
        engineFactory: (transport) => {
            const agents = new AgentRegistry();
            agents.register({ id: 'support', name: 'Support', icon: 'S', description: 'Answers', systemPrompt: 'Answer.', allowedTools: [] });
            const providers = new ProviderRegistry();
            providers.register('mock', answering(text));
            return new AgentEngine({
                requireAgentIdentity: false, model: { provider: 'mock', id: 'mock' },
                agents, tools: new ToolRegistry(), providers, defaultProvider: 'mock', transport, defaultAgentId: 'support',
                guardrails: [piiGuardrail()],
            });
        },
    });
}

describe('AgentMCPServer — a prompt tool answers with the final answer', () => {
    it('what an output guardrail redacted does not go back to the client', async () => {
        const out: string = await (server('Write to ana.perez@example.com for a refund.') as any).runWithEngine('who?');
        expect(out).toBe('Write to [REDACTED:email] for a refund.');
    });

    it('an empty answer is reported as no output', async () => {
        const out: string = await (server('') as any).runWithEngine('anything?');
        expect(out).toBe('(no output)');
    });
});
