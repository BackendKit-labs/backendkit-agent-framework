/**
 * Audit B-13, point 2: what a step spent counts also when it fails. Before, the cost of a step was kept only when it finished well: an executor
 * that failed after spending, a gate that rejected what was produced, a review after the step that rejected it, a cancellation mid-step and the
 * compensations all left the run's `costUsd` short, and a retry that succeeded overwrote the cost of the attempt that failed.
 */
import { costOfFailure, runFlow, StepFailure } from '../run';
import type { StepExecutor } from '../run';
import { MemoryRunJournal } from '../journal';
import { FlowDefinitionSchema } from '../types';
import { createApprovalHandler } from '../approval-handler';
import { MemoryApprovalStore } from '../../governance/approval-store';

const flow = (steps: unknown[], extra: Record<string, unknown> = {}) => FlowDefinitionSchema.parse({ flow: 'f', trigger: { type: 'manual' }, steps, ...extra });
const human = { kind: 'human' as const, id: 'ana' };

describe('costOfFailure', () => {
    it('reads a finite, non-negative costUsd from any error, StepFailure or not', () => {
        expect(costOfFailure(new StepFailure('x', { costUsd: 0.5 }))).toBe(0.5);
        expect(costOfFailure(Object.assign(new Error('rebuilt elsewhere'), { costUsd: 0.25 }))).toBe(0.25);
        expect(costOfFailure({ costUsd: 0 })).toBe(0);
        for (const bad of [new StepFailure('x'), new Error('x'), { costUsd: -1 }, { costUsd: Number.NaN }, { costUsd: '1' }, null, 'boom', undefined]) {
            expect(costOfFailure(bad)).toBeUndefined();
        }
    });
    it('StepFailure keeps the message and the cause', () => {
        const cause = new Error('provider down');
        const f = new StepFailure('step failed', { costUsd: 1, cause });
        expect(f).toBeInstanceOf(Error);
        expect([f.name, f.message, f.cause]).toEqual(['StepFailure', 'step failed', cause]);
    });
});

describe('the cost of a step that fails', () => {
    it('an executor that fails after spending: the step, the run and the journal carry it', async () => {
        const journal = new MemoryRunJournal();
        const executor: StepExecutor = {
            run: async s => { if (s.id === 'b') throw new StepFailure('the model answered garbage', { costUsd: 0.4 }); return { content: 'ok', costUsd: 0.1 }; },
        };
        const r = await runFlow(flow([{ id: 'a', agent: 'x', prompt: 'a' }, { id: 'b', agent: 'x', prompt: 'b', after: ['a'] }]), { executor, journal, runId: 'r1' });
        expect(r.status).toBe('failed');
        expect(r.steps.b).toMatchObject({ status: 'failed', error: 'the model answered garbage', costUsd: 0.4 });
        expect(r.costUsd).toBeCloseTo(0.5);
        const j = (await journal.get('r1'))!;
        expect(j.steps.b.costUsd).toBeCloseTo(0.4);
        expect(j.costUsd).toBeCloseTo(0.5);
    });

    it('an error that does not say what it spent counts nothing, as before', async () => {
        const executor: StepExecutor = { run: async () => { throw new Error('down'); } };
        const r = await runFlow(flow([{ id: 'a', agent: 'x', prompt: 'a' }]), { executor });
        expect('costUsd' in r).toBe(false);
        expect('costUsd' in r.steps.a).toBe(false);
    });

    it('a gate that rejects what the step produced: the cost of producing it stays', async () => {
        const executor: StepExecutor = { run: async () => ({ content: 'draft', costUsd: 0.3 }) };
        const r = await runFlow(flow([{ id: 'a', agent: 'x', prompt: 'a', gate: { criteria: ['is good'] } }]), {
            executor, gate: async () => { throw new Error('not good enough'); },
        });
        expect(r.steps.a).toMatchObject({ status: 'failed', costUsd: 0.3 });
        expect(r.costUsd).toBeCloseTo(0.3);
    });

    it('a review after the step that rejects it: the step already ran and its cost stays, waiting and after', async () => {
        const def = flow([{ id: 'pay', agent: 'x', prompt: 'p', gate: { approval: 'human' } }]);
        const store = new MemoryApprovalStore();
        const journal = new MemoryRunJournal();
        const executor: StepExecutor = { run: async () => ({ content: 'proposal', costUsd: 0.7 }) };
        const approvals = { store, when: 'after' as const };
        const first = await runFlow(def, { executor, journal, runId: 'r1', approvals });
        expect(first.status).toBe('awaiting_approval');
        expect((await journal.get('r1'))!.steps.pay.costUsd).toBeCloseTo(0.7);   // kept while it waits
        const h = createApprovalHandler(store);
        const [waiting] = await h.list({ status: 'pending' });
        await h.decide(waiting.id, { decision: 'reject', by: human, reason: 'no' });
        const second = await runFlow(def, { executor, journal, runId: 'r1', approvals });
        expect(second.status).toBe('rejected');
        expect(second.steps.pay.costUsd).toBeCloseTo(0.7);
        expect(second.costUsd).toBeCloseTo(0.7);
        expect((await journal.get('r1'))!.costUsd).toBeCloseTo(0.7);
    });

    it('a review after the step that approves it: counted once, not again when it resumes', async () => {
        const def = flow([{ id: 'pay', agent: 'x', prompt: 'p', gate: { approval: 'human' } }]);
        const store = new MemoryApprovalStore();
        const journal = new MemoryRunJournal();
        const executor: StepExecutor = { run: async () => ({ content: 'proposal', costUsd: 0.7 }) };
        const approvals = { store, when: 'after' as const };
        await runFlow(def, { executor, journal, runId: 'r1', approvals });
        const h = createApprovalHandler(store);
        await h.decide((await h.list({ status: 'pending' }))[0].id, { decision: 'approve', by: human });
        const r = await runFlow(def, { executor, journal, runId: 'r1', approvals });
        expect(r.status).toBe('completed');
        expect(r.costUsd).toBeCloseTo(0.7);
    });

    it('a step cut off by a cancellation that reports what it spent: in the run and the journal, with no result', async () => {
        const journal = new MemoryRunJournal();
        const ctl = new AbortController();
        const executor: StepExecutor = {
            run: (_s, input) => new Promise((_, reject) => {
                input.signal.addEventListener('abort', () => reject(new StepFailure('cancelled', { costUsd: 0.2 })), { once: true });
                setTimeout(() => ctl.abort(), 5);
            }),
        };
        const r = await runFlow(flow([{ id: 'a', agent: 'x', prompt: 'a' }]), { executor, journal, runId: 'r1', signal: ctl.signal });
        expect(r.status).toBe('cancelled');
        expect(r.steps.a).toBeUndefined();
        expect(r.costUsd).toBeCloseTo(0.2);
        expect((await journal.get('r1'))!.steps.a.costUsd).toBeCloseTo(0.2);
    });

    it('the compensations count, whether they succeed or fail', async () => {
        const executor: StepExecutor = {
            run: async s => {
                if (s.id === 'a') throw new StepFailure('a failed', { costUsd: 0.1 });
                if (s.id === 'a:compensation') return { content: 'undone', costUsd: 0.05 };
                return { content: 'ok' };
            },
        };
        const def = flow([{ id: 'a', agent: 'x', prompt: 'a' }], { compensation: [{ on: 'a.failed', agent: 'fixer', prompt: 'undo' }] });
        const r = await runFlow(def, { executor });
        expect(r.compensations[0]).toMatchObject({ status: 'completed', costUsd: 0.05 });
        expect(r.costUsd).toBeCloseTo(0.15);

        const failing: StepExecutor = { run: async s => { throw new StepFailure(`${s.id} failed`, { costUsd: s.id === 'a' ? 0.1 : 0.02 }); } };
        const r2 = await runFlow(def, { executor: failing });
        expect(r2.compensations[0]).toMatchObject({ status: 'failed', costUsd: 0.02 });
        expect(r2.costUsd).toBeCloseTo(0.12);
    });
});

describe('the cost of a step adds up all its attempts', () => {
    it('fails spending, the run is resumed, it succeeds: the step costs both attempts, and so does the finished run read back', async () => {
        const journal = new MemoryRunJournal();
        let calls = 0;
        const executor: StepExecutor = {
            run: async () => { calls++; if (calls === 1) throw new StepFailure('first try failed', { costUsd: 0.4 }); return { content: 'ok', costUsd: 0.1 }; },
        };
        const def = flow([{ id: 'a', agent: 'x', prompt: 'a' }]);
        expect((await runFlow(def, { executor, journal, runId: 'r1' })).costUsd).toBeCloseTo(0.4);
        const resumed = await runFlow(def, { executor, journal, runId: 'r1' });
        expect(resumed.status).toBe('completed');
        expect(resumed.steps.a.costUsd).toBeCloseTo(0.5);
        expect(resumed.costUsd).toBeCloseTo(0.5);
        expect((await journal.get('r1'))!.steps.a).toMatchObject({ status: 'done', attempt: 2 });
        expect((await journal.get('r1'))!.costUsd).toBeCloseTo(0.5);
        // Finished: read from the journal without running anything.
        const again = await runFlow(def, { executor, journal, runId: 'r1' });
        expect(calls).toBe(2);
        expect(again.costUsd).toBeCloseTo(0.5);
        expect(again.steps.a.costUsd).toBeCloseTo(0.5);
    });

    it('a step that spent and then is rejected before it runs again keeps the earlier cost', async () => {
        const journal = new MemoryRunJournal();
        const def = flow([{ id: 'a', agent: 'x', prompt: 'a', gate: { approval: 'human' } }]);
        const failing: StepExecutor = { run: async () => { throw new StepFailure('failed', { costUsd: 0.3 }); } };
        await runFlow(def, { executor: failing, journal, runId: 'r1', approve: async () => true });
        const r = await runFlow(def, { executor: failing, journal, runId: 'r1', approve: async () => false });
        expect(r.steps.a).toMatchObject({ status: 'rejected', costUsd: 0.3 });
        expect(r.costUsd).toBeCloseTo(0.3);
    });
});
