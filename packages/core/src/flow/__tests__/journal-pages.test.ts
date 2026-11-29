/** Audit B-19: the helpers behind the pages of `RunJournal.list`. The journals themselves run the shared battery (journalConformance). */
import { checkListFilter, compareJournalRuns, iterateJournalRuns, journalCursor, journalPage, MemoryRunJournal } from '../journal';
import type { JournalListFilter, JournalRun } from '../journal';

const run = (runId: string, startedAt: string): JournalRun => ({
    runId, flow: 'f', startedAt, updatedAt: startedAt, status: 'running', inputPreview: '', steps: {}, transitions: [],
});

describe('compareJournalRuns', () => {
    it('orders by startedAt, then by runId code unit by code unit, not by locale', () => {
        const t = '2026-01-01T00:00:00.000Z';
        const runs = [run('b', t), run('B', t), run('a', '2025-12-31T23:59:59.999Z'), run('A', t), run('0', t)];
        expect([...runs].sort(compareJournalRuns).map(r => r.runId)).toEqual(['a', '0', 'A', 'B', 'b']);
        expect(['b', 'B', 'A'].sort((x, y) => x.localeCompare(y))).not.toEqual(['A', 'B', 'b']);   // what a locale order would give
    });
});

describe('journalPage', () => {
    const runs = ['2026-01-03', '2026-01-01', '2026-01-02', '2026-01-04'].map((d, i) => run(`r${i}`, `${d}T00:00:00.000Z`));
    const ids = (f: JournalListFilter) => journalPage(runs, f).map(r => r.runId);

    it('sorts, skips up to the cursor and keeps the first limit', () => {
        expect(ids({})).toEqual(['r1', 'r2', 'r0', 'r3']);
        expect(ids({ limit: 2 })).toEqual(['r1', 'r2']);
        expect(ids({ limit: 2, after: journalCursor(runs[2]) })).toEqual(['r0', 'r3']);
        expect(ids({ after: journalCursor(runs[3]) })).toEqual([]);
    });

    it('does not reorder the array it is given', () => {
        journalPage(runs, { limit: 1 });
        expect(runs.map(r => r.runId)).toEqual(['r0', 'r1', 'r2', 'r3']);
    });
});

describe('checkListFilter', () => {
    it.each([0, -3, 2.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])('rejects limit %p', limit => {
        expect(() => checkListFilter({ limit })).toThrow(RangeError);
    });
    it.each([null, 'x', { startedAt: 'a' }, { runId: 'r' }, { startedAt: 1, runId: 'r' }])('rejects after %p', after => {
        expect(() => checkListFilter({ after } as unknown as JournalListFilter)).toThrow(TypeError);
    });
    it('accepts no filter, a positive limit and a cursor', () => {
        expect(() => checkListFilter()).not.toThrow();
        expect(() => checkListFilter({ limit: 1, after: { startedAt: '', runId: '' } })).not.toThrow();
    });
});

describe('iterateJournalRuns', () => {
    it('reads pages of pageSize until a short page, and yields every run once, in order', async () => {
        const journal = new MemoryRunJournal();
        for (let i = 0; i < 7; i++) await journal.begin({ runId: `r${i}`, flow: i % 2 ? 'odd' : 'even', inputPreview: '' });
        const spy = jest.spyOn(journal, 'list');
        const seen: string[] = [];
        for await (const r of iterateJournalRuns(journal, { flow: 'even' }, 2)) seen.push(r.runId);
        const expected = (await journal.list({ flow: 'even' })).map(r => r.runId);
        expect(seen).toEqual(expected);
        expect(seen).toHaveLength(4);
        // Pages of 2: [2], [2], then an empty one ends it (4 runs, a multiple of the page size).
        expect(spy.mock.calls.slice(0, 3).map(([f]) => f?.limit)).toEqual([2, 2, 2]);
        expect(spy.mock.calls[0][0]?.after).toBeUndefined();
        expect(spy.mock.calls[1][0]?.after).toEqual(journalCursor((await journal.get(expected[1]))!));
    });

    it('ignores a limit or after in the filter (it walks everything) and rejects a bad page size', async () => {
        const journal = new MemoryRunJournal();
        for (let i = 0; i < 3; i++) await journal.begin({ runId: `r${i}`, flow: 'f', inputPreview: '' });
        const seen: string[] = [];
        for await (const r of iterateJournalRuns(journal, { limit: 1, after: { startedAt: '9999', runId: '' } }, 10)) seen.push(r.runId);
        expect(seen).toHaveLength(3);
        await expect(iterateJournalRuns(journal, {}, 0).next()).rejects.toThrow(RangeError);
    });
});
