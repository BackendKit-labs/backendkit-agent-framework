/**
 * The amount is one measure among others (B-13, first step): `limits.amount` and `amountOf` are read as the measure `amount` with the currency as
 * unit, and checked by the same path as every other cap.
 */
import { mandateCovers, mandateMeasures, mandatePolicy, type Mandate } from '../mandate';
import type { Principal, ToolCall } from '../types';

const now = new Date('2026-06-01T00:00:00Z');
const principal: Principal = { agentId: 'buyer', sessionId: 's', chain: ['buyer'], userId: 'ana' };
const call = (args: Record<string, unknown>): ToolCall => ({ tool: { name: 'pay', description: '', parameters: {}, execute: async () => '' } as never, args, sessionId: 's' } as never);
const mandate = (limits: Mandate['limits']): Mandate => ({ id: 'm-1', issuer: 'bank', subject: 'ana', actions: ['pay'], ...(limits ? { limits } : {}) });

const amountOf = (a: Record<string, unknown>) => (typeof a.amount === 'number' ? { value: a.amount, currency: a.currency as string | undefined } : undefined);
const measureAmount = { amount: (a: Record<string, unknown>) => (typeof a.amount === 'number' ? { value: a.amount, unit: a.currency as string | undefined } : undefined) };

const old = mandate({ amount: { max: 100, currency: 'EUR' } });
const unified = mandate({ measures: [{ name: 'amount', max: 100, unit: 'EUR' }] });

describe('the amount is a measure', () => {
    it('limits.amount reads as the measure "amount", first, with the currency as unit', () => {
        expect(mandateMeasures(mandate({ amount: { max: 5, currency: 'EUR' }, measures: [{ name: 'rows', max: 3 }] }))).toEqual({
            ok: true, measures: [{ name: 'amount', max: 5, unit: 'EUR' }, { name: 'rows', max: 3 }],
        });
        expect(mandateMeasures(mandate(undefined))).toEqual({ ok: true, measures: [] });
    });

    // The four ways to say "up to 100 EUR" give the same answer for every call.
    const ways = [
        ['limits.amount + amountOf', old, { amountOf }],
        ['limits.amount + measureOf.amount', old, { measureOf: measureAmount }],
        ['measure amount + amountOf', unified, { amountOf }],
        ['measure amount + measureOf.amount', unified, { measureOf: measureAmount }],
    ] as const;
    it.each([
        [{ amount: 99, currency: 'EUR' }, true],
        [{ amount: 100, currency: 'EUR' }, true],
        [{ amount: 100.01, currency: 'EUR' }, false],
        [{ amount: 50, currency: 'USD' }, false],
        [{ amount: 50 }, false],
        [{ currency: 'EUR' }, false],
        [{ amount: -1, currency: 'EUR' }, false],
        [{ amount: Number.NaN, currency: 'EUR' }, false],
    ])('%j: covered = %s, whichever way it is written', (args, covered) => {
        const answers = ways.map(([, m, opts]) => mandateCovers(m, principal, call(args), { ...opts, now: () => now }).ok);
        expect(answers).toEqual(ways.map(() => covered));
    });

    it('the reasons speak of the amount as of any measure', () => {
        const r = (args: Record<string, unknown>) => mandateCovers(old, principal, call(args), { amountOf, now: () => now });
        expect(r({ amount: 6000, currency: 'EUR' })).toEqual({ ok: false, reason: 'the amount 6000 is above the 100 the mandate allows' });
        expect(r({ amount: 1, currency: 'USD' })).toEqual({ ok: false, reason: 'the mandate measures "amount" in EUR and the call in USD' });
        expect(r({})).toEqual({ ok: false, reason: 'the mandate caps "amount" and this call does not say how much it uses' });
    });

    it('the amount next to a cap that is not money: both are checked', () => {
        const m = mandate({ measures: [{ name: 'amount', max: 100, unit: 'EUR' }, { name: 'shares', max: 10 }] });
        const opts = { measureOf: { ...measureAmount, shares: (a: Record<string, unknown>) => ({ value: Number(a.shares) }) }, now: () => now };
        expect(mandateCovers(m, principal, call({ amount: 50, currency: 'EUR', shares: 10 }), opts)).toEqual({ ok: true });
        expect(mandateCovers(m, principal, call({ amount: 50, currency: 'EUR', shares: 11 }), opts)).toMatchObject({ ok: false, reason: expect.stringContaining('the shares 11') });
        expect(mandateCovers(m, principal, call({ amount: 500, currency: 'EUR', shares: 1 }), opts)).toMatchObject({ ok: false, reason: expect.stringContaining('the amount 500') });
    });
});

describe('the amount said twice is not a cap', () => {
    it('a mandate with limits.amount and the measure "amount" covers nothing', () => {
        const both = mandate({ amount: { max: 100, currency: 'EUR' }, measures: [{ name: 'amount', max: 1_000_000, unit: 'EUR' }] });
        expect(mandateCovers(both, principal, call({ amount: 1, currency: 'EUR' }), { measureOf: measureAmount, now: () => now }))
            .toMatchObject({ ok: false, reason: expect.stringContaining('caps the amount twice') });
    });

    it('a policy with amountOf and measureOf.amount: mandatePolicy refuses to start, mandateCovers covers nothing', () => {
        expect(() => mandatePolicy({ verifier: { verify: async () => ({ ok: false, reason: 'x' }) }, amountOf, measureOf: measureAmount })).toThrow(/not both/);
        expect(mandateCovers(old, principal, call({ amount: 1, currency: 'EUR' }), { amountOf, measureOf: measureAmount, now: () => now }))
            .toMatchObject({ ok: false, reason: expect.stringContaining('measures "amount" twice') });
    });

    it('measureOf for other measures and amountOf for the amount work together', () => {
        const m = mandate({ amount: { max: 100, currency: 'EUR' }, measures: [{ name: 'rows', max: 2 }] });
        const opts = { amountOf, measureOf: { rows: (a: Record<string, unknown>) => ({ value: Number(a.rows) }) }, now: () => now };
        expect(mandateCovers(m, principal, call({ amount: 1, currency: 'EUR', rows: 2 }), opts)).toEqual({ ok: true });
        expect(() => mandatePolicy({ verifier: { verify: async () => ({ ok: false, reason: 'x' }) }, ...opts })).not.toThrow();
    });
});

describe('limits.amount is now checked as strictly as a measure (it used to compare against max without reading it)', () => {
    it.each([
        [{ max: Number.NaN }, 'not a valid number'],
        [{ max: -5 }, 'not a valid number'],
        [{ max: '100' }, 'not a valid number'],
        [{ max: 100, currency: '' }, 'currency'],
        [null, 'not valid'],
    ])('limits.amount %j covers nothing', (amount, reason) => {
        expect(mandateCovers(mandate({ amount } as never), principal, call({ amount: 1, currency: 'EUR' }), { amountOf, now: () => now }))
            .toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
    });
});

describe('the cap of one call is counted in millionths, as the totals are (SPEC-0047)', () => {
    const covers = (max: number, amount: number) => mandateCovers(mandate({ measures: [{ name: 'amount', max, unit: 'EUR' }] }), principal, call({ amount, currency: 'EUR' }), { measureOf: measureAmount, now: () => now }).ok;
    it('a value is read as its decimal: 0.3 is within 0.3; one millionth more, or a fraction of one, is not', () => {
        expect(covers(0.3, 0.3)).toBe(true);
        expect(covers(0.3, 0.300001)).toBe(false);
        expect(covers(0.3, 0.3000001)).toBe(false);
        // A sum the caller made in floating point is what it is: 0.30000000000000004 counts as 0.300001.
        expect(covers(0.3, 0.1 + 0.2)).toBe(false);
    });
    it('the direction holds at large magnitudes too', () => {
        expect(covers(299999999.9999996, 300000000)).toBe(false);
        expect(covers(300000000, 300000000.0000004)).toBe(false);
        expect(covers(300000000, 300000000)).toBe(true);
    });
    it('millionthsExact is part of the public API, exact where toMillionths stops (past MAX_MEASURE)', () => {
        const core = require('../../index') as { millionthsExact?: (v: number, r: 'up' | 'down') => bigint; MAX_MEASURE: number };
        expect(typeof core.millionthsExact).toBe('function');
        expect(core.millionthsExact!(1e12 + 0.0001220703125, 'up')).toBe(1_000_000_000_000_000_100n);   // its written form is 1000000000000.0001
        expect(core.millionthsExact!(core.MAX_MEASURE * 4, 'down')).toBe(34_359_738_368_000_000n);
    });
    it('a max is not bound to the largest total: it is compared exactly at any magnitude, never more than signed', () => {
        expect(covers(9007970631.419935, 9007970631.419937)).toBe(false);
        expect(covers(1e12, 1e12 + 0.0001220703125)).toBe(false);
        expect(covers(1e12, 1e12)).toBe(true);
        expect(covers(1e303, 1e308)).toBe(false);
        expect(covers(1e308, 1e303)).toBe(true);
        expect(covers(Number.MAX_VALUE, Number.MAX_VALUE)).toBe(true);
    });
});
