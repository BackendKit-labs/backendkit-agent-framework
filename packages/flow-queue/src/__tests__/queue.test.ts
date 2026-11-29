import type { FlowStep } from '@backendkit-labs/agent-core';

const adds: any[] = [];
let finish: (() => Promise<any>) | undefined;
let removed = 0;
/** What the queue says about a job when it is looked at (the polling fallback). */
let polled: { completed?: unknown; failed?: string; progress?: unknown } | undefined;
const workerHandlers: { fn?: (job: any) => Promise<any>; opts?: any; name?: string }[] = [];

jest.mock('ioredis', () => ({ Redis: jest.fn().mockImplementation(() => ({ disconnect: jest.fn() })) }));
jest.mock('bullmq', () => ({
    Queue: jest.fn().mockImplementation((name: string) => ({
        name,
        add: jest.fn(async (_n: string, data: any, opts: any) => {
            adds.push({ name, data, opts });
            return { id: opts.jobId, remove: async () => { removed++; }, waitUntilFinished: () => finish!() };
        }),
        getJob: jest.fn(async () => polled ? ({
            isCompleted: async () => polled!.completed !== undefined, returnvalue: polled!.completed,
            isFailed: async () => polled!.failed !== undefined, failedReason: polled!.failed, progress: polled!.progress,
        }) : undefined),
        close: jest.fn(async () => undefined),
    })),
    QueueEvents: jest.fn().mockImplementation(() => ({ close: jest.fn(async () => undefined) })),
    Worker: jest.fn().mockImplementation((name: string, fn: any, opts: any) => {
        workerHandlers.push({ name, fn, opts });
        return { on: jest.fn(), close: jest.fn(async () => undefined) };
    }),
}));

import { QueueStepExecutor, createStepWorker } from '../index';

const step = { id: 's1', agent: 'writer', prompt: 'p' } as unknown as FlowStep;
const input = (signal = new AbortController().signal) => ({ prompt: 'hi', context: 'c', idempotencyKey: 'r:s1:1', signal });

beforeEach(() => { polled = undefined; adds.length = 0; removed = 0; workerHandlers.length = 0; });

describe('QueueStepExecutor', () => {
    it('enqueues on flow.<agent> with the idempotency key as job id and returns the output', async () => {
        finish = async () => ({ content: 'done' });
        const ex = new QueueStepExecutor({ redis: 'redis://x' });
        await expect(ex.run(step, input())).resolves.toEqual({ content: 'done' });
        expect(adds[0].name).toBe('flow.writer');
        expect(adds[0].opts.jobId).toBe('r%3As1%3A1');
        expect(adds[0].opts.attempts).toBe(1);
        expect(adds[0].data).toMatchObject({ prompt: 'hi', context: 'c', idempotencyKey: 'r:s1:1' });
        await ex.close();
    });

    it('propagates a worker failure', async () => {
        finish = async () => { throw new Error('boom'); };
        const ex = new QueueStepExecutor({ redis: 'redis://x' });
        await expect(ex.run(step, input())).rejects.toThrow('boom');
    });

    it('rejects and removes the job when the run is cancelled', async () => {
        finish = () => new Promise(() => undefined);
        const ex = new QueueStepExecutor({ redis: 'redis://x', prefix: 'q' });
        const ac = new AbortController();
        const p = ex.run(step, input(ac.signal));
        await new Promise(r => setImmediate(r));
        ac.abort();
        await expect(p).rejects.toThrow('cancelled');
        expect(removed).toBe(1);
        expect(adds[0].name).toBe('q.writer');
    });

    it('a cancel that arrives while the job is being added is not lost: the job is removed and the step does not wait (audit B-23)', async () => {
        finish = () => new Promise(() => undefined);    // a worker would take it and run it: it must not get the chance
        const ac = new AbortController();
        const { Queue } = jest.requireMock('bullmq') as { Queue: jest.Mock };
        Queue.mockImplementationOnce((name: string) => ({
            name,
            add: jest.fn(async (_n: string, data: any, opts: any) => {
                adds.push({ name, data, opts });
                ac.abort();                              // the run is cancelled during the round trip to Redis
                return { id: opts.jobId, remove: async () => { removed++; }, waitUntilFinished: () => finish!() };
            }),
            getJob: jest.fn(async () => undefined),
            close: jest.fn(async () => undefined),
        }));
        await expect(new QueueStepExecutor({ redis: 'redis://x', pollMs: 0 }).run(step, input(ac.signal))).rejects.toThrow('cancelled');
        expect(removed).toBe(1);
    });

    it('does not enqueue when already cancelled', async () => {
        const ac = new AbortController(); ac.abort();
        await expect(new QueueStepExecutor({ redis: 'redis://x' }).run(step, input(ac.signal))).rejects.toThrow('cancelled');
        expect(adds).toHaveLength(0);
    });
});

describe('a job whose end was never announced', () => {
    // BullMQ delivers the end of a job through an event stream; one announced before a new QueueEvents starts reading is lost.
    const never = () => new Promise<never>(() => undefined);

    it('is found by looking at the job, instead of waiting until the timeout', async () => {
        finish = never; polled = { completed: { content: 'found it' } };
        const ex = new QueueStepExecutor({ redis: 'redis://x', timeoutMs: 60_000, pollMs: 10 });
        await expect(ex.run(step, input())).resolves.toEqual({ content: 'found it' });
        await ex.close();
    });

    it('a failure found by looking at the job rejects with its reason', async () => {
        finish = never; polled = { failed: 'boom in the worker' };
        const ex = new QueueStepExecutor({ redis: 'redis://x', timeoutMs: 60_000, pollMs: 10 });
        await expect(ex.run(step, input())).rejects.toThrow('boom in the worker');
    });

    it('keeps waiting while the job has not finished, and the announcement still wins when it does arrive', async () => {
        finish = async () => { await new Promise(r => setTimeout(r, 40)); return { content: 'announced' }; };
        polled = {}; // the job exists and is not finished
        const ex = new QueueStepExecutor({ redis: 'redis://x', pollMs: 10 });
        await expect(ex.run(step, input())).resolves.toEqual({ content: 'announced' });
    });

    it('polling can be turned off', async () => {
        finish = async () => ({ content: 'announced' }); polled = { completed: { content: 'polled' } };
        const ex = new QueueStepExecutor({ redis: 'redis://x', pollMs: 0 });
        await expect(ex.run(step, input())).resolves.toEqual({ content: 'announced' });
    });
});

describe('createStepWorker', () => {
    it('serves one queue per agent and runs the step through the executor', async () => {
        const run = jest.fn(async () => ({ content: 'ok', costUsd: 1 }));
        const w = createStepWorker({ redis: 'redis://x', agents: ['a', 'b'], executor: { run }, concurrency: 2 });
        expect(workerHandlers.map(h => h.name)).toEqual(['flow.a', 'flow.b']);
        expect(workerHandlers[0].opts.concurrency).toBe(2);
        const out = await workerHandlers[0].fn!({ data: { step, prompt: 'hi', context: 'c', idempotencyKey: 'k' } });
        expect(out).toEqual({ content: 'ok', costUsd: 1 });
        expect(run).toHaveBeenCalledWith(step, expect.objectContaining({ prompt: 'hi', idempotencyKey: 'k' }));
        await w.close();
    });
});

describe('jobIdFor', () => {
    it('never gives two different idempotency keys the same job id', () => {
        const { jobIdFor } = require('../index');
        expect(jobIdFor('a_b:c:1')).not.toBe(jobIdFor('a:b_c:1'));
        expect(jobIdFor('a%3Ab')).not.toBe(jobIdFor('a:b'));
        expect(jobIdFor('r:s1:1')).not.toContain(':');
    });
});

describe('the cost of a step that fails on a worker (audit B-13)', () => {
    it('the worker keeps what a failed attempt spent in the progress of the job, and adds it to the next attempt', async () => {
        const { StepFailure } = jest.requireActual('@backendkit-labs/agent-core') as typeof import('@backendkit-labs/agent-core');
        let attempt = 0;
        const run = jest.fn(async () => { attempt++; if (attempt === 1) throw new StepFailure('first failed', { costUsd: 0.4 }); return { content: 'ok', costUsd: 0.1 }; });
        createStepWorker({ redis: 'redis://x', agents: ['a'], executor: { run } });
        const job: { data: unknown; progress: unknown; updateProgress: (p: unknown) => Promise<void> } = {
            data: { step, prompt: 'hi', idempotencyKey: 'k' }, progress: 0,
            updateProgress: async p => { job.progress = p; },
        };
        await expect(workerHandlers[0].fn!(job)).rejects.toThrow('first failed');
        expect(job.progress).toEqual({ costUsd: 0.4 });
        const out = await workerHandlers[0].fn!(job);   // BullMQ retries the same job
        expect(out.costUsd).toBeCloseTo(0.5);
    });

    it('an error without a cost leaves the progress alone', async () => {
        createStepWorker({ redis: 'redis://x', agents: ['a'], executor: { run: async () => { throw new Error('down'); } } });
        const updateProgress = jest.fn(async () => undefined);
        await expect(workerHandlers[0].fn!({ data: { step, prompt: 'p', idempotencyKey: 'k' }, progress: 0, updateProgress })).rejects.toThrow('down');
        expect(updateProgress).not.toHaveBeenCalled();
    });

    it('the executor that waits for the job rethrows the failure with the cost the worker kept', async () => {
        const ex = new QueueStepExecutor({ redis: 'redis://x', pollMs: 0 });
        finish = async () => { throw new Error('the model answered garbage'); };
        polled = { progress: { costUsd: 0.4 } };
        const err = await ex.run(step, input()).catch(e => e);
        expect(err).toMatchObject({ name: 'StepFailure', message: 'the model answered garbage', costUsd: 0.4 });
        polled = { progress: 3 };   // a number, as BullMQ allows: not a cost
        const plain = await ex.run(step, input()).catch(e => e);
        expect(plain.name).toBe('Error');
        expect(plain.costUsd).toBeUndefined();
    });
});
