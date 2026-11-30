import { randomUUID } from 'node:crypto';
import type { PendingReservation, Usage, UsageReservation, UsageReservationRequest, UsageStore } from '@backendkit-labs/agent-core';
import { MEASURE_SCALE, toMillionths, validateBy, validateOutcome, validateRequest } from './validate';

/**
 * The part of a Redis client the store uses: `eval` as ioredis has it (`redis.eval(script, numKeys, ...keysAndArgs)`). An ioredis `Redis` or
 * `Cluster` satisfies it as it is; `ioredis` is not a dependency of this package. For another client, wrap its `eval` in these few lines.
 */
export interface RedisEvalClient {
    eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface RedisUsageStoreOptions {
    redis: RedisEvalClient;
    /** Prefix of every key. Letters, digits and `_ - . :`. Default `usage`. */
    prefix?: string;
}

const PREFIX = /^[A-Za-z0-9_.:-]{1,64}$/;

// What both scripts share: the time of Redis, and the bound of a window.
const CLOCK = `
local function clock(given)
  local at = tonumber(given)
  if at >= 0 then return at end
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end`;

/**
 * KEYS: 1 entries (hash token -> JSON), 2 keys (hash idempotency key -> token, while not released), 3 buckets (zset token -> start of its
 * minute, while not released), 4 sums (hash measure -> what is set aside over the whole life, "#uses" -> uses), 5 sequence, 6 pending
 * (zset token -> sequence).
 * ARGV: 1 now (-1: the clock of Redis), 2 key, 3 token, 4 beyond, 5 has uses, 6 total of uses, 7 window of uses (-1: none),
 * 8 number of measures, then name, value, total, window (-1: none) for each.
 * Returns { outcome ('ok' | 'same' | 'over'), token, what is over, then what is used of each measure and of uses, BEFORE this reservation
 * for 'ok' and 'over', with it for 'same' }. Numbers go back as text: Redis would cut a Lua number to an integer.
 */
export const RESERVE_SCRIPT = `${CLOCK}
local now = clock(ARGV[1])
local hasUses = ARGV[5] == '1'
local usesTotal, usesWindow, m = tonumber(ARGV[6]), tonumber(ARGV[7]), tonumber(ARGV[8])
local names, values, totals, windows = {}, {}, {}, {}
for i = 1, m do
  local o = 8 + (i - 1) * 4
  names[i], values[i], totals[i], windows[i] = ARGV[o + 1], ARGV[o + 2], tonumber(ARGV[o + 3]), tonumber(ARGV[o + 4])
end

-- An entry counts in a window until the END of its minute plus the window: bucket > now - 1 min - window.
local function inWindow(w)
  local bound = math.floor(now - 60000 - w * 1000)
  if bound < -9007199254740991 then bound = -9007199254740991 end
  return redis.call('ZRANGEBYSCORE', KEYS[3], '(' .. string.format('%.0f', bound), '+inf')
end
local cache = {}
local function entry(token)
  local e = cache[token]
  if not e then e = cjson.decode(redis.call('HGET', KEYS[1], token)); cache[token] = e end
  return e
end
local function usedOf(name, w)
  if w < 0 then return tonumber(redis.call('HGET', KEYS[4], name) or '0') end
  -- Added in the order they were made, not the order of the set (by token within a minute): the same history gives the same sum.
  local list = {}
  for _, t in ipairs(inWindow(w)) do local e = entry(t); if e.values[name] then list[#list + 1] = e end end
  table.sort(list, function(a, b) return a.seq < b.seq end)
  local sum = 0
  for _, e in ipairs(list) do sum = sum + tonumber(e.values[name]) end
  return sum
end
local function usesUsed(w)
  if w < 0 then return tonumber(redis.call('HGET', KEYS[4], '#uses') or '0') end
  local n = 0
  for _, t in ipairs(inWindow(w)) do if entry(t).use == '1' then n = n + 1 end end
  return n
end
local function report(outcome, token, over)
  local out = { outcome, token, over }
  for i = 1, m do out[#out + 1] = string.format('%.17g', usedOf(names[i], windows[i])) end
  if hasUses then out[#out + 1] = string.format('%.17g', usesUsed(usesWindow)) end
  return out
end

-- The same key is the same reservation (a retry, a resumed step). A released one was taken out of KEYS[2]: a new attempt reserves again.
local same = redis.call('HGET', KEYS[2], ARGV[2])
if same then return report('same', same, '') end

if ARGV[4] ~= '1' then
  for i = 1, m do
    if usedOf(names[i], windows[i]) + tonumber(values[i]) > totals[i] then return report('over', '', names[i]) end
  end
  if hasUses and usesUsed(usesWindow) + 1 > usesTotal then return report('over', '', '#uses') end
end

local before = report('ok', ARGV[3], '')
local seq = redis.call('INCR', KEYS[5])
local bucket = math.floor(now / 60000) * 60000
local set = {}
for i = 1, m do
  set[names[i]] = values[i]
  redis.call('HINCRBY', KEYS[4], names[i], values[i])
end
local use = '0'
if hasUses then use = '1'; redis.call('HINCRBY', KEYS[4], '#uses', 1) end
local e = { key = ARGV[2], bucket = string.format('%.0f', bucket), at = string.format('%.0f', now), status = 'pending', use = use, seq = seq, values = set }
redis.call('HSET', KEYS[1], ARGV[3], cjson.encode(e))
redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
redis.call('ZADD', KEYS[3], bucket, ARGV[3])
redis.call('ZADD', KEYS[6], seq, ARGV[3])
return before`;

/**
 * KEYS as RESERVE_SCRIPT. ARGV: 1 token, 2 'counted' | 'released', 3 now (-1: the clock of Redis), 4 who releases it, 5 why ('' for a settle).
 * Returns -1 for an unknown token, 0 when it was settled already (nothing changes), 1 when it settled it now.
 */
export const SETTLE_SCRIPT = `${CLOCK}
local raw = redis.call('HGET', KEYS[1], ARGV[1])
if not raw then return -1 end
local e = cjson.decode(raw)
if e.status ~= 'pending' then return 0 end
e.status = ARGV[2]
e.settledAt = string.format('%.0f', clock(ARGV[3]))
if ARGV[2] == 'released' then
  if redis.call('HGET', KEYS[2], e.key) == ARGV[1] then redis.call('HDEL', KEYS[2], e.key) end
  redis.call('ZREM', KEYS[3], ARGV[1])
  for name, v in pairs(e.values) do redis.call('HINCRBY', KEYS[4], name, -tonumber(v)) end
  if e.use == '1' then redis.call('HINCRBY', KEYS[4], '#uses', -1) end
  if ARGV[4] ~= '' then e.releasedBy = ARGV[4]; e.releasedReason = ARGV[5] end
end
redis.call('ZREM', KEYS[6], ARGV[1])
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(e))
return 1`;

/** KEYS as RESERVE_SCRIPT. Returns token, key, moment (ms) of each pending reservation, in the order they were made: KEYS[6] holds exactly those. */
export const PENDING_SCRIPT = `
local out = {}
for _, t in ipairs(redis.call('ZRANGE', KEYS[6], 0, -1)) do
  local raw = redis.call('HGET', KEYS[1], t)
  if raw then
    local e = cjson.decode(raw)
    out[#out + 1] = t; out[#out + 1] = e.key; out[#out + 1] = e.at
  end
end
return out`;

/**
 * `UsageStore` on Redis (SPEC-0047 F2): the totals of a mandate hold for every process and host that shares the Redis.
 *
 * ```ts
 * import { Redis } from 'ioredis';
 * const usage = new RedisUsageStore({ redis: new Redis(url) });
 * const policy = mandatePolicy({ verifier, usage });
 * ```
 *
 * - **Atomic:** a reservation is one Lua script that reads what is used and sets aside only if every total fits, so calls at the same time,
 *   from any process, never pass a total together.
 * - **One mandate, one slot:** every key of a mandate carries the same hash tag, so it works on Redis Cluster.
 * - **The time of a call is the clock of Redis** (`TIME`), so hosts whose clocks differ agree on the windows (audit B-18).
 * - **What a mandate used stays as its record:** the store deletes nothing. Totals over the whole life are kept as running sums, and a
 *   window reads only the reservations inside it.
 *
 * Nothing to migrate. The client is yours; the store never closes it.
 */
export class RedisUsageStore implements UsageStore {
    private readonly redis: RedisEvalClient;
    private readonly prefix: string;

    constructor(opts: RedisUsageStoreOptions) {
        const prefix = opts.prefix ?? 'usage';
        if (!PREFIX.test(prefix)) throw new Error(`invalid prefix "${prefix}"`);
        this.prefix = prefix;
        this.redis = opts.redis;
    }

    /** The six keys of a mandate, by its encoded id. base64url has no `{` or `}`, so the hash tag is the whole id. */
    private keys(tag: string): string[] {
        return ['e', 'k', 'b', 's', 'n', 'p'].map(k => `${this.prefix}:{${tag}}:${k}`);
    }

    async reserve(r: UsageReservationRequest): Promise<UsageReservation> {
        validateRequest(r);
        const tag = Buffer.from(r.mandateId, 'utf8').toString('base64url');
        const token = `${tag}.${randomUUID()}`;
        const args: Array<string | number> = [
            r.at ? String(r.at.getTime()) : '-1', r.key, token, r.beyond ? '1' : '0',
            r.uses ? '1' : '0', r.uses ? String(r.uses.total) : '0', r.uses?.windowSeconds !== undefined ? String(r.uses.windowSeconds) : '-1',
            String(r.amounts.length),
        ];
        // In whole millionths (see `toMillionths`): Redis adds them with HINCRBY, exactly, and Lua compares them exactly up to MAX_MEASURE.
        for (const a of r.amounts) args.push(a.name, String(toMillionths(a.value, 'up')), String(toMillionths(a.total, 'down')), a.windowSeconds !== undefined ? String(a.windowSeconds) : '-1');
        const out = await this.redis.eval(RESERVE_SCRIPT, 6, ...this.keys(tag), ...args) as string[];
        const [outcome, got, over] = out;
        const used = out.slice(3).map(Number);
        // A plus for 'ok': the script reports what was used BEFORE this reservation.
        const plus = outcome === 'ok';
        const usage: Usage = { measures: r.amounts.map((a, i) => ({ name: a.name, used: (used[i]! + (plus ? toMillionths(a.value, 'up') : 0)) / MEASURE_SCALE, total: a.total })) };
        if (r.uses) usage.uses = { used: used[r.amounts.length]! + (plus ? 1 : 0), total: r.uses.total };
        if (outcome === 'over') {
            if (over === '#uses') return { ok: false, usage, over: { uses: true, needs: 1 } };
            return { ok: false, usage, over: { measure: over!, needs: r.amounts.find(a => a.name === over)!.value } };
        }
        return { ok: true, token: got!, usage };
    }

    async settle(token: string, how: 'counted' | 'released'): Promise<void> {
        validateOutcome(how);
        await this.finish(token, how, '', '');
    }

    async pending(mandateId: string): Promise<PendingReservation[]> {
        if (typeof mandateId !== 'string' || mandateId.length === 0) return [];
        const out = await this.redis.eval(PENDING_SCRIPT, 6, ...this.keys(Buffer.from(mandateId, 'utf8').toString('base64url'))) as string[];
        const list: PendingReservation[] = [];
        for (let i = 0; i < out.length; i += 3) list.push({ token: out[i]!, key: out[i + 1]!, at: new Date(Number(out[i + 2])).toISOString() });
        return list;
    }

    async release(token: string, by: { id: string; reason: string }): Promise<void> {
        validateBy(by);
        await this.finish(token, 'released', by.id, by.reason);
    }

    private async finish(token: string, how: 'counted' | 'released', id: string, reason: string): Promise<void> {
        const dot = typeof token === 'string' ? token.indexOf('.') : -1;
        if (dot <= 0) throw new Error(`usage: no reservation "${String(token)}"`);
        const done = await this.redis.eval(SETTLE_SCRIPT, 6, ...this.keys(token.slice(0, dot)), token, how, '-1', id, reason);
        if (Number(done) === -1) throw new Error(`usage: no reservation "${token}"`);
    }
}
