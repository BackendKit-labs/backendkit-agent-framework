import { usageStoreConformance } from '@backendkit-labs/agent-core/testing';
import type { PgPoolLike } from '@backendkit-labs/agent-flow-sql';
import { PostgresUsageStore } from '../index';

// Against a real Postgres when TEST_POSTGRES_URL is set. Without it the suite is skipped, unless REQUIRE_POSTGRES is set: then it fails, so
// a CI that means to run it cannot pass by skipping it. Pools of 10 connections: over one, reservations would never race.
const url = process.env.TEST_POSTGRES_URL;
if (!url && process.env.REQUIRE_POSTGRES) throw new Error('REQUIRE_POSTGRES is set and TEST_POSTGRES_URL is not');
if (!url) console.warn('TEST_POSTGRES_URL is not set: the Postgres usage tests are skipped');
type Pool = PgPoolLike & { end(): Promise<void> };
const PoolCtor = url ? (require('pg') as { Pool: new (o: { connectionString: string; max?: number }) => Pool }).Pool : undefined;
const pools: Pool[] = [];
const newPool = (max = 10): Pool => { const p = new PoolCtor!({ connectionString: url!, max }); pools.push(p); return p; };
const schema = `usage_test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

afterAll(async () => {
    if (!url) return;
    const p = new PoolCtor!({ connectionString: url, max: 1 });
    await p.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await p.end();
    for (const x of pools) await x.end();
});

(url ? describe : describe.skip)('PostgresUsageStore (real Postgres)', () => {
    usageStoreConformance('PostgresUsageStore', {
        make: async () => { const s = new PostgresUsageStore(newPool(), { schema }); await s.migrate(); return s; },
    });

    it('an undated request uses the clock of the database, not the process; a dated one is honoured', async () => {
        const s = new PostgresUsageStore(newPool(2), { schema }); await s.migrate();
        const mandateId = `clock-${Math.random()}`;
        const hour = (value: number, at?: Date) => ({ mandateId, amounts: [{ name: 'amount', value, total: 10, windowSeconds: 3600 }], ...(at ? { at } : {}) });
        const realNow = new Date();
        // The process clock says 2001. A store that read it would put this reservation 25 years back, out of any one-hour window.
        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2001-01-01T00:00:00Z'));
        try { expect((await s.reserve({ key: 'a', ...hour(10) })).ok).toBe(true); } finally { clock.mockRestore(); }
        expect((await s.reserve({ key: 'b', ...hour(1, realNow) })).ok).toBe(false);
        expect((await s.reserve({ key: 'c', ...hour(10, new Date(realNow.getTime() + 86_400_000)) })).ok).toBe(true);
    });

    it('a window that is not a whole number of milliseconds, or is huge, works as in the stores of core', async () => {
        const s = new PostgresUsageStore(newPool(2), { schema }); await s.migrate();
        for (const windowSeconds of [1.0005, 0.0015, 1e20]) {
            const mandateId = `odd-window-${windowSeconds}-${Math.random()}`;
            const r = (key: string) => s.reserve({ mandateId, key, amounts: [{ name: 'amount', value: 1, total: 1, windowSeconds }], uses: { total: 1, windowSeconds } });
            expect((await r('a')).ok).toBe(true);
            expect((await r('b')).ok).toBe(false);
        }
    });

    it('two hundred reservations at once over a pool of ten against a total of 25: exactly 25 pass', async () => {
        const s = new PostgresUsageStore(newPool(10), { schema }); await s.migrate();
        const mandateId = `race-${Math.random()}`;
        const results = await Promise.all(Array.from({ length: 200 }, (_, i) => s.reserve({ mandateId, key: `k${i}`, amounts: [{ name: 'amount', value: 1, total: 25 }] })));
        expect(results.filter(r => r.ok)).toHaveLength(25);
    });
});
