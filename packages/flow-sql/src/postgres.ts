import { SqlRunJournal } from './sql-run-journal';
import type { SqlRunJournalOptions } from './sql-run-journal';
import type { SqlClient, SqlQueryable, SqlRows } from './client';

/** What `pg` returns from a query. `rowCount` is null for statements that have no count (DDL). */
export interface PgQueryResult {
    rows: Array<Record<string, unknown>>;
    rowCount: number | null;
}

export interface PgQueryable {
    query(text: string, values?: unknown[]): Promise<PgQueryResult>;
}

/** A client checked out of a pool. `release(true)` throws the connection away instead of returning it. */
export interface PgPoolClient extends PgQueryable {
    release(destroy?: boolean | Error): void;
}

/** The part of `pg.Pool` the journal uses. A `pg.Pool` satisfies it as it is. */
export interface PgPoolLike extends PgQueryable {
    connect(): Promise<PgPoolClient>;
}

/**
 * `?` placeholders to `$1, $2...`. A `?` inside a single-quoted literal is text, not a parameter. The journal writes no `?` inside
 * a literal and no operator that uses one, so this is all the conversion it needs.
 */
export function toPositional(sql: string): string {
    // A `?` is a parameter only in plain SQL: not in a 'literal', a "quoted identifier", a -- line comment, a /* block
    // comment */ or a $tag$ dollar-quoted body $tag$. Those used to be rewritten too, corrupting the statement (audit B-20).
    // (Postgres' jsonb `?` operator cannot be told from a parameter: write it as `jsonb_exists(...)` in these queries.)
    let n = 0;
    let out = '';
    let i = 0;
    const copyUntil = (end: string, from: number): number => {
        const at = sql.indexOf(end, from);
        const stop = at === -1 ? sql.length : at + end.length;
        out += sql.slice(i, stop);
        return stop;
    };
    while (i < sql.length) {
        const ch = sql[i];
        if (ch === "'" || ch === '"') {
            // A doubled quote inside is an escaped one: stay inside.
            let j = i + 1;
            while (j < sql.length && !(sql[j] === ch && sql[j + 1] !== ch)) j += sql[j] === ch ? 2 : 1;
            out += sql.slice(i, j + 1);
            i = j + 1;
        } else if (ch === '-' && sql[i + 1] === '-') {
            i = copyUntil('\n', i + 2);
        } else if (ch === '/' && sql[i + 1] === '*') {
            i = copyUntil('*/', i + 2);
        } else if (ch === '$' && /^\$[A-Za-z_]*\$/.test(sql.slice(i))) {
            const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))![0];
            i = copyUntil(tag, i + tag.length);
        } else {
            out += ch === '?' ? `$${++n}` : ch;
            i++;
        }
    }
    return out;
}

const rows = (r: PgQueryResult): SqlRows => ({ rows: r.rows, rowCount: r.rowCount ?? r.rows.length });
const bind = (params: readonly unknown[] | undefined): unknown[] | undefined => params?.map(p => (p === undefined ? null : p));

/**
 * A `SqlClient` over a `pg.Pool` (or anything shaped like one). A transaction takes its own connection from the pool, so
 * transactions of one process run in parallel and Postgres keeps them apart; unlike SQLite there is no process-wide queue.
 */
export function pgClient(pool: PgPoolLike): SqlClient {
    const on = (q: PgQueryable): SqlQueryable => ({
        query: async (sql, params) => rows(await q.query(toPositional(sql), bind(params))),
    });
    return {
        ...on(pool),
        transaction: async <T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T> => {
            const conn = await pool.connect();
            let broken = false;
            try {
                await conn.query('BEGIN');
                const result = await fn(on(conn));
                await conn.query('COMMIT');
                return result;
            } catch (err) {
                try { await conn.query('ROLLBACK'); } catch { broken = true; } // a connection that cannot roll back is not reused
                throw err;
            } finally {
                conn.release(broken);
            }
        },
    };
}

/**
 * `RunJournal` on Postgres (SPEC-0028 F2): the runs live in the database you already run, and any process that shares it can resume
 * them. Give it a `pg.Pool` and call `migrate()` once.
 *
 * ```ts
 * import { Pool } from 'pg';
 * const journal = new PostgresRunJournal(new Pool({ connectionString }), { schema: 'flows' });
 * await journal.migrate();
 * await runFlow(def, { journal, runId, executor });
 * ```
 *
 * The claim expires by the database's clock, so processes on hosts whose clocks differ agree on it (audit B-18). The pool
 * is yours; the journal never closes it.
 */
export class PostgresRunJournal extends SqlRunJournal {
    constructor(pool: PgPoolLike, opts: SqlRunJournalOptions = {}) {
        super(pgClient(pool), opts);
    }

    /** `clock_timestamp()`: the server's time now (not the transaction's start), in milliseconds. */
    protected override dbNowMs(): string {
        return `(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint`;
    }

    /** The default collation of Postgres follows the locale (`a` < `B` < `b`, `-` ignored): `list` promises code-unit order. */
    protected override ordered(column: string): string {
        return `${column} COLLATE "C"`;
    }

    /** As the base, plus `CREATE SCHEMA IF NOT EXISTS` when a schema was given. */
    override ddl(): string[] {
        const statements = super.ddl();
        return this.schema ? [`CREATE SCHEMA IF NOT EXISTS ${this.schema}`, ...statements] : statements;
    }
}
