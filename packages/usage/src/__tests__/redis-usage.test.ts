import * as net from 'node:net';
import { Redis as IORedis } from 'ioredis';
import { usageConformanceCases } from '@backendkit-labs/agent-core/testing';
import { MemoryUsageStore } from '@backendkit-labs/agent-core';
import { RedisUsageStore } from '../index';
import { toMillionths } from '../validate';

// Against a real Redis (it runs the Lua scripts). Skipped when Redis is not reachable, unless REQUIRE_REDIS is set: then it fails.
const HOST = process.env.REDIS_HOST ?? 'localhost';
const PORT = parseInt(process.env.REDIS_PORT ?? '6379', 10);
const reachable = (): Promise<boolean> => new Promise(res => {
    const s = net.connect(PORT, HOST);
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('error', () => res(false));
});

const clients: IORedis[] = [];
const client = (): IORedis => { const c = new IORedis({ host: HOST, port: PORT, lazyConnect: false }); clients.push(c); return c; };
const prefix = `usage-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

let up = false;
beforeAll(async () => {
    up = await reachable();
    if (!up && process.env.REQUIRE_REDIS) throw new Error('REQUIRE_REDIS is set and Redis is not reachable');
    if (!up) console.warn('Redis not reachable: the Redis usage tests are skipped');
});
afterAll(async () => {
    if (up) {
        const c = client();
        const keys = await c.keys(`${prefix}*`);
        if (keys.length > 0) await c.del(...keys);
    }
    for (const c of clients) c.disconnect();
});

describe('RedisUsageStore (real Redis)', () => {
    // Each `make` is a new client: "two stores over the same storage" is two connections to one Redis.
    describe('UsageStore conformance', () => {
        for (const c of usageConformanceCases({ make: () => new RedisUsageStore({ redis: client(), prefix }) })) {
            it(c.name, async () => { if (up) await c.run(); }, 30_000);
        }
    });

    it('an undated request uses the clock of Redis, not the process; a dated one is honoured', async () => {
        if (!up) return;
        const s = new RedisUsageStore({ redis: client(), prefix });
        const mandateId = `clock-${Math.random()}`;
        const hour = (value: number, at?: Date) => ({ mandateId, amounts: [{ name: 'amount', value, total: 10, windowSeconds: 3600 }], ...(at ? { at } : {}) });
        const realNow = new Date();
        const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2001-01-01T00:00:00Z'));
        try { expect((await s.reserve({ key: 'a', ...hour(10) })).ok).toBe(true); } finally { clock.mockRestore(); }
        expect((await s.reserve({ key: 'b', ...hour(1, realNow) })).ok).toBe(false);
        expect((await s.reserve({ key: 'c', ...hour(10, new Date(realNow.getTime() + 86_400_000)) })).ok).toBe(true);
    });

    it('a window that is not a whole number of milliseconds, or is huge, works as in the stores of core', async () => {
        if (!up) return;
        const s = new RedisUsageStore({ redis: client(), prefix });
        for (const windowSeconds of [1.0005, 0.0015, 1e20]) {
            const mandateId = `odd-window-${windowSeconds}-${Math.random()}`;
            const r = (key: string) => s.reserve({ mandateId, key, amounts: [{ name: 'amount', value: 1, total: 1, windowSeconds }], uses: { total: 1, windowSeconds } });
            expect((await r('a')).ok).toBe(true);
            expect((await r('b')).ok).toBe(false);
        }
    });

    it('amounts with decimals add up as in the stores of core, also after releases', async () => {
        if (!up) return;
        const stores = { redis: new RedisUsageStore({ redis: client(), prefix }), memory: new MemoryUsageStore() };
        const trace: Record<string, unknown[]> = { redis: [], memory: [] };
        const mandateId = `cents-${Math.random()}`;
        const steps: Array<[string, number] | ['release', number]> = [['a', 0.1], ['b', 0.2], ['c', 0.01], ['release', 0], ['d', 0.1], ['e', 0.07], ['release', 4], ['f', 0.13], ['g', 1e-9]];
        for (const [name, store] of Object.entries(stores)) {
            const tokens: string[] = [];
            for (const [key, value] of steps) {
                if (key === 'release') { if (tokens[value]) await store.settle(tokens[value]!, 'released'); trace[name]!.push('released'); continue; }
                const r = await store.reserve({ mandateId, key, amounts: [{ name: 'amount', value, total: 0.3 }] });
                tokens.push(r.ok ? r.token : '');
                trace[name]!.push([r.ok, r.usage.measures[0]!.used]);
            }
        }
        expect(trace.redis).toEqual(trace.memory);
    });

    it('a token that is not one of its own, or of another prefix, throws as unknown', async () => {
        if (!up) return;
        const s = new RedisUsageStore({ redis: client(), prefix });
        await expect(s.settle('not-a-token', 'counted')).rejects.toThrow(/no reservation/);
        const other = new RedisUsageStore({ redis: client(), prefix: `${prefix}-other` });
        const r = await other.reserve({ mandateId: 'm', key: 'k', amounts: [], uses: { total: 1 } });
        if (!r.ok) throw new Error('not reserved');
        await expect(s.settle(r.token, 'counted')).rejects.toThrow(/no reservation/);
    });

    it('every key of a mandate falls in one Redis Cluster slot, whatever the id holds; two mandates do not share keys', async () => {
        if (!up) return;
        const slotOf = require('cluster-key-slot') as (key: string) => number;
        const own = `${prefix}-slots-${Math.random().toString(36).slice(2, 6)}`;
        const s = new RedisUsageStore({ redis: client(), prefix: own });
        const ids = ['plain', 'a}{b', '{x}', 'a:{b}:c', 'ñ', '\u{1F600}'];
        for (const mandateId of ids) {
            const r = await s.reserve({ mandateId, key: 'k', amounts: [{ name: 'amount', value: 1, total: 5 }], uses: { total: 2 } });
            if (r.ok) await s.release(r.token, { id: 'ops', reason: 'test' });
            await s.reserve({ mandateId, key: 'k2', amounts: [{ name: 'amount', value: 1, total: 5 }], uses: { total: 2 } });
        }
        const keys = await client().keys(`${own}:*`);
        const byMandate = new Map<string, Set<number>>();
        for (const k of keys) {
            const tag = k.slice(own.length + 1, k.lastIndexOf(':'));
            if (!byMandate.has(tag)) byMandate.set(tag, new Set());
            byMandate.get(tag)!.add(slotOf(k));
        }
        expect(byMandate.size).toBe(ids.length);
        for (const slots of byMandate.values()) expect(slots.size).toBe(1);
    });

    it('a window adds its reservations in the order they were made: the same history gives the same sum', async () => {
        if (!up) return;
        const sums = new Set<number>();
        const at = new Date('2026-01-01T10:00:00.000Z');
        const values = [0.1, 0.7, 0.2, 1 / 3, 0.07, 0.13, 0.3, 1 / 7, 0.01, 0.09];
        for (let round = 0; round < 12; round++) {
            const s = new RedisUsageStore({ redis: client(), prefix });
            const mandateId = `order-${round}-${Math.random()}`;
            for (const [i, value] of values.entries()) await s.reserve({ mandateId, key: `k${i}`, amounts: [{ name: 'amount', value, total: 100, windowSeconds: 3600 }], at });
            const probe = await s.reserve({ mandateId, key: 'probe', amounts: [{ name: 'amount', value: 0, total: 100, windowSeconds: 3600 }], at });
            sums.add(probe.usage.measures[0]!.used);
        }
        expect(sums.size).toBe(1);
        // In whole millionths, each value counted up: the exact sum of what was set aside.
        expect([...sums][0]).toBe(values.reduce((s, v) => s + toMillionths(v, 'up'), 0) / 1e6);
    });

    it('rejects a prefix it cannot put in a key', () => {
        expect(() => new RedisUsageStore({ redis: {} as never, prefix: 'a b' })).toThrow(/invalid prefix/);
    });
});
