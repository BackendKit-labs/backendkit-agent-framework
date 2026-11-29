import { randomBytes } from 'node:crypto';
import { checkListFilter, foldEvents, journalMatches } from '@backendkit-labs/agent-core';
import type {
    JournalEvent, JournalListFilter, JournalRun, NewJournalRun, RunJournal, RunPatch, StepPatch,
} from '@backendkit-labs/agent-core';
import { Redis as IORedis } from 'ioredis';

/**
 * `RunJournal` on Redis (SPEC-0023): the same event log the file and memory journals keep, so a run survives the process
 * and any process sharing the Redis can resume it.
 *
 * - `<prefix>:run:<id>:log`: a list with one JSON event per entry, append-only; the run is rebuilt by folding them.
 * - `<prefix>:run:<id>:claim`: `owner\ntoken` with a TTL (`SET PX`): one owner per run, expiry is Redis's own.
 * - `<prefix>:runs`: the set of run ids.
 * - `<prefix>:runs:order`: a sorted set, every member with score 0 and the value `<startedAt>
<runId>`, so its lexical order is the order
 *   of `list` and a page is one `ZRANGEBYLEX` (audit B-19). Runs written by a version without it are added the first time `list` sees
 *   that it holds fewer runs than `<prefix>:runs` (see `list`).
 *
 * Each mutation is one Lua script, so "create only if absent", "append only if it exists" and "take the claim only if free or
 * mine" are atomic. Nothing expires on its own except claims: delete finished runs with your own retention job, and remove them from
 * the three keys (the log, `<prefix>:runs` and `<prefix>:runs:order`).
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const BEGIN_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('RPUSH', KEYS[1], ARGV[2])
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('ZADD', KEYS[3], 0, ARGV[3])
return 1`;

/** Runs read per round trip while a page is filled: their logs come in one pipeline. */
const SCAN_CHUNK = 200;

/** The member of a run in `<prefix>:runs:order`: `
` is below every character of a timestamp or a run id, so it ties break by id. */
const orderMember = (startedAt: string, runId: string): string => `${startedAt}
${runId}`;

export const APPEND_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('RPUSH', KEYS[1], ARGV[1])
return 1`;

export const CLAIM_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if cur and string.sub(cur, 1, #ARGV[1] + 1) ~= ARGV[1] .. '\\n' then return 0 end
redis.call('SET', KEYS[1], ARGV[1] .. '\\n' .. ARGV[2], 'PX', ARGV[3])
return 1`;

export const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

export interface RedisRunJournalOptions {
    /** Redis URL or an ioredis instance. A URL is owned and closed by `close()`. */
    redis: string | IORedis;
    /** Key prefix. Default `flow`. */
    prefix?: string;
}

export class RedisRunJournal implements RunJournal {
    private readonly redis: IORedis;
    private readonly owned: boolean;
    private readonly prefix: string;

    constructor(opts: RedisRunJournalOptions) {
        this.owned = typeof opts.redis === 'string';
        this.redis = typeof opts.redis === 'string' ? new IORedis(opts.redis) : opts.redis;
        this.prefix = opts.prefix ?? 'flow';
    }

    async begin(run: NewJournalRun): Promise<void> {
        this.checkId(run.runId);
        const ev: JournalEvent = { kind: 'begin', at: new Date().toISOString(), run };
        const ok = await this.redis.eval(
            BEGIN_SCRIPT, 3, this.logKey(run.runId), this.runsKey, this.orderKey, run.runId, JSON.stringify(ev), orderMember(ev.at, run.runId),
        );
        if (ok !== 1) throw new Error(`run "${run.runId}" already exists`);
    }

    async step(runId: string, stepId: string, patch: StepPatch): Promise<void> {
        await this.append(runId, { kind: 'step', at: new Date().toISOString(), stepId, patch });
    }

    async update(runId: string, patch: RunPatch): Promise<void> {
        await this.append(runId, { kind: 'update', at: new Date().toISOString(), patch });
    }

    async claim(runId: string, owner: string, ttlMs: number): Promise<(() => Promise<void>) | null> {
        this.checkId(runId);
        const token = randomBytes(8).toString('hex');
        const ok = await this.redis.eval(CLAIM_SCRIPT, 1, this.claimKey(runId), owner, token, String(Math.max(1, Math.ceil(ttlMs))));
        if (ok !== 1) return null;
        return async () => {
            await this.redis.eval(RELEASE_SCRIPT, 1, this.claimKey(runId), `${owner}\n${token}`);
        };
    }

    async get(runId: string): Promise<JournalRun | undefined> {
        this.checkId(runId);
        const raw = await this.redis.lrange(this.logKey(runId), 0, -1);
        return foldEvents(raw.map(r => JSON.parse(r) as JournalEvent));
    }

    /**
     * Walks `<prefix>:runs:order` from the cursor, `SCAN_CHUNK` runs per round trip with their logs in one pipeline, until the page
     * is full or the runs end (audit B-19). Memory holds a page and one chunk. The filters are applied to the folded runs, so a filter
     * that few runs match walks more of the order to fill its page.
     */
    async list(filter?: JournalListFilter): Promise<JournalRun[]> {
        checkListFilter(filter);
        if (filter?.status && filter.status.length === 0) return [];
        await this.repairOrder();
        const limit = filter?.limit ?? Number.POSITIVE_INFINITY;
        const out: JournalRun[] = [];
        let from = filter?.after ? `(${orderMember(filter.after.startedAt, filter.after.runId)}` : '-';
        while (out.length < limit) {
            const members = await this.redis.zrangebylex(this.orderKey, from, '+', 'LIMIT', 0, SCAN_CHUNK);
            if (members.length === 0) break;
            const ids = members.map(m => m.slice(m.indexOf('\n') + 1));
            const pipe = this.redis.pipeline();
            for (const id of ids) pipe.lrange(this.logKey(id), 0, -1);
            const logs = (await pipe.exec()) ?? [];
            for (let i = 0; i < ids.length && out.length < limit; i++) {
                const [err, raw] = logs[i] ?? [new Error('no reply')];
                if (err) throw err;
                // A member whose log was deleted (a retention job that did not remove it from the order) folds to nothing: skipped.
                const run = foldEvents((raw as string[]).map(r => JSON.parse(r) as JournalEvent));
                if (run && journalMatches(run, filter)) out.push(run);
            }
            if (members.length < SCAN_CHUNK) break;
            from = `(${members[members.length - 1]}`;
        }
        return out;
    }

    /**
     * Runs begun by a version without `<prefix>:runs:order`, or by such a version still running next to this one, are only in
     * `<prefix>:runs`: when the order holds fewer runs, the missing ones are added from the first event of their log. Two counts
     * per `list` when nothing is missing; the whole set, once, when something is.
     */
    private async repairOrder(): Promise<void> {
        const counts = (await this.redis.pipeline().scard(this.runsKey).zcard(this.orderKey).exec()) ?? [];
        const [setErr, inSet] = counts[0] ?? [new Error('no reply')];
        const [orderErr, inOrder] = counts[1] ?? [new Error('no reply')];
        if (setErr) throw setErr;
        if (orderErr) throw orderErr;
        if (Number(inOrder) >= Number(inSet)) return;
        const ids = await this.redis.smembers(this.runsKey);
        for (let i = 0; i < ids.length; i += SCAN_CHUNK) {
            const chunk = ids.slice(i, i + SCAN_CHUNK);
            const pipe = this.redis.pipeline();
            for (const id of chunk) pipe.lindex(this.logKey(id), 0);
            const firsts = (await pipe.exec()) ?? [];
            const add: string[] = [];
            chunk.forEach((id, k) => {
                const [err, raw] = firsts[k] ?? [new Error('no reply')];
                if (err) throw err;
                if (typeof raw !== 'string') return;   // the log is gone: nothing to list
                const ev = JSON.parse(raw) as JournalEvent;
                if (ev.kind === 'begin') add.push('0', orderMember(ev.at, id));
            });
            if (add.length) await this.redis.zadd(this.orderKey, ...add);
        }
    }

    async close(): Promise<void> {
        if (this.owned) this.redis.disconnect();
    }

    private async append(runId: string, ev: JournalEvent): Promise<void> {
        this.checkId(runId);
        const ok = await this.redis.eval(APPEND_SCRIPT, 1, this.logKey(runId), JSON.stringify(ev));
        if (ok !== 1) throw new Error(`run "${runId}" does not exist`);
    }

    private checkId(id: string): void {
        if (!ID.test(id)) throw new Error(`invalid run id "${id}"`);
    }

    private get runsKey(): string { return `${this.prefix}:runs`; }
    private get orderKey(): string { return `${this.prefix}:runs:order`; }
    private logKey(runId: string): string { return `${this.prefix}:run:${runId}:log`; }
    private claimKey(runId: string): string { return `${this.prefix}:run:${runId}:claim`; }
}
