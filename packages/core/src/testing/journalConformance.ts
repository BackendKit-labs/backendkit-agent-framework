import assert from 'node:assert/strict';
import { compareJournalRuns, iterateJournalRuns, journalCursor } from '../flow/journal';
import type { JournalCursor, RunJournal } from '../flow/journal';

/**
 * A battery every `RunJournal` must pass (SPEC-0028 F0). It exercises the contract directly, with no flow engine: what
 * `begin`, `step`, `update`, `claim`, `get` and `list` promise, so a new journal (SQL, a cloud store) is implemented against
 * this and not against the quirks of another journal.
 *
 * The cases throw plain errors (`node:assert`), so they work under any test runner. `journalConformance` registers them with
 * the global `describe` and `it` (jest, vitest with globals); `journalConformanceCases` returns them for any other runner.
 */
export interface JournalConformanceOptions {
    /**
     * A journal over the storage under test. Called many times: for journals that persist (file, ndjson, redis, sql) every call
     * must return an object over the SAME storage, and `shared` must be true. Cases never reuse a run id, flow or tenant, so one
     * storage serves the whole battery; the caller cleans it up.
     */
    make(): RunJournal | Promise<RunJournal>;
    /** Two journals from `make()` see each other's runs (anything but an in-memory journal). Default true. */
    shared?: boolean;
    /** A claim that is not renewed expires after its TTL. False for a journal that frees a claim when its holder is gone (ndjson). Default true. */
    expiresByTtl?: boolean;
    /**
     * One journal object owns the writes of a run: another object that writes to it after the first one wrote gets a
     * `JournalConflict` (SPEC-0024, SPEC-0028 D5) instead of both appending. True for ndjson and for the SQL journals.
     * Whatever a journal does, an acknowledged write is never lost. Default false.
     */
    exclusiveWriter?: boolean;
    /** Ids that are not safe as a file or key name (`../escape`) are rejected. Default false. */
    rejectsUnsafeIds?: boolean;
    /** Time limit of each case, in ms. A journal that writes a file per event needs room when the machine is busy. Default 30000. */
    timeoutMs?: number;
}

export interface JournalConformanceCase { name: string; run(): Promise<void> }

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

export function journalConformanceCases(opts: JournalConformanceOptions): JournalConformanceCase[] {
    const shared = opts.shared ?? true;
    const expiresByTtl = opts.expiresByTtl ?? true;
    let n = 0;
    // Unique per case and per call: runs of other cases never show up in a `list` filtered by this flow or tenant. Fixed width, so
    // an id made later is also greater as a string: runs begun in the same millisecond are listed in the order they were made.
    const uid = (what: string): string => `${what}-${Date.now().toString(36).padStart(9, '0')}-${(n++).toString(36).padStart(6, '0')}`;
    const fresh = async () => ({ journal: await opts.make(), runId: uid('run'), flow: uid('flow'), tenantId: uid('tenant') });

    const cases: JournalConformanceCase[] = [
        {
            name: 'get of a run that does not exist is undefined',
            async run() {
                const { journal, runId } = await fresh();
                assert.equal(await journal.get(runId), undefined);
            },
        },
        {
            name: 'begin creates a running run with its flow, preview and tenant',
            async run() {
                const { journal, runId, flow, tenantId } = await fresh();
                await journal.begin({ runId, flow, inputPreview: 'the input', tenantId });
                const run = await journal.get(runId);
                assert.ok(run, 'the run exists after begin');
                assert.equal(run.runId, runId);
                assert.equal(run.flow, flow);
                assert.equal(run.tenantId, tenantId);
                assert.equal(run.inputPreview, 'the input');
                assert.equal(run.status, 'running');
                assert.deepEqual(run.steps, {});
                assert.deepEqual(run.transitions, []);
                assert.ok(run.startedAt && run.updatedAt, 'startedAt and updatedAt are set');
                assert.equal(run.finishedAt, undefined);
            },
        },
        {
            name: 'begin of an id that already exists fails and leaves the run as it was',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: 'first' });
                await assert.rejects(journal.begin({ runId, flow, inputPreview: 'second' }));
                assert.equal((await journal.get(runId))!.inputPreview, 'first');
            },
        },
        {
            name: 'step and update on a run that does not exist fail and create nothing',
            async run() {
                const { journal, runId } = await fresh();
                await assert.rejects(journal.step(runId, 'a', { status: 'running', attempt: 1 }));
                await assert.rejects(journal.update(runId, { status: 'failed' }));
                assert.equal(await journal.get(runId), undefined);
            },
        },
        {
            name: 'step patches merge: a later patch changes only the fields it names',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                await journal.step(runId, 'a', { status: 'running', attempt: 1 });
                await journal.step(runId, 'a', { status: 'done', output: 'out-a', costUsd: 0.25 });
                const a = (await journal.get(runId))!.steps.a;
                assert.equal(a.status, 'done');
                assert.equal(a.output, 'out-a');
                assert.equal(a.attempt, 1, 'attempt survives a patch that does not name it');
                assert.equal(a.costUsd, 0.25);
                assert.ok(a.at);
                await journal.step(runId, 'a', { status: 'failed', error: 'boom', attempt: 2 });
                const again = (await journal.get(runId))!.steps.a;
                assert.equal(again.status, 'failed');
                assert.equal(again.error, 'boom');
                assert.equal(again.attempt, 2);
                assert.equal(again.output, 'out-a', 'output survives a patch that does not name it');
            },
        },
        {
            name: 'transitions accumulate in the order they were written, across steps and updates',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                const t = (stepId: string, event: 'started' | 'completed') => ({ at: new Date().toISOString(), stepId, event });
                await journal.step(runId, 'a', { status: 'running', attempt: 1, transitions: [t('a', 'started')] });
                await journal.step(runId, 'b', { status: 'running', attempt: 1, transitions: [t('b', 'started')] });
                await journal.update(runId, { transitions: [t('a', 'completed')] });
                const run = (await journal.get(runId))!;
                assert.deepEqual(run.transitions.map(x => `${x.stepId}:${x.event}`), ['a:started', 'b:started', 'a:completed']);
            },
        },
        {
            name: 'update sets the status; only a terminal status sets finishedAt',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                await journal.update(runId, { status: 'paused' });
                let run = (await journal.get(runId))!;
                assert.equal(run.status, 'paused');
                assert.equal(run.finishedAt, undefined);
                await journal.update(runId, { status: 'failed', error: 'down', costUsd: 1.5 });
                run = (await journal.get(runId))!;
                assert.equal(run.status, 'failed');
                assert.equal(run.error, 'down');
                assert.equal(run.costUsd, 1.5);
                assert.ok(run.finishedAt, 'a terminal status sets finishedAt');
            },
        },
        {
            name: 'waiting is set by an update and cleared by null',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                await journal.update(runId, { status: 'awaiting_approval', waiting: { stepId: 'pay', approvalId: 'ap-1', criteria: ['amount'] } });
                assert.deepEqual((await journal.get(runId))!.waiting, { stepId: 'pay', approvalId: 'ap-1', criteria: ['amount'] });
                await journal.update(runId, { status: 'running', waiting: null });
                assert.equal((await journal.get(runId))!.waiting, undefined);
            },
        },
        {
            name: 'list filters by status, flow and tenant, and combines the filters',
            async run() {
                const { journal, flow, tenantId } = await fresh();
                const other = uid('tenant');
                const a = uid('run'); const b = uid('run'); const c = uid('run');
                await journal.begin({ runId: a, flow, inputPreview: '', tenantId });
                await journal.begin({ runId: b, flow, inputPreview: '', tenantId });
                await journal.begin({ runId: c, flow, inputPreview: '', tenantId: other });
                await journal.update(b, { status: 'done' });
                const ids = async (f: Parameters<RunJournal['list']>[0]) => (await journal.list(f)).map(r => r.runId).sort();
                assert.deepEqual(await ids({ flow }), [a, b, c].sort());
                assert.deepEqual(await ids({ flow, tenantId }), [a, b].sort());
                assert.deepEqual(await ids({ flow, tenantId: other }), [c]);
                assert.deepEqual(await ids({ flow, status: ['done'] }), [b]);
                assert.deepEqual(await ids({ flow, status: ['done', 'running'], tenantId }), [a, b].sort());
                assert.deepEqual(await ids({ flow, status: ['failed'] }), []);
                assert.deepEqual(await ids({ flow: uid('flow') }), []);
            },
        },
        {
            name: 'list pages (B-19): limit gives the oldest first, after continues where the page ended, with no repeat and no gap',
            async run() {
                const { journal, flow } = await fresh();
                const ids: string[] = [];
                for (let i = 0; i < 7; i++) { const id = uid('run'); ids.push(id); await journal.begin({ runId: id, flow, inputPreview: '' }); await sleep(2); }
                const all = (await journal.list({ flow })).map(r => r.runId);
                assert.deepEqual(all, ids, 'without limit: every run, oldest first');
                const seen: string[] = [];
                const sizes: number[] = [];
                let after: JournalCursor | undefined;
                for (let guard = 0; guard < 10; guard++) {
                    const page = await journal.list({ flow, limit: 3, ...(after ? { after } : {}) });
                    sizes.push(page.length);
                    seen.push(...page.map(r => r.runId));
                    if (page.length < 3) break;
                    after = journalCursor(page[page.length - 1]);
                }
                assert.deepEqual(sizes, [3, 3, 1]);
                assert.deepEqual(seen, ids, 'the pages put together are the whole list, in order');
                const last = (await journal.list({ flow }))[6];
                assert.deepEqual(await journal.list({ flow, limit: 3, after: journalCursor(last) }), [], 'after the last run: nothing');
                assert.deepEqual((await journal.list({ flow, limit: 100 })).map(r => r.runId), ids, 'a limit larger than the runs: all of them');
            },
        },
        {
            name: 'list pages: runs started in the same instant are ordered by run id code unit by code unit (not by locale), and paging one by one walks them all',
            async run() {
                const { journal, flow } = await fresh();
                // The clock is held still while they begin, so all share one startedAt; the ids are created against their order. By
                // code unit: digits, then upper case, then lower case. A locale collation (Postgres's default) would give 0, a, A, b, B, Z.
                const base = uid('run');
                const ids = ['b-', 'B_', 'a_', 'A-', 'Z_', '0-'].map(p => `${p}${base}`);
                const instant = new Date().toISOString();
                const real = Date.prototype.toISOString;
                Date.prototype.toISOString = function frozen() { return instant; };
                try {
                    for (const runId of ids) await journal.begin({ runId, flow, inputPreview: '' });
                } finally {
                    Date.prototype.toISOString = real;
                }
                const all = await journal.list({ flow });
                assert.equal(all.length, 6);
                assert.ok(all.every(r => r.startedAt === instant), 'the runs share one startedAt');
                assert.deepEqual(all.map(r => r.runId), ['0-', 'A-', 'B_', 'Z_', 'a_', 'b-'].map(p => `${p}${base}`), 'ties broken by runId, code unit by code unit');
                assert.deepEqual(all.map(r => r.runId), [...all].sort(compareJournalRuns).map(r => r.runId));
                const walked: string[] = [];
                let after: JournalCursor | undefined;
                for (let guard = 0; guard < 10; guard++) {
                    const page = await journal.list({ flow, limit: 1, ...(after ? { after } : {}) });
                    if (page.length === 0) break;
                    walked.push(page[0].runId);
                    after = journalCursor(page[0]);
                }
                assert.deepEqual(walked, all.map(r => r.runId));
            },
        },
        {
            name: 'list pages with filters: only the runs that match fill a page',
            async run() {
                const { journal, flow, tenantId } = await fresh();
                const other = uid('tenant');
                const mine: string[] = [];
                for (let i = 0; i < 6; i++) {
                    const runId = uid('run');
                    const t = i % 2 === 0 ? tenantId : other;
                    await journal.begin({ runId, flow, inputPreview: '', tenantId: t });
                    if (t === tenantId) mine.push(runId);
                    if (i === 4) await journal.update(runId, { status: 'done' });
                    await sleep(2);
                }
                const first = await journal.list({ flow, tenantId, limit: 2 });
                assert.deepEqual(first.map(r => r.runId), mine.slice(0, 2));
                const second = await journal.list({ flow, tenantId, limit: 2, after: journalCursor(first[1]) });
                assert.deepEqual(second.map(r => r.runId), mine.slice(2));
                const running = await journal.list({ flow, tenantId, status: ['running'], limit: 5 });
                assert.deepEqual(running.map(r => r.runId), mine.slice(0, 2), 'the status filter applies before the limit');
                assert.deepEqual(await journal.list({ flow, status: [], limit: 2 }), []);
            },
        },
        {
            name: 'list pages: a cursor need not be a run that exists; it is a point in the order',
            async run() {
                const { journal, flow } = await fresh();
                const ids = [uid('run'), uid('run'), uid('run')];
                for (const runId of ids) { await journal.begin({ runId, flow, inputPreview: '' }); await sleep(2); }
                const all = await journal.list({ flow });
                assert.deepEqual((await journal.list({ flow, after: { startedAt: '', runId: '' } })).map(r => r.runId), ids, 'before everything');
                assert.deepEqual(await journal.list({ flow, after: { startedAt: '9999', runId: '' } }), [], 'after everything');
                // Same instant as the second run, an id before every id: the second run, the third, and any run that shares its instant.
                const point = { startedAt: all[1].startedAt, runId: '' };
                const mid = await journal.list({ flow, after: point });
                assert.deepEqual(mid.map(r => r.runId), all.filter(r => r.startedAt >= point.startedAt).map(r => r.runId));
                assert.ok(mid.map(r => r.runId).includes(ids[1]) && mid.map(r => r.runId).includes(ids[2]));
                // A cursor without limit: every run after it.
                assert.deepEqual((await journal.list({ flow, after: journalCursor(all[0]) })).map(r => r.runId), ids.slice(1));
            },
        },
        {
            name: 'list rejects a limit that is not a positive integer and an after that is not a cursor',
            async run() {
                const { journal, flow } = await fresh();
                for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
                    await assert.rejects(Promise.resolve().then(() => journal.list({ flow, limit })), `limit ${limit} is rejected`);
                }
                await assert.rejects(Promise.resolve().then(() => journal.list({ flow, after: { startedAt: 1 } as unknown as JournalCursor })));
            },
        },
        {
            name: 'iterateJournalRuns reads every match one page at a time',
            async run() {
                const { journal, flow } = await fresh();
                const ids: string[] = [];
                for (let i = 0; i < 5; i++) { const id = uid('run'); ids.push(id); await journal.begin({ runId: id, flow, inputPreview: '' }); await sleep(2); }
                const seen: string[] = [];
                for await (const run of iterateJournalRuns(journal, { flow }, 2)) seen.push(run.runId);
                assert.deepEqual(seen, ids);
            },
        },
        {
            name: 'list returns the runs oldest first',
            async run() {
                const { journal, flow } = await fresh();
                const ids = [uid('run'), uid('run'), uid('run')];
                for (const runId of ids) { await journal.begin({ runId, flow, inputPreview: '' }); await sleep(5); }
                assert.deepEqual((await journal.list({ flow })).map(r => r.runId), ids);
            },
        },
        {
            name: 'writers that run at the same time never lose an event',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                await Promise.all(Array.from({ length: 20 }, (_, i) => journal.step(runId, `s${i}`, { status: 'done', attempt: 1 })));
                assert.equal(Object.keys((await journal.get(runId))!.steps).length, 20);
            },
        },
        {
            name: 'claim is exclusive while valid, the same owner can take it again, and release frees it',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                const first = await journal.claim(runId, 'a', 60_000);
                assert.ok(first, 'a free run can be claimed');
                assert.equal(await journal.claim(runId, 'b', 60_000), null, 'another owner is refused while the claim is valid');
                const renewed = await journal.claim(runId, 'a', 60_000);
                assert.ok(renewed, 'the owner can renew its own claim');
                await renewed();
                const second = await journal.claim(runId, 'b', 60_000);
                assert.ok(second, 'after the release another owner takes it');
                await second();
            },
        },
        {
            name: 'a release from a holder that no longer holds the claim does not free the new one',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                const stale = await journal.claim(runId, 'a', 60_000);
                assert.ok(stale);
                await stale();
                const current = await journal.claim(runId, 'b', 60_000);
                assert.ok(current);
                await stale(); // already released: must not take b's claim away
                assert.equal(await journal.claim(runId, 'c', 60_000), null, 'b still holds it');
                await current();
            },
        },
    ];

    if (expiresByTtl) {
        cases.push({
            name: 'a claim that is not renewed expires after its TTL',
            async run() {
                const { journal, runId, flow } = await fresh();
                await journal.begin({ runId, flow, inputPreview: '' });
                // Wall-clock margins wide enough for a slow disk or a busy machine: the claim of 'a' must still be valid when 'b'
                // tries, so 'b' is only held to be refused if it asked within the TTL.
                const ttl = 300;
                const t0 = Date.now();
                assert.ok(await journal.claim(runId, 'a', ttl));
                const early = await journal.claim(runId, 'b', 60_000);
                if (Date.now() - t0 < ttl) assert.equal(early, null);
                else await early?.();
                await sleep(ttl + 400);
                const taken = await journal.claim(runId, 'b', 60_000);
                assert.ok(taken, 'the expired claim is free');
                await taken();
            },
        });
    }

    if (shared) {
        cases.push(
            {
                name: 'a run written through one journal object is read through another over the same storage',
                async run() {
                    const { journal, runId, flow } = await fresh();
                    await journal.begin({ runId, flow, inputPreview: 'p' });
                    await journal.step(runId, 'a', { status: 'done', output: 'out', attempt: 1 });
                    const other = await opts.make();
                    const run = await other.get(runId);
                    assert.equal(run?.steps.a?.output, 'out');
                    assert.ok((await other.list({ flow })).some(r => r.runId === runId));
                },
            },
            {
                name: 'journal objects over the same storage race for a claim: exactly one wins',
                async run() {
                    const { journal, runId, flow } = await fresh();
                    await journal.begin({ runId, flow, inputPreview: '' });
                    const journals = await Promise.all(Array.from({ length: 8 }, () => opts.make()));
                    const claims = await Promise.all(journals.map((j, i) => j.claim(runId, `p${i}`, 60_000)));
                    const won = claims.filter((c): c is () => Promise<void> => c !== null);
                    assert.equal(won.length, 1);
                    await won[0]();
                },
            },
            {
                name: opts.exclusiveWriter
                    ? 'journal objects over the same storage that write at the same time: a write is acknowledged or refused with JournalConflict, and an acknowledged write is never lost'
                    : 'journal objects over the same storage that write at the same time never lose an event',
                async run() {
                    const { journal, runId, flow } = await fresh();
                    await journal.begin({ runId, flow, inputPreview: '' });
                    const journals = await Promise.all(Array.from({ length: 4 }, () => opts.make()));
                    const results = await Promise.allSettled(
                        Array.from({ length: 20 }, (_, i) => journals[i % 4].step(runId, `s${i}`, { status: 'done', attempt: 1 })),
                    );
                    const written = (await journal.get(runId))!.steps;
                    results.forEach((r, i) => {
                        if (r.status === 'fulfilled') {
                            assert.ok(written[`s${i}`], `s${i} was acknowledged and is missing`);
                        } else {
                            assert.ok(opts.exclusiveWriter, `a concurrent write was refused: ${String(r.reason)}`);
                            assert.equal((r.reason as Error).name, 'JournalConflict', `refused with something other than JournalConflict: ${String(r.reason)}`);
                        }
                    });
                    assert.ok(results.some(r => r.status === 'fulfilled'), 'at least one write is acknowledged');
                },
            },
        );
    }

    if (opts.rejectsUnsafeIds) {
        cases.push({
            name: 'an id that is not safe as a file or key name is rejected, not written',
            async run() {
                const { journal, flow } = await fresh();
                await assert.rejects(journal.begin({ runId: '../escape', flow, inputPreview: '' }));
                await assert.rejects(journal.get('../escape'));
            },
        });
    }

    return cases;
}

/** Registers the battery with the global `describe` and `it` (jest, vitest with globals). */
export function journalConformance(name: string, opts: JournalConformanceOptions): void {
    describe(`${name}: RunJournal conformance`, () => {
        for (const c of journalConformanceCases(opts)) it(c.name, c.run, opts.timeoutMs ?? 30_000);
    });
}
