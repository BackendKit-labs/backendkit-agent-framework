import assert from 'node:assert/strict';
import type { UsageStore } from '../governance/usage';

/**
 * A battery every `UsageStore` must pass (SPEC-0047 F1a), with no engine: what `reserve`, `settle`, `pending` and `release` promise, so a new
 * store (SQL, Redis, a service) is written against this and not against the quirks of another one. Plain `node:assert` errors, so it works
 * under any runner; `usageStoreConformance` registers the cases with the global `describe` and `it`.
 */
export interface UsageConformanceOptions {
    /** A store over the storage under test. For stores that persist, every call must be over the SAME storage and `shared` true. */
    make(): UsageStore | Promise<UsageStore>;
    /** Two stores from `make()` see each other's reservations (anything but an in-memory store). Default true. */
    shared?: boolean;
    /** Time limit of each case, in ms. Default 30000. */
    timeoutMs?: number;
}

export interface UsageConformanceCase { name: string; run(): Promise<void> }

export function usageConformanceCases(opts: UsageConformanceOptions): UsageConformanceCase[] {
    const shared = opts.shared ?? true;
    let n = 0;
    // Unique per case: one storage serves the whole battery.
    const uid = (what: string): string => `${what}-${Date.now().toString(36)}-${(n++).toString(36)}`;
    const amount = (value: number, total: number, windowSeconds?: number) => ({ name: 'amount', value, total, ...(windowSeconds ? { windowSeconds } : {}) });

    const cases: UsageConformanceCase[] = [
        {
            name: 'a reservation that fits is made and says what is used of each total',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const r = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(30, 100), { name: 'rows', value: 2, total: 5 }], uses: { total: 3 } });
                assert.equal(r.ok, true);
                assert.deepEqual(r.usage, { measures: [{ name: 'amount', used: 30, total: 100 }, { name: 'rows', used: 2, total: 5 }], uses: { used: 1, total: 3 } });
            },
        },
        {
            name: 'one that does not fit is refused, says which total, and sets nothing aside',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(80, 100)] })).ok, true);
                const refused = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(30, 100)] });
                assert.equal(refused.ok, false);
                if (refused.ok) return;
                assert.deepEqual(refused.over, { measure: 'amount', needs: 30 });
                assert.deepEqual(refused.usage.measures, [{ name: 'amount', used: 80, total: 100 }]);
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(20, 100)] })).ok, true, 'exactly up to the total fits');
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(0.01, 100)] })).ok, false);
            },
        },
        {
            name: 'every total must fit: one measure over refuses the whole reservation',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const r = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100), { name: 'rows', value: 9, total: 5 }] });
                assert.equal(r.ok, false);
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(100, 100)] })).ok, true, 'the refused one set no amount aside');
            },
        },
        {
            name: 'uses: each reservation is one use, up to the total',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                for (let i = 0; i < 3; i++) assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: { total: 3 } })).ok, true);
                const r = await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: { total: 3 } });
                assert.equal(r.ok, false);
                if (!r.ok) assert.deepEqual(r.over, { uses: true, needs: 1 });
            },
        },
        {
            name: 'a pending reservation counts; a released one gives its amount back; a counted one keeps it',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const a = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(60, 100)] });
                const b = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(40, 100)] });
                assert.ok(a.ok && b.ok);
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100)] })).ok, false, 'pending counts');
                await store.settle(a.token, 'released');
                await store.settle(b.token, 'counted');
                const c = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(60, 100)] });
                assert.equal(c.ok, true, 'the released 60 are free again');
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100)] })).ok, false, 'the counted 40 are not');
            },
        },
        {
            name: 'measures count in millionths, exactly: the same decision in every store, at the edge of a total too',
            async run() {
                const store = await opts.make();
                const pay = async (mandateId: string, value: number, total: number) => store.reserve({ mandateId, key: uid('k'), amounts: [amount(value, total)] });
                // 0.1 + 0.2 is 0.30000000000000004 in floating point: counted in millionths it is 0.3, and it fits a total of 0.3.
                let m = uid('m');
                assert.ok((await pay(m, 0.1, 0.3)).ok);
                const second = await pay(m, 0.2, 0.3);
                assert.ok(second.ok, '0.1 + 0.2 fits a total of 0.3');
                assert.equal(second.usage.measures[0].used, 0.3);
                assert.equal((await pay(m, 0.000001, 0.3)).ok, false, 'one millionth more does not');
                // Eleven of 0.07 and then 4.23 is exactly 5.
                m = uid('m');
                for (let i = 0; i < 11; i++) assert.ok((await pay(m, 0.07, 5)).ok);
                const last = await pay(m, 4.23, 5);
                assert.ok(last.ok, '11 x 0.07 + 4.23 fits a total of 5');
                assert.equal(last.usage.measures[0].used, 5);
                // Decimals whose product by 1e6 is not whole in floating point (4.03 * 1e6 = 4030000.0000000005): each fits a total of itself.
                for (const v of [4.03, 2.01]) {
                    m = uid('m');
                    const r = await pay(m, v, v);
                    assert.ok(r.ok, `${v} fits a total of ${v}`);
                    assert.equal(r.usage.measures[0].used, v);
                }
                // A release gives back exactly what it set aside.
                m = uid('m');
                const a = await pay(m, 0.1, 1); const b = await pay(m, 0.7, 1);
                assert.ok(a.ok && b.ok);
                await store.settle(a.token, 'released');
                const c = await pay(m, 0.3, 1);
                assert.ok(c.ok);
                assert.equal(c.usage.measures[0].used, 1);
            },
        },
        {
            name: 'a value finer than a millionth counts up, a total counts down: never more than signed',
            async run() {
                const store = await opts.make();
                let m = uid('m');
                const tiny = await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(0.0000001, 1)] });
                assert.ok(tiny.ok);
                assert.equal(tiny.usage.measures[0].used, 0.000001, 'a tenth of a millionth counts as one millionth');
                m = uid('m');
                assert.ok((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(1, 1)] })).ok);
                assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(0.0000001, 1)] })).ok, false, 'at the total, even a tenth of a millionth does not fit');
                // What it sets aside is what it checked: three of 0.0000004 are three millionths, not nothing.
                m = uid('m');
                for (let i = 0; i < 3; i++) assert.ok((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(0.0000004, 1)] })).ok);
                const after = await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(0, 1)] });
                assert.equal(after.usage.measures[0].used, 0.000003, 'each sub-millionth reservation set aside one millionth');
                // A genuine fraction is never taken for noise, at large magnitudes too.
                m = uid('m');
                assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(500000.0000004, 500000)] })).ok, false, '500000.0000004 does not fit 500000');
                m = uid('m');
                assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(1000000, 999999.9999996)] })).ok, false, '1000000 does not fit 999999.9999996');
                for (const [value, total] of [[300000000.0000004, 300000000], [300000000, 299999999.9999996], [1000000000.000001, 1000000000.0000005], [3000000000.000001, 3000000000.0000005]]) {
                    m = uid('m');
                    assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(value, total)] })).ok, false, `${value} does not fit ${total}`);
                    // With six decimals or fewer a value fits a total of itself; with more, the value counts up and the total down.
                    const exact = (String(total).split('.')[1] ?? '').length <= 6;
                    m = uid('m');
                    assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(total, total)] })).ok, exact, `${total} against itself`);
                }
                m = uid('m');
                assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(1.000001, 1.0000019)] })).ok, true);
                assert.equal((await store.reserve({ mandateId: m, key: uid('k'), amounts: [amount(0.000001, 1.0000019)] })).ok, false, 'the total counts as 1.000001');
            },
        },
        {
            name: 'refuses a value or total over the largest it counts exactly (8589934592, 2^33)',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                await assert.rejects(Promise.resolve().then(() => store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 8_589_934_593)] })));
                await assert.rejects(Promise.resolve().then(() => store.reserve({ mandateId, key: uid('k'), amounts: [amount(8_589_934_593, 8_589_934_592)] })));
                const max = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(8_589_934_592, 8_589_934_592)] });
                assert.ok(max.ok);
                assert.equal(max.usage.measures[0].used, 8_589_934_592);
                // Approved calls beyond the mandate can take what is used past the largest: the store keeps answering, and refuses what follows.
                const big = uid('m');
                for (let i = 0; i < 3; i++) assert.ok((await store.reserve({ mandateId: big, key: uid('k'), amounts: [amount(8_589_934_592, 1)], beyond: true })).ok);
                const next = await store.reserve({ mandateId: big, key: uid('k'), amounts: [amount(1, 8_589_934_592)] });
                assert.equal(next.ok, false);
                assert.ok(next.usage.measures[0].used > 8_589_934_592 * 2);
            },
        },
        {
            name: 'a released use is given back, over the whole life and within a window; a counted one is not',
            async run() {
                const store = await opts.make();
                for (const windowSeconds of [undefined, 3600]) {
                    const mandateId = uid('m');
                    const use = { total: 1, ...(windowSeconds ? { windowSeconds } : {}) };
                    const first = await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: use });
                    assert.ok(first.ok);
                    assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: use })).ok, false);
                    await store.release(first.token, { id: 'ops', reason: 'never started' });
                    const again = await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: use });
                    assert.ok(again.ok, `the released use is free again (window ${windowSeconds ?? 'none'})`);
                    assert.deepEqual(again.usage.uses, { used: 1, total: 1 });
                    await store.settle(again.token, 'counted');
                    assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [], uses: use })).ok, false, 'the counted one stays');
                }
            },
        },
        {
            name: 'the same key is the same reservation (counted once); two keys are two (counted twice)',
            async run() {
                const store = await opts.make(); const mandateId = uid('m'); const key = uid('k');
                const first = await store.reserve({ mandateId, key, amounts: [amount(10, 100)] });
                const retry = await store.reserve({ mandateId, key, amounts: [amount(10, 100)] });
                assert.ok(first.ok && retry.ok);
                assert.equal(retry.token, first.token);
                assert.equal(retry.usage.measures[0].used, 10, 'a retry with the same key does not count again');
                const other = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(10, 100)] });
                assert.ok(other.ok);
                assert.notEqual(other.token, first.token);
                assert.equal(other.usage.measures[0].used, 20, 'two identical calls with two keys are two calls');
                await store.settle(first.token, 'counted');
                const later = await store.reserve({ mandateId, key, amounts: [amount(10, 100)] });
                assert.ok(later.ok && later.token === first.token, 'after it was counted, the same key still is that reservation');
            },
        },
        {
            name: 'a key whose reservation was released (it never started) reserves again',
            async run() {
                const store = await opts.make(); const mandateId = uid('m'); const key = uid('k');
                const first = await store.reserve({ mandateId, key, amounts: [amount(10, 100)] });
                assert.ok(first.ok);
                await store.settle(first.token, 'released');
                const again = await store.reserve({ mandateId, key, amounts: [amount(10, 100)] });
                assert.ok(again.ok);
                assert.notEqual(again.token, first.token);
                assert.equal(again.usage.measures[0].used, 10);
            },
        },
        {
            name: 'beyond counts even what does not fit (an approved call beyond the mandate that ran), and what follows is over',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const r = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(150, 100)], uses: { total: 1 }, beyond: true });
                assert.ok(r.ok);
                assert.deepEqual(r.usage, { measures: [{ name: 'amount', used: 150, total: 100 }], uses: { used: 1, total: 1 } });
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(0, 100)] })).ok, false);
            },
        },
        {
            name: 'a window counts only what falls in it, by minutes, never less than the exact window',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const t0 = new Date('2026-01-01T10:00:30.000Z');
                const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
                assert.ok((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(100, 100, 3600)], at: t0 })).ok);
                // One hour after the exact moment it is still inside: its minute (10:00) ends at 10:01, plus the hour.
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100, 3600)], at: later(3600) })).ok, false);
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100, 3600)], at: later(3629) })).ok, false, 'one second before its minute ends plus the window');
                const out = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(100, 100, 3600)], at: later(3630) });
                assert.equal(out.ok, true, 'from the end of its minute plus the window, it is out');
                // Without a window the same entries count forever.
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(101, 300)], at: later(86_400 * 30) })).ok, false, 'the 200 used stay');
            },
        },
        {
            name: 'mandates do not share their totals',
            async run() {
                const store = await opts.make();
                assert.ok((await store.reserve({ mandateId: uid('m'), key: uid('k'), amounts: [amount(100, 100)] })).ok);
                assert.ok((await store.reserve({ mandateId: uid('m'), key: uid('k'), amounts: [amount(100, 100)] })).ok);
            },
        },
        {
            name: 'settling twice changes nothing; an unknown token throws',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const r = await store.reserve({ mandateId, key: uid('k'), amounts: [amount(100, 100)] });
                assert.ok(r.ok);
                await store.settle(r.token, 'counted');
                await store.settle(r.token, 'released');   // already counted: it stays counted
                assert.equal((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 100)] })).ok, false);
                await assert.rejects(store.settle('no-such-token', 'counted'));
            },
        },
        {
            name: 'pending lists what was never settled; release gives it back, and needs who and why',
            async run() {
                const store = await opts.make(); const mandateId = uid('m'); const key = uid('k');
                const r = await store.reserve({ mandateId, key, amounts: [amount(100, 100)] });
                assert.ok(r.ok);
                const pending = await store.pending(mandateId);
                assert.equal(pending.length, 1);
                assert.equal(pending[0].token, r.token);
                assert.equal(pending[0].key, key);
                assert.ok(pending[0].at);
                await assert.rejects(store.release(r.token, { id: '', reason: 'x' }));
                await store.release(r.token, { id: 'ops-ana', reason: 'the process died before the call started' });
                assert.deepEqual(await store.pending(mandateId), []);
                assert.ok((await store.reserve({ mandateId, key: uid('k'), amounts: [amount(100, 100)] })).ok);
            },
        },
        {
            name: 'refuses what it cannot read: an empty key or mandate, a bad name, a negative or non-numeric value or total, a bad window',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const bad = [
                    { mandateId: '', key: 'k', amounts: [] },
                    { mandateId, key: '', amounts: [] },
                    { mandateId, key: 'k', amounts: [{ name: 'Amount', value: 1, total: 1 }] },
                    { mandateId, key: 'k', amounts: [{ name: 'amount', value: -1, total: 1 }] },
                    { mandateId, key: 'k', amounts: [{ name: 'amount', value: 1, total: Number.NaN }] },
                    { mandateId, key: 'k', amounts: [{ name: 'amount', value: 1, total: 1, windowSeconds: 0 }] },
                    { mandateId, key: 'k', amounts: [{ name: 'a', value: 1, total: 1 }, { name: 'a', value: 1, total: 1 }] },
                    { mandateId, key: 'k', amounts: [], uses: { total: -1 } },
                ];
                for (const r of bad) await assert.rejects(Promise.resolve().then(() => store.reserve(r as never)), `accepted ${JSON.stringify(r)}`);
                assert.deepEqual(await store.pending(mandateId), [], 'nothing was reserved');
            },
        },
        {
            name: 'refuses an id or key longer than 512 bytes or with a NUL, and a release whose who or why has a NUL; 512 bytes fit',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const long = 'é'.repeat(257);   // 514 bytes in UTF-8, 257 characters
                const bad = [
                    { mandateId: long, key: 'k', amounts: [] },
                    { mandateId, key: long, amounts: [] },
                    { mandateId: `${mandateId}\u0000x`, key: 'k', amounts: [] },
                    { mandateId, key: 'k\u0000', amounts: [] },
                ];
                for (const r of bad) await assert.rejects(Promise.resolve().then(() => store.reserve(r as never)), `accepted ${JSON.stringify(r).slice(0, 80)}`);
                const edge = `${mandateId}-`.padEnd(512, 'x');
                const ok = await store.reserve({ mandateId: edge, key: 'k'.repeat(512), amounts: [], uses: { total: 1 } });
                assert.ok(ok.ok, '512 bytes fit');
                await assert.rejects(Promise.resolve().then(() => store.release(ok.token, { id: 'ops\u0000', reason: 'x' })));
                await assert.rejects(Promise.resolve().then(() => store.release(ok.token, { id: 'ops', reason: 'x\u0000' })));
                assert.equal((await store.pending(edge)).length, 1, 'the refused releases changed nothing');
            },
        },
        {
            name: 'pending lists in the order of reservation, also within one millisecond',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const at = new Date('2026-01-01T10:00:00.000Z');
                const keys = Array.from({ length: 8 }, (_, i) => `${uid('k')}-${i}`);
                for (const key of keys) assert.ok((await store.reserve({ mandateId, key, amounts: [], at })).ok);
                assert.deepEqual((await store.pending(mandateId)).map(p => p.key), keys);
            },
        },
        {
            name: 'a hundred reservations at once against a total of ten: exactly ten pass',
            async run() {
                const store = await opts.make(); const mandateId = uid('m');
                const results = await Promise.all(Array.from({ length: 100 }, () => store.reserve({ mandateId, key: uid('k'), amounts: [amount(1, 10)] })));
                assert.equal(results.filter(r => r.ok).length, 10);
            },
        },
    ];

    if (shared) {
        cases.push({
            name: 'two stores over the same storage, reserving at once: still exactly the total',
            async run() {
                const stores = await Promise.all([opts.make(), opts.make()]);
                const mandateId = uid('m');
                const results = await Promise.all(Array.from({ length: 40 }, (_, i) => stores[i % 2].reserve({ mandateId, key: uid('k'), amounts: [], uses: { total: 7 } })));
                assert.equal(results.filter(r => r.ok).length, 7);
                const ok = results.find(r => r.ok)!;
                if (ok.ok) await stores[1].settle(ok.token, 'released');   // a reservation made through one is settled through the other
                assert.equal((await stores[0].pending(mandateId)).length, 6);
            },
        });
    }
    return cases;
}

/** Registers the battery with the global `describe` and `it` (jest, vitest with globals). */
export function usageStoreConformance(name: string, opts: UsageConformanceOptions): void {
    describe(`${name}: UsageStore conformance`, () => {
        for (const c of usageConformanceCases(opts)) it(c.name, c.run, opts.timeoutMs ?? 30_000);
    });
}
