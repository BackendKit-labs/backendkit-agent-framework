/**
 * What a mandate has used of its totals (SPEC-0047). A mandate can say "up to N in total", over its whole life or over a sliding window, on any
 * measure and on its number of uses; a `UsageStore` keeps what was used so that the total holds across calls at the same time, processes and
 * restarts.
 *
 * A call RESERVES what it needs before it runs, in one atomic step that checks every total, and the reservation is SETTLED after: counted (it ran,
 * or may have) or released (it never started). A reservation that is never settled keeps counting (D9): letting it go by itself could give budget
 * back to a call that did have an effect. The operator lists them (`pending`) and releases them on purpose (`release`).
 *
 * Windows are kept in buckets of one minute (D2): a use leaves its window at the earliest one minute after the exact moment, never before.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from '../shared/utils/atomic-write';
import { withFileLock } from '../shared/utils/file-lock';

/** What was used of each total, after a reservation (or before a refused one). Uses go apart: a measure may be called "uses" in an issued credential. */
export interface Usage {
    measures: Array<{ name: string; used: number; total: number }>;
    uses?: { used: number; total: number };
}

export interface UsageReservationRequest {
    mandateId: string;
    /** The idempotency key the tool receives (SPEC-0047 D8): the same key is the same reservation, two keys are two. Never a hash of the arguments. */
    key: string;
    /** One per measure of the mandate that has a total. */
    amounts: Array<{ name: string; value: number; total: number; windowSeconds?: number }>;
    /** `limits.uses`: this call is one use. */
    uses?: { total: number; windowSeconds?: number };
    /** Count it even if it does not fit: a call beyond the mandate that a person approved and that ran (D10). */
    beyond?: boolean;
    /** The moment of the call. For tests; the shared stores use the clock of the database (audit B-18). */
    at?: Date;
}

export type UsageReservation =
    | { ok: true; token: string; usage: Usage }
    | { ok: false; usage: Usage; over: { measure?: string; uses?: true; needs: number } };

export interface PendingReservation { token: string; key: string; at: string }

export interface UsageStore {
    /** Atomic: if every amount (and the use) fits under its total, sets them aside and returns the reservation; else what does not fit. */
    reserve(request: UsageReservationRequest): Promise<UsageReservation>;
    /** After the call: `counted` (it ran or may have) or `released` (it never started). Settling again changes nothing. An unknown token throws. */
    settle(token: string, how: 'counted' | 'released'): Promise<void>;
    /** What was reserved for this mandate and never settled. */
    pending(mandateId: string): Promise<PendingReservation[]>;
    /** The operator gives a reservation that was never settled back, on purpose. It stays recorded with who and why. */
    release(token: string, by: { id: string; reason: string }): Promise<void>;
}

// ── The state both stores share ──────────────────────────────────────────────────────────────────────────────

const MINUTE = 60_000;
const NAME = /^[a-z][a-z0-9_]{0,31}$/;

interface Entry {
    mandateId: string;
    key: string;
    /** Start of the minute of the call: what the windows count by. */
    bucket: number;
    at: string;
    status: 'pending' | 'counted' | 'released';
    values: Record<string, number>;
    use: boolean;
    releasedBy?: { id: string; reason: string };
}

interface State { version: 1; entries: Record<string, Entry> }

const empty = (): State => ({ version: 1, entries: {} });
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
/** An id the shared stores can index and keep as text: non-empty, at most 512 bytes in UTF-8, no NUL. */
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000') && Buffer.byteLength(v, 'utf8') <= 512;
const isNote = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000');

/**
 * Measures are counted in millionths, as whole numbers, so every store adds them exactly and decides alike, at the edge of a total too
 * (in floating point 0.1 + 0.2 is more than 0.3). A value finer than a millionth counts up and a total down: never more than signed.
 * The largest value or total is what a whole number of millionths holds exactly in a double (Lua in Redis has no other number).
 */
export const MEASURE_SCALE = 1_000_000;
/**
 * The largest value or total: 2^33. Up to it a double holds every decimal of six places (the gap between two doubles stays under a
 * millionth), so what was written is what is counted; past it a double cannot even carry the six decimals.
 */
export const MAX_MEASURE = 2 ** 33;

/**
 * A measure in millionths, read from its shortest decimal form (`String(value)`: what was written, `0.1` is "0.1"), with whole-number
 * arithmetic on its digits: exact and in the asked direction at every magnitude, with no tolerance. Digits past the sixth decimal count
 * the last millionth up for a value and are dropped for a total. A sum the caller made in floating point (0.1 + 0.2 = 0.30000000000000004)
 * is what it is: it counts as 0.300001.
 *
 * As a `number` it is exact up to MAX_MEASURE, the domain of the stores. Past it, use `millionthsExact`.
 */
export function toMillionths(value: number, round: 'up' | 'down'): number {
    return Number(millionthsExact(value, round));
}

/** As `toMillionths`, as a bigint: exact for any finite value, of any magnitude (a per-call max is not bound to MAX_MEASURE). */
export function millionthsExact(value: number, round: 'up' | 'down'): bigint {
    const [mantissa, exp = '0'] = String(value).toLowerCase().split('e');
    const [whole, fraction = ''] = mantissa!.split('.');
    const digits = whole! + fraction;
    const point = whole!.length + Number(exp);
    const intDigits = point <= 0 ? '0' : point >= digits.length ? digits + '0'.repeat(point - digits.length) : digits.slice(0, point);
    const fracDigits = point <= 0 ? '0'.repeat(-point) + digits : point >= digits.length ? '' : digits.slice(point);
    const n = BigInt(intDigits) * BigInt(MEASURE_SCALE) + BigInt((fracDigits + '000000').slice(0, 6));
    return round === 'up' && /[1-9]/.test(fracDigits.slice(6)) ? n + 1n : n;
}

const fromMillionths = (n: number): number => n / MEASURE_SCALE;

function validate(r: UsageReservationRequest): void {
    if (!isId(r.mandateId)) throw new Error('usage: mandateId has to be a non-empty string of at most 512 bytes, without NUL');
    if (!isId(r.key)) throw new Error('usage: key has to be a non-empty string of at most 512 bytes, without NUL');
    if (!Array.isArray(r.amounts)) throw new Error('usage: amounts has to be a list');
    const seen = new Set<string>();
    for (const a of r.amounts) {
        if (!a || typeof a.name !== 'string' || !NAME.test(a.name)) throw new Error(`usage: invalid measure name ${JSON.stringify(a?.name)}`);
        if (seen.has(a.name)) throw new Error(`usage: the measure "${a.name}" appears twice`);
        seen.add(a.name);
        if (!isNumber(a.value)) throw new Error(`usage: the value of "${a.name}" is not a number of 0 or more`);
        if (!isNumber(a.total)) throw new Error(`usage: the total of "${a.name}" is not a number of 0 or more`);
        if (a.value > MAX_MEASURE || a.total > MAX_MEASURE) throw new Error(`usage: the value and total of "${a.name}" have to be at most ${MAX_MEASURE}, the largest counted exactly`);
        if (a.windowSeconds !== undefined && !(isNumber(a.windowSeconds) && a.windowSeconds > 0)) throw new Error(`usage: the window of "${a.name}" is not a positive number of seconds`);
    }
    if (r.uses !== undefined) {
        if (!isNumber(r.uses.total)) throw new Error('usage: the total of uses is not a number of 0 or more');
        if (r.uses.windowSeconds !== undefined && !(isNumber(r.uses.windowSeconds) && r.uses.windowSeconds > 0)) throw new Error('usage: the window of uses is not a positive number of seconds');
    }
    if (r.at !== undefined && !(r.at instanceof Date && Number.isFinite(r.at.getTime()))) throw new Error('usage: at has to be a valid Date');
}

/** Does an entry still count, for a window, at `now`? It counts until the END of its minute plus the window: never less than the exact window. */
const inWindow = (e: Entry, windowSeconds: number | undefined, now: number): boolean =>
    windowSeconds === undefined || now < e.bucket + MINUTE + windowSeconds * 1000;

function usageOf(state: State, r: UsageReservationRequest, now: number, skip?: string): Usage {
    const live = Object.entries(state.entries)
        .filter(([token, e]) => token !== skip && e.mandateId === r.mandateId && e.status !== 'released')
        .map(([, e]) => e);
    const measures = r.amounts.map(a => ({
        name: a.name,
        used: fromMillionths(usedMillionths(live, a, now)),
        total: a.total,
    }));
    const uses = r.uses ? { used: live.filter(e => e.use && inWindow(e, r.uses!.windowSeconds, now)).length, total: r.uses.total } : undefined;
    return { measures, ...(uses ? { uses } : {}) };
}

/** What the live entries set aside of a measure, in millionths, within its window if it has one. */
function usedMillionths(live: Entry[], a: UsageReservationRequest['amounts'][number], now: number): number {
    return live.filter(e => inWindow(e, a.windowSeconds, now)).reduce((s, e) => s + toMillionths(e.values[a.name] ?? 0, 'up'), 0);
}

/** The whole reservation, as one change of the state: what both stores run inside their lock. */
function reserveIn(state: State, r: UsageReservationRequest): UsageReservation {
    validate(r);
    const now = r.at?.getTime() ?? Date.now();
    // The same key is the same reservation (a retry, a resumed step). One that was released never started: a new attempt reserves again.
    const same = Object.entries(state.entries).find(([, e]) => e.mandateId === r.mandateId && e.key === r.key && e.status !== 'released');
    if (same) return { ok: true, token: same[0], usage: usageOf(state, r, now) };

    const before = usageOf(state, r, now);
    if (!r.beyond) {
        const live = Object.values(state.entries).filter(e => e.mandateId === r.mandateId && e.status !== 'released');
        for (const a of r.amounts) {
            if (usedMillionths(live, a, now) + toMillionths(a.value, 'up') > toMillionths(a.total, 'down')) {
                return { ok: false, usage: before, over: { measure: a.name, needs: a.value } };
            }
        }
        if (before.uses && before.uses.used + 1 > before.uses.total) return { ok: false, usage: before, over: { uses: true, needs: 1 } };
    }
    const token = randomUUID();
    state.entries[token] = {
        mandateId: r.mandateId, key: r.key, bucket: Math.floor(now / MINUTE) * MINUTE, at: new Date(now).toISOString(), status: 'pending',
        values: Object.fromEntries(r.amounts.map(a => [a.name, a.value])), use: r.uses !== undefined,
    };
    return { ok: true, token, usage: usageOf(state, r, now) };
}

function settleIn(state: State, token: string, how: 'counted' | 'released', by?: { id: string; reason: string }): void {
    const e = state.entries[token];
    if (!e) throw new Error(`usage: no reservation "${token}"`);
    if (how !== 'counted' && how !== 'released') throw new Error(`usage: a reservation is settled as counted or released, not ${String(how)}`);
    if (e.status !== 'pending') return;   // settled once: it stays as it was
    e.status = how;
    if (by) e.releasedBy = by;
}

const pendingIn = (state: State, mandateId: string): PendingReservation[] =>
    Object.entries(state.entries).filter(([, e]) => e.mandateId === mandateId && e.status === 'pending').map(([token, e]) => ({ token, key: e.key, at: e.at }));

function checkBy(by: { id: string; reason: string }): void {
    if (!by || !isNote(by.id) || !isNote(by.reason)) throw new Error('usage: release needs who releases it and why, without NUL');
}

// ── In memory ────────────────────────────────────────────────────────────────────────────────────────────────

/** In memory: for tests and for a single process whose totals need not outlive it. Each step runs whole between two awaits, so it is atomic. */
export class MemoryUsageStore implements UsageStore {
    private readonly state = empty();
    async reserve(request: UsageReservationRequest): Promise<UsageReservation> { return reserveIn(this.state, request); }
    async settle(token: string, how: 'counted' | 'released'): Promise<void> { settleIn(this.state, token, how); }
    async pending(mandateId: string): Promise<PendingReservation[]> { return pendingIn(this.state, mandateId); }
    async release(token: string, by: { id: string; reason: string }): Promise<void> { checkBy(by); settleIn(this.state, token, 'released', by); }
}

// ── In a file ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * In one JSON file, for the processes of one host: every step reads the file, changes it and writes it back under the file's lock
 * (`withFileLock`), so two processes, or two objects over the same file, never pass the total together. For processes on several hosts,
 * use the SQL or Redis store (`@backendkit-labs/agent-usage`).
 */
export class FileUsageStore implements UsageStore {
    constructor(private readonly path: string) {}

    private read(): State {
        if (!existsSync(this.path)) return empty();
        const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as State;
        if (parsed?.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) throw new Error(`usage: ${this.path} is not a usage file`);
        return parsed;
    }

    private async change<T>(fn: (state: State) => T, write = true): Promise<T> {
        return withFileLock(this.path, async () => {
            const state = this.read();
            const out = fn(state);
            if (write) await atomicWrite(this.path, JSON.stringify(state));
            return out;
        });
    }

    async reserve(request: UsageReservationRequest): Promise<UsageReservation> { return this.change(s => reserveIn(s, request)); }
    async settle(token: string, how: 'counted' | 'released'): Promise<void> { await this.change(s => settleIn(s, token, how)); }
    async pending(mandateId: string): Promise<PendingReservation[]> { return this.change(s => pendingIn(s, mandateId), false); }
    async release(token: string, by: { id: string; reason: string }): Promise<void> { checkBy(by); await this.change(s => settleIn(s, token, 'released', by)); }
}
