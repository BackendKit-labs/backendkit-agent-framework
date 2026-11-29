import * as net from 'net';
import { Redis as IORedis } from 'ioredis';
import { journalConformance, journalConformanceCases } from '@backendkit-labs/agent-core/testing';
import { APPEND_SCRIPT, BEGIN_SCRIPT, CLAIM_SCRIPT, RELEASE_SCRIPT, RedisRunJournal } from '../redis-journal';

/** In-memory stand-in that runs each script's logic in JS. The real Lua runs in the integration block below. */
class FakeRedis {
    lists = new Map<string, string[]>();
    sets = new Map<string, Set<string>>();
    /** Sorted sets with every score 0, as the journal keeps them: ordered by the member's bytes. */
    zsets = new Map<string, Set<string>>();
    strings = new Map<string, { v: string; exp: number }>();
    async eval(script: string, _n: number, ...a: string[]): Promise<number> {
        if (script === BEGIN_SCRIPT) {
            if (this.lists.has(a[0])) return 0;
            this.lists.set(a[0], [a[4]]);
            (this.sets.get(a[1]) ?? this.sets.set(a[1], new Set()).get(a[1])!).add(a[3]);
            (this.zsets.get(a[2]) ?? this.zsets.set(a[2], new Set()).get(a[2])!).add(a[5]);
            return 1;
        }
        if (script === APPEND_SCRIPT) {
            const l = this.lists.get(a[0]);
            if (!l) return 0;
            l.push(a[1]);
            return 1;
        }
        if (script === CLAIM_SCRIPT) {
            const cur = this.strings.get(a[0]);
            const live = cur && cur.exp > Date.now() ? cur.v : undefined;
            if (live && !live.startsWith(`${a[1]}\n`)) return 0;
            this.strings.set(a[0], { v: `${a[1]}\n${a[2]}`, exp: Date.now() + Number(a[3]) });
            return 1;
        }
        if (script === RELEASE_SCRIPT) {
            if (this.strings.get(a[0])?.v === a[1]) { this.strings.delete(a[0]); return 1; }
            return 0;
        }
        throw new Error('unknown script');
    }
    async lrange(k: string): Promise<string[]> { return this.lists.get(k) ?? []; }
    async smembers(k: string): Promise<string[]> { return [...(this.sets.get(k) ?? [])]; }
    async scard(k: string): Promise<number> { return this.sets.get(k)?.size ?? 0; }
    async zcard(k: string): Promise<number> { return this.zsets.get(k)?.size ?? 0; }
    async lindex(k: string, i: number): Promise<string | null> { return this.lists.get(k)?.[i] ?? null; }
    async zadd(k: string, ...scoreMembers: string[]): Promise<number> {
        const z = this.zsets.get(k) ?? this.zsets.set(k, new Set()).get(k)!;
        let added = 0;
        for (let i = 0; i < scoreMembers.length; i += 2) if (!z.has(scoreMembers[i + 1])) { z.add(scoreMembers[i + 1]); added++; }
        return added;
    }
    async zrangebylex(k: string, min: string, max: string, _l: 'LIMIT', offset: number, count: number): Promise<string[]> {
        const byte = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
        const above = (m: string) => min === '-' || (min[0] === '(' ? byte(m, min.slice(1)) > 0 : byte(m, min.slice(1)) >= 0);
        const below = (m: string) => max === '+' || (max[0] === '(' ? byte(m, max.slice(1)) < 0 : byte(m, max.slice(1)) <= 0);
        return [...(this.zsets.get(k) ?? [])].sort(byte).filter(m => above(m) && below(m)).slice(offset, offset + count);
    }
    /** Runs the queued commands one after another, with ioredis's `[error, result]` replies. */
    pipeline() {
        const calls: Array<() => Promise<unknown>> = [];
        const self = this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
        const p: Record<string, unknown> = {
            exec: async () => { const out: Array<[Error | null, unknown]> = []; for (const c of calls) out.push([null, await c()]); return out; },
        };
        for (const name of ['lrange', 'lindex', 'scard', 'zcard']) p[name] = (...a: unknown[]) => { calls.push(() => self[name](...a)); return p; };
        return p;
    }
}

const newRun = (runId: string, flow = 'f') => ({ runId, flow, owner: 'o', steps: [] } as any);

function contract(name: string, make: () => Promise<{ j: RedisRunJournal; done: () => Promise<void> }>) {
    describe(name, () => {
        let j: RedisRunJournal; let done: () => Promise<void>;
        beforeEach(async () => { ({ j, done } = await make()); });
        afterEach(async () => { await done(); });

        it('begins a run, folds steps and updates, and rejects a duplicate id', async () => {
            if (!j) return; // Redis not reachable
            await j.begin(newRun('r1'));
            await expect(j.begin(newRun('r1'))).rejects.toThrow('already exists');
            await j.step('r1', 's1', { status: 'running', attempt: 1 } as any);
            await j.step('r1', 's1', { status: 'done', attempt: 1, output: 'x' } as any);
            await j.update('r1', { status: 'done' } as any);
            const r = await j.get('r1');
            expect(r?.status).toBe('done');
            expect(r?.steps['s1']).toMatchObject({ status: 'done', output: 'x' });
            expect(r?.finishedAt).toBeDefined();
        });

        it('fails to write to a run that does not exist and returns undefined for get', async () => {
            if (!j) return; // Redis not reachable
            await expect(j.step('nope', 's', { status: 'running' } as any)).rejects.toThrow('does not exist');
            await expect(j.update('nope', {} as any)).rejects.toThrow('does not exist');
            expect(await j.get('nope')).toBeUndefined();
        });

        it('rejects invalid ids', async () => {
            if (!j) return; // Redis not reachable
            await expect(j.begin(newRun('../x'))).rejects.toThrow('invalid run id');
        });

        it('lists with filters, oldest first', async () => {
            if (!j) return; // Redis not reachable
            await j.begin(newRun('a', 'one'));
            await j.begin(newRun('b', 'two'));
            await j.update('b', { status: 'failed' } as any);
            expect((await j.list()).map(r => r.runId).sort()).toEqual(['a', 'b']);
            expect((await j.list({ flow: 'two' })).map(r => r.runId)).toEqual(['b']);
            expect((await j.list({ status: ['failed'] })).map(r => r.runId)).toEqual(['b']);
        });

        it('keeps one owner per run: others are refused until release or expiry; the owner can renew', async () => {
            if (!j) return; // Redis not reachable
            const rel = await j.claim('r', 'A', 60_000);
            expect(rel).not.toBeNull();
            expect(await j.claim('r', 'B', 60_000)).toBeNull();
            expect(await j.claim('r', 'A', 60_000)).not.toBeNull();
            await rel!();
            // A renewed with another token, so the first release must not free it
            expect(await j.claim('r', 'B', 60_000)).toBeNull();
        });

        it('lets another owner take over after release and after expiry', async () => {
            if (!j) return; // Redis not reachable
            const rel = await j.claim('r2', 'A', 60_000);
            await rel!();
            const b = await j.claim('r2', 'B', 40);
            expect(b).not.toBeNull();
            expect(await j.claim('r2', 'A', 60_000)).toBeNull();
            await new Promise(r => setTimeout(r, 80));
            expect(await j.claim('r2', 'A', 60_000)).not.toBeNull();
        });
    });
}

contract('RedisRunJournal (fake)', async () => ({
    j: new RedisRunJournal({ redis: new FakeRedis() as unknown as IORedis }),
    done: async () => undefined,
}));

const HOST = process.env.REDIS_HOST ?? 'localhost';
const PORT = parseInt(process.env.REDIS_PORT ?? '6379', 10);
const reachable = (): Promise<boolean> => new Promise(res => {
    const s = net.connect(PORT, HOST);
    s.once('connect', () => { s.destroy(); res(true); });
    s.once('error', () => res(false));
});

// Real Redis (runs the Lua scripts). Skipped when Redis is not reachable.
describe('RedisRunJournal (real Redis)', () => {
    let up = false;
    beforeAll(async () => { up = await reachable(); if (!up) console.warn('Redis not reachable: integration tests skipped'); if (!up && process.env.REQUIRE_REDIS) throw new Error('REQUIRE_REDIS is set and Redis is not reachable'); });
    const prefix = `test-${Date.now()}`;
    contract('contract', async () => {
        if (!up) return { j: undefined as any, done: async () => undefined };
        const redis = new IORedis({ host: HOST, port: PORT });
        const j = new RedisRunJournal({ redis, prefix: `${prefix}-${Math.random().toString(36).slice(2)}` });
        return { j, done: async () => { redis.disconnect(); } };
    });
});

// The shared RunJournal battery (SPEC-0028 F0): the contract every journal passes, with the fake and with real Redis.
// Redis appends atomically and does not fence writers, so concurrent writers on one run all land (exclusiveWriter stays false).
const fakeForConformance = new FakeRedis();
journalConformance('RedisRunJournal (fake)', {
    make: () => new RedisRunJournal({ redis: fakeForConformance as unknown as IORedis }),
    rejectsUnsafeIds: true,
});

describe('RedisRunJournal (real Redis): RunJournal conformance', () => {
    let up = false;
    const clients: IORedis[] = [];
    const prefix = `conformance-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    beforeAll(async () => { up = await reachable(); if (!up && process.env.REQUIRE_REDIS) throw new Error('REQUIRE_REDIS is set and Redis is not reachable'); });
    afterAll(() => { for (const r of clients) r.disconnect(); });
    const cases = journalConformanceCases({
        make: () => {
            const redis = new IORedis({ host: HOST, port: PORT });
            clients.push(redis);
            return new RedisRunJournal({ redis, prefix });
        },
        rejectsUnsafeIds: true,
    });
    for (const c of cases) it(c.name, async () => { if (!up) return; await c.run(); }); // skipped when Redis is not reachable
});

// ── Pages (audit B-19): the sorted index, its repair for runs of an older version, and the walk in chunks ─────────────
type RawRedis = {
    rpush(k: string, v: string): Promise<unknown>; sadd(k: string, v: string): Promise<unknown>; del(k: string): Promise<unknown>;
    zcard(k: string): Promise<number>; zrem?(k: string, m: string): Promise<unknown>;
};
/** A run as a version without `<prefix>:runs:order` wrote it: its log and the set of ids, nothing else. */
async function legacyBegin(redis: RawRedis, prefix: string, runId: string, at: string, flow = 'f'): Promise<void> {
    await redis.rpush(`${prefix}:run:${runId}:log`, JSON.stringify({ kind: 'begin', at, run: { runId, flow, inputPreview: '' } }));
    await redis.sadd(`${prefix}:runs`, runId);
}
const iso = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();

function pages(name: string, make: () => Promise<{ j: RedisRunJournal; redis: RawRedis; prefix: string; done: () => Promise<void> } | undefined>) {
    describe(name, () => {
        it('runs written before the index are found, in order, and paged; the index is repaired once', async () => {
            const env = await make(); if (!env) return;
            const { j, redis, prefix } = env;
            try {
                for (let i = 0; i < 5; i++) await legacyBegin(redis, prefix, `old-${i}`, iso(i * 10));
                expect(await redis.zcard(`${prefix}:runs:order`)).toBe(0);
                await j.begin({ runId: 'new-0', flow: 'f', inputPreview: '' });   // now: after every old run
                const first = await j.list({ limit: 2 });
                expect(first.map(r => r.runId)).toEqual(['old-0', 'old-1']);
                expect(await redis.zcard(`${prefix}:runs:order`)).toBe(6);
                const rest = await j.list({ after: { startedAt: first[1].startedAt, runId: first[1].runId } });
                expect(rest.map(r => r.runId)).toEqual(['old-2', 'old-3', 'old-4', 'new-0']);
            } finally { await env.done(); }
        });

        it('a process of the older version that keeps writing next to this one: its new runs are picked up too', async () => {
            const env = await make(); if (!env) return;
            const { j, redis, prefix } = env;
            try {
                await j.begin({ runId: 'a', flow: 'f', inputPreview: '' });
                expect((await j.list()).map(r => r.runId)).toEqual(['a']);
                await legacyBegin(redis, prefix, 'from-old-writer', iso(0));   // older than 'a': first in the order
                expect((await j.list()).map(r => r.runId)).toEqual(['from-old-writer', 'a']);
            } finally { await env.done(); }
        });

        it('a run whose log was deleted but is still in the index is skipped, and does not shorten the page', async () => {
            const env = await make(); if (!env) return;
            const { j, redis, prefix } = env;
            try {
                for (const id of ['r1', 'r2', 'r3']) { await j.begin({ runId: id, flow: 'f', inputPreview: '' }); await new Promise(r => setTimeout(r, 3)); }
                await redis.del(`${prefix}:run:r2:log`);
                expect((await j.list({ limit: 2 })).map(r => r.runId)).toEqual(['r1', 'r3']);
            } finally { await env.done(); }
        });

        it('walks the index in chunks: a filter that few runs match still fills its page, past the first chunk', async () => {
            const env = await make(); if (!env) return;
            const { j, redis, prefix } = env;
            try {
                // 450 runs, every 100th of flow 'rare': three chunks of 200 must be read to find them.
                for (let i = 0; i < 450; i++) await legacyBegin(redis, prefix, `r${String(i).padStart(4, '0')}`, iso(i), i % 100 === 99 ? 'rare' : 'f');
                const rare = await j.list({ flow: 'rare', limit: 10 });
                expect(rare.map(r => r.runId)).toEqual(['r0099', 'r0199', 'r0299', 'r0399']);
                const page = await j.list({ flow: 'rare', limit: 2, after: { startedAt: rare[1].startedAt, runId: rare[1].runId } });
                expect(page.map(r => r.runId)).toEqual(['r0299', 'r0399']);
                expect((await j.list({ flow: 'f' })).length).toBe(446);
            } finally { await env.done(); }
        }, 60_000);
    });
}

pages('RedisRunJournal pages (fake)', async () => {
    const redis = new FakeRedis();
    const prefix = 'p';
    return {
        j: new RedisRunJournal({ redis: redis as unknown as IORedis, prefix }),
        redis: {
            rpush: async (k, v) => { (redis.lists.get(k) ?? redis.lists.set(k, []).get(k)!).push(v); },
            sadd: async (k, v) => { (redis.sets.get(k) ?? redis.sets.set(k, new Set()).get(k)!).add(v); },
            del: async k => { redis.lists.delete(k); },
            zcard: k => redis.zcard(k),
        },
        prefix,
        done: async () => undefined,
    };
});

describe('RedisRunJournal pages (real Redis)', () => {
    let up = false;
    beforeAll(async () => {
        up = await reachable();
        if (!up && process.env.REQUIRE_REDIS) throw new Error('REQUIRE_REDIS is set and Redis is not reachable');
    });
    pages('index', async () => {
        if (!up) return undefined;
        const redis = new IORedis({ host: HOST, port: PORT });
        const prefix = `pages-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        return {
            j: new RedisRunJournal({ redis, prefix }), redis: redis as unknown as RawRedis, prefix,
            done: async () => {
                const keys = await redis.keys(`${prefix}:*`);
                if (keys.length) await redis.del(...keys);
                redis.disconnect();
            },
        };
    });
});

describe('RedisRunJournal pages: what goes wrong (fake)', () => {
    it('an id in the set whose log is gone is left out of the repaired index, and the others are listed', async () => {
        const redis = new FakeRedis();
        const j = new RedisRunJournal({ redis: redis as unknown as IORedis, prefix: 'g' });
        await j.begin({ runId: 'kept', flow: 'f', inputPreview: '' });
        redis.sets.get('g:runs')!.add('gone');   // in the set of an older version, its log deleted by a retention job
        expect((await j.list()).map(r => r.runId)).toEqual(['kept']);
        expect(await redis.zcard('g:runs:order')).toBe(1);
    });

    it('an error in a reply of the pipeline is thrown, not taken for an empty page', async () => {
        const redis = new FakeRedis();
        const j = new RedisRunJournal({ redis: redis as unknown as IORedis, prefix: 'e' });
        await j.begin({ runId: 'r', flow: 'f', inputPreview: '' });
        const real = redis.pipeline.bind(redis);
        const failing = (which: number) => () => {
            const p = real() as unknown as { exec: () => Promise<Array<[Error | null, unknown]>> };
            const exec = p.exec;
            p.exec = async () => { const out = await exec(); out[which] = [new Error('WRONGTYPE'), null]; return out; };
            return p;
        };
        (redis as unknown as { pipeline: unknown }).pipeline = failing(0);
        await expect(j.list()).rejects.toThrow('WRONGTYPE');      // the count of the set
        (redis as unknown as { pipeline: unknown }).pipeline = failing(1);
        await expect(j.list()).rejects.toThrow('WRONGTYPE');      // the count of the index
        let calls = 0;
        (redis as unknown as { pipeline: unknown }).pipeline = () => (calls++ === 0 ? real() : failing(0)());
        await expect(j.list()).rejects.toThrow('WRONGTYPE');      // a log of the page
    });
});
