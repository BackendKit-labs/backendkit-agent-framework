import { createBaseEngine, type AgentEngine, type LLMProvider } from '@backendkit-labs/agent-core';
import { AgentMCPServer } from '../agent-server';

/**
 * A prompt tool whose run was cut short fails the call (the MCP client gets `isError`), instead of handing back a partial
 * answer, or '(no output)', as if the run had finished. Before, only `RunResult.errors` failed the call: a run stopped by
 * its budget or aborted came back as a success.
 */
const pricing = { inputPricePerMToken: 3, outputPricePerMToken: 15 };

/** A model that calls `step` every turn and reports one million input tokens each time ($3 a turn at these prices). */
function spending(): LLMProvider {
    let n = 0;
    return { async chat(_m, _t, cb) {
        const id = `c${++n}`;
        cb.onToolCall?.('step', '{}', id);
        cb.onMetrics?.(1_000_000, 0);
        cb.onDone({ role: 'assistant', content: 'partial work', tool_calls: [{ id, type: 'function', function: { name: 'step', arguments: '{}' } }] });
    } };
}

/** A model that answers at once, reporting one million input tokens ($3): over a $0.01 budget, but finished. */
function answeringExpensively(): LLMProvider {
    return { async chat(_m, _t, cb) {
        cb.onMetrics?.(1_000_000, 0);
        cb.onChunk?.('final answer');
        cb.onDone({ role: 'assistant', content: 'final answer' });
    } };
}

function server(opts: { budget?: number; abortInTool?: boolean; abortOnBudget?: boolean; provider?: LLMProvider }) {
    let engine: AgentEngine | undefined;
    return new AgentMCPServer({
        name: 'analyst', port: 0, tools: [],
        engineFactory: (transport) => {
            engine = createBaseEngine({
                requireAgentIdentity: false, allowUngovernedTools: true,
                providers: { mock: opts.provider ?? spending() }, defaultProvider: 'mock',
                agents: [{ id: 'a', name: 'A', icon: 'A', description: 'a', systemPrompt: 'Work.', allowedTools: ['step'] }], defaultAgent: 'a',
                tools: [{ name: 'step', description: '', parameters: { type: 'object' }, readOnly: true,
                    execute: async () => { if (opts.abortInTool) engine!.abort(); return 'ok'; } }],
                transport, workingDir: process.cwd(), maxIterations: 3,
                ...(opts.budget !== undefined
                    ? { abortOnBudget: opts.abortOnBudget ?? true, observability: { costTracker: { ...pricing, budget: { perRun: opts.budget } } } }
                    : {}),
            });
            return engine;
        },
    });
}

describe('AgentMCPServer: a prompt tool whose run was cut short fails the call', () => {
    it('a run stopped by its budget is an error, not an answer', async () => {
        await expect((server({ budget: 0.01 }) as any).runWithEngine('go')).rejects.toThrow(/budget/i);
    });

    it('a run over its budget that was not stopped (no abortOnBudget) still answers', async () => {
        await expect((server({ budget: 0.01, abortOnBudget: false, provider: answeringExpensively() }) as any).runWithEngine('go'))
            .resolves.toBe('final answer');
    });

    it('an aborted run is an error, not an answer', async () => {
        await expect((server({ abortInTool: true }) as any).runWithEngine('go')).rejects.toThrow(/stopped|aborted/i);
    });
});
