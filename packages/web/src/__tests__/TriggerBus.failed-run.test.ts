import Fastify from 'fastify';
import { createBaseEngine, type AgentEngine, type LLMProvider } from '@backendkit-labs/agent-core';
import { TriggerBus, type TriggerResult } from '../trigger/TriggerBus';

/**
 * A fired trigger whose run failed reaches `onError`, not `onComplete`. `engine.run()` does not throw when the run fails: it
 * returns `errors`, `aborted` and `budgetExceeded`. The bus used to hand `run.text` (empty or partial) to `onComplete` as if
 * the run had finished, so a nightly job whose provider was down "completed" with an empty report.
 */
const pricing = { inputPricePerMToken: 3, outputPricePerMToken: 15 };

/** A provider that fails, as one does with a bad key. */
function failing(): LLMProvider {
    return { async chat(_m, _t, cb) { cb.onError(new Error('401 invalid api key')); } };
}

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

function bus(opts: { provider: LLMProvider; budget?: number; abortOnBudget?: boolean; abortInTool?: boolean }) {
    let engine: AgentEngine | undefined;
    return new TriggerBus((_id, transport) => {
        engine = createBaseEngine({
            requireAgentIdentity: false,
            providers: { mock: opts.provider }, defaultProvider: 'mock',
            agents: [{ id: 'a', name: 'A', icon: 'A', description: 'a', systemPrompt: 'Work.', allowedTools: ['step'] }], defaultAgent: 'a',
            tools: [{ name: 'step', description: '', parameters: { type: 'object' }, readOnly: true,
                execute: async () => { if (opts.abortInTool) engine!.abort(); return 'ok'; } }],
            transport, workingDir: process.cwd(), maxIterations: 3,
            ...(opts.budget !== undefined
                ? { abortOnBudget: opts.abortOnBudget ?? true, observability: { costTracker: { ...pricing, budget: { perRun: opts.budget } } } }
                : {}),
        });
        return engine;
    });
}

/** Hits a real webhook route and waits for whichever callback the bus calls. */
async function hit(b: TriggerBus): Promise<{ completed?: TriggerResult; error?: Error }> {
    const app = Fastify();
    const outcome = new Promise<{ completed?: TriggerResult; error?: Error }>((resolve) => {
        b.addWebhook({
            name: 'nightly', path: '/hook', allowUnsigned: true, buildPrompt: () => 'write the report',
            onComplete: (r) => resolve({ completed: r }),
            onError: (e) => resolve({ error: e }),
        });
    });
    b.registerRoutes(app as never);
    const res = await app.inject({ method: 'POST', url: '/hook', payload: {} });
    expect(res.statusCode).toBe(202);
    const out = await outcome;
    await app.close();
    return out;
}

describe('TriggerBus: a fired trigger whose run failed reaches onError', () => {
    it('a run that ended with an error (the provider failed)', async () => {
        const out = await hit(bus({ provider: failing() }));
        expect(out.completed).toBeUndefined();
        expect(out.error?.message).toMatch(/401 invalid api key/);
    });

    it('a run stopped by its budget', async () => {
        const out = await hit(bus({ provider: spending(), budget: 0.01 }));
        expect(out.completed).toBeUndefined();
        expect(out.error?.message).toMatch(/budget/i);
    });

    it('an aborted run', async () => {
        const out = await hit(bus({ provider: spending(), abortInTool: true }));
        expect(out.completed).toBeUndefined();
        expect(out.error?.message).toMatch(/stopped|aborted/i);
    });

    it('a run over its budget that was not stopped (no abortOnBudget) completes, and says it went over', async () => {
        const out = await hit(bus({ provider: answeringExpensively(), budget: 0.01, abortOnBudget: false }));
        expect(out.error).toBeUndefined();
        expect(out.completed?.output).toBe('final answer');
        expect(out.completed?.budgetExceeded).toBe(true);
        expect(out.completed?.aborted).toBe(false);
        expect(out.completed?.errors).toEqual([]);
    });
});
