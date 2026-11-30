import { randomUUID } from 'node:crypto';
import type { PendingReservation, Usage, UsageReservation, UsageReservationRequest, UsageStore } from '@backendkit-labs/agent-core';
import type { SqlClient, SqlQueryable } from '@backendkit-labs/agent-flow-sql';
import { MEASURE_SCALE, toMillionths, validateBy, validateOutcome, validateRequest } from './validate';

/**
 * `UsageStore` on SQL (SPEC-0047 F2): what a mandate has used of its totals, in two tables of the database you already run, so the totals
 * hold across processes, hosts and restarts.
 *
 * - `<prefix>entries(token, mandate_id, idem_key, bucket, at, status, is_use, ...)`: one row per reservation. `bucket` is the start of
 *   the minute of the call, in milliseconds: what the windows count by (D2).
 * - `<prefix>values(token, name, value)`: what the reservation set aside of each measure.
 *
 * A reservation is one transaction that reads what is used and inserts only if every total fits. Two reservations of one mandate never
 * run that transaction at the same time: SQLite takes the write lock at `BEGIN IMMEDIATE`, Postgres takes a lock on the mandate
 * (`lockMandate`). The same rules as the stores of core: the same key is the same reservation, a released one gives its amount back, an
 * unsettled one keeps counting until it is settled or an operator releases it.
 */
export interface SqlUsageStoreOptions {
    /** Prefix of the two table names. Letters, digits and `_`, starting with a letter or `_`. Default `usage_`. */
    tablePrefix?: string;
}

const MINUTE = 60_000;
const PREFIX = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/;
const SCHEMA = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * The bound of `bucket > ?` as an integer a BIGINT column takes. A window need not be whole milliseconds (`seconds: 1.0005`) and may be huge,
 * while `bucket` is whole: `bucket > t` is `bucket > floor(t)`, and below the safest integer nothing is left out anyway.
 */
const threshold = (t: number): number => Math.max(Number.MIN_SAFE_INTEGER, Math.floor(t));

export class SqlUsageStore implements UsageStore {
    protected readonly entries: string;
    protected readonly values: string;
    protected readonly schema: string | undefined;
    private readonly indexPrefix: string;

    constructor(protected readonly client: SqlClient, opts: SqlUsageStoreOptions & { schema?: string } = {}) {
        const prefix = opts.tablePrefix ?? 'usage_';
        // A table name cannot be a bound parameter, so the prefix is checked, never escaped.
        if (!PREFIX.test(prefix)) throw new Error(`invalid table prefix "${prefix}"`);
        if (opts.schema !== undefined && !SCHEMA.test(opts.schema)) throw new Error(`invalid schema "${opts.schema}"`);
        this.schema = opts.schema;
        const table = (name: string): string => (opts.schema ? `${opts.schema}.${prefix}${name}` : `${prefix}${name}`);
        this.entries = table('entries');
        this.values = table('values');
        this.indexPrefix = `${prefix}entries`;
    }

    /** Creates the tables and indexes if they do not exist. Safe to call on every start. The store never creates them by itself. */
    async migrate(): Promise<void> {
        await this.client.transaction(async tx => {
            await this.lock(tx, `migrate:${this.entries}`);
            for (const sql of this.ddl()) await tx.query(sql);
        });
    }

    /** The statements `migrate` runs, for an integrator who applies migrations with their own tool. */
    ddl(): string[] {
        return [
            `CREATE TABLE IF NOT EXISTS ${this.entries} (
                token TEXT PRIMARY KEY,
                mandate_id TEXT NOT NULL,
                idem_key TEXT NOT NULL,
                seq BIGINT NOT NULL,
                bucket BIGINT NOT NULL,
                at TEXT NOT NULL,
                status TEXT NOT NULL,
                is_use INTEGER NOT NULL,
                settled_at TEXT,
                released_by TEXT,
                released_reason TEXT
            )`,
            `CREATE TABLE IF NOT EXISTS ${this.values} (
                token TEXT NOT NULL,
                name TEXT NOT NULL,
                millionths BIGINT NOT NULL,
                PRIMARY KEY (token, name)
            )`,
            // The order of reservation within a mandate: what `pending` lists by, also for two in one millisecond.
            `CREATE UNIQUE INDEX IF NOT EXISTS ${this.indexPrefix}_seq_idx ON ${this.entries} (mandate_id, seq)`,
            `CREATE INDEX IF NOT EXISTS ${this.indexPrefix}_live_idx ON ${this.entries} (mandate_id, status, bucket)`,
            // The same key is one reservation while it is not released: what makes a retry count once (D8).
            `CREATE UNIQUE INDEX IF NOT EXISTS ${this.indexPrefix}_key_idx ON ${this.entries} (mandate_id, idem_key) WHERE status <> 'released'`,
        ];
    }

    /** Keeps other reservations of the same mandate out until this transaction ends. SQLite needs nothing: `BEGIN IMMEDIATE` already does. */
    protected async lock(_tx: SqlQueryable, _key: string): Promise<void> { /* SQLite: the write lock of the transaction */ }

    /** The time of the call when the request does not give one, in milliseconds. SQLite serves one host: the process's clock. */
    protected async now(_tx: SqlQueryable): Promise<number> { return Date.now(); }

    async reserve(r: UsageReservationRequest): Promise<UsageReservation> {
        validateRequest(r);
        return this.client.transaction(async tx => {
            await this.lock(tx, `mandate:${r.mandateId}`);
            const now = r.at?.getTime() ?? await this.now(tx);
            // The same key is the same reservation (a retry, a resumed step). One that was released never started: a new attempt reserves again.
            const same = await tx.query(`SELECT token FROM ${this.entries} WHERE mandate_id = ? AND idem_key = ? AND status <> 'released'`, [r.mandateId, r.key]);
            if (same.rows.length > 0) return { ok: true, token: String(same.rows[0]!.token), usage: (await this.usageOf(tx, r, now)).usage };

            const { usage: before, millionths } = await this.usageOf(tx, r, now);
            if (!r.beyond) {
                for (const [i, a] of r.amounts.entries()) {
                    if (millionths[i]! + toMillionths(a.value, 'up') > toMillionths(a.total, 'down')) return { ok: false, usage: before, over: { measure: a.name, needs: a.value } };
                }
                if (before.uses && before.uses.used + 1 > before.uses.total) return { ok: false, usage: before, over: { uses: true, needs: 1 } };
            }
            const token = randomUUID();
            // Under the lock of the mandate, so two reservations never take the same number.
            const last = await tx.query(`SELECT COALESCE(MAX(seq), 0) AS n FROM ${this.entries} WHERE mandate_id = ?`, [r.mandateId]);
            await tx.query(
                `INSERT INTO ${this.entries} (token, mandate_id, idem_key, seq, bucket, at, status, is_use) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
                [token, r.mandateId, r.key, Number(last.rows[0]?.n ?? 0) + 1, Math.floor(now / MINUTE) * MINUTE, new Date(now).toISOString(), r.uses ? 1 : 0],
            );
            for (const a of r.amounts) await tx.query(`INSERT INTO ${this.values} (token, name, millionths) VALUES (?, ?, ?)`, [token, a.name, toMillionths(a.value, 'up')]);
            // Its own minute is always inside every window, so what is used now is what was used plus this reservation.
            const usage: Usage = {
                measures: before.measures.map((m, i) => ({ ...m, used: (millionths[i]! + toMillionths(r.amounts[i]!.value, 'up')) / MEASURE_SCALE })),
                ...(before.uses ? { uses: { ...before.uses, used: before.uses.used + 1 } } : {}),
            };
            return { ok: true, token, usage };
        });
    }

    async settle(token: string, how: 'counted' | 'released'): Promise<void> {
        validateOutcome(how);
        await this.finish(token, how);
    }

    async pending(mandateId: string): Promise<PendingReservation[]> {
        const { rows } = await this.client.query(
            `SELECT token, idem_key, at FROM ${this.entries} WHERE mandate_id = ? AND status = 'pending' ORDER BY seq`, [mandateId],
        );
        // A plain array of this module: a driver's own (node:sqlite builds them in another realm) would not deep-equal one built here.
        const out: PendingReservation[] = [];
        for (const row of rows) out.push({ token: String(row.token), key: String(row.idem_key), at: String(row.at) });
        return out;
    }

    async release(token: string, by: { id: string; reason: string }): Promise<void> {
        validateBy(by);
        await this.finish(token, 'released', by);
    }

    /** Pending to counted or released, once. Settling again changes nothing; an unknown token throws. */
    private async finish(token: string, how: 'counted' | 'released', by?: { id: string; reason: string }): Promise<void> {
        if (typeof token !== 'string' || token.length === 0) throw new Error(`usage: no reservation "${String(token)}"`);
        const done = await this.client.query(
            `UPDATE ${this.entries} SET status = ?, settled_at = ?, released_by = ?, released_reason = ? WHERE token = ? AND status = 'pending'`,
            [how, new Date(await this.now(this.client)).toISOString(), by?.id ?? null, by?.reason ?? null, token],
        );
        if (done.rowCount > 0) return;
        const known = await this.client.query(`SELECT token FROM ${this.entries} WHERE token = ?`, [token]);
        if (known.rows.length === 0) throw new Error(`usage: no reservation "${token}"`);
    }

    /** What is used of each total of the request at `now`: every reservation of the mandate not released, within the window if there is one. */
    private async usageOf(tx: SqlQueryable, r: UsageReservationRequest, now: number): Promise<{ usage: Usage; millionths: number[] }> {
        // An entry counts until the END of its minute plus the window: `now < bucket + 1 min + window`, never less than the exact window.
        const since = (windowSeconds: number | undefined): [string, unknown[]] =>
            windowSeconds === undefined ? ['', []] : [' AND e.bucket > ?', [threshold(now - MINUTE - windowSeconds * 1000)]];
        const measures: Usage['measures'] = [];
        const millionths: number[] = [];
        for (const a of r.amounts) {
            const [cond, args] = since(a.windowSeconds);
            const { rows } = await tx.query(
                `SELECT CAST(COALESCE(SUM(v.millionths), 0) AS DOUBLE PRECISION) AS used FROM ${this.values} v JOIN ${this.entries} e ON e.token = v.token
                 WHERE e.mandate_id = ? AND e.status <> 'released' AND v.name = ?${cond}`,
                [r.mandateId, a.name, ...args],
            );
            // Whole millionths: SQLite and Postgres add integers exactly. Read as a double, which holds them exactly up to MAX_MEASURE and does
            // not throw past it (node:sqlite refuses an integer over 2^53), where approved calls beyond the mandate can take a sum.
            const used = Number(rows[0]?.used ?? 0);
            millionths.push(used);
            measures.push({ name: a.name, used: used / MEASURE_SCALE, total: a.total });
        }
        if (!r.uses) return { usage: { measures }, millionths };
        const [cond, args] = since(r.uses.windowSeconds);
        const { rows } = await tx.query(
            `SELECT COUNT(*) AS used FROM ${this.entries} e WHERE e.mandate_id = ? AND e.status <> 'released' AND e.is_use = 1${cond}`,
            [r.mandateId, ...args],
        );
        return { usage: { measures, uses: { used: Number(rows[0]?.used ?? 0), total: r.uses.total } }, millionths };
    }
}
