import { pgClient } from '@backendkit-labs/agent-flow-sql';
import type { PgPoolLike, SqlQueryable } from '@backendkit-labs/agent-flow-sql';
import { SqlUsageStore } from './sql-usage-store';
import type { SqlUsageStoreOptions } from './sql-usage-store';

export interface PostgresUsageStoreOptions extends SqlUsageStoreOptions {
    /** Schema that holds the tables (`governance` makes `governance.usage_entries`), created by `migrate`. Default: the connection's own. */
    schema?: string;
}

/**
 * `UsageStore` on Postgres (SPEC-0047 F2): the totals of a mandate hold for every process and host that shares the database. Give it a
 * `pg.Pool` and call `migrate()` once.
 *
 * ```ts
 * import { Pool } from 'pg';
 * const usage = new PostgresUsageStore(new Pool({ connectionString }), { schema: 'governance' });
 * await usage.migrate();
 * const policy = mandatePolicy({ verifier, usage });
 * ```
 *
 * - **Reservations of one mandate run one at a time:** each takes a transaction lock on the mandate (`pg_advisory_xact_lock`), released at
 *   commit. Reservations of different mandates run in parallel.
 * - **The time of a call is the database's** (`clock_timestamp()`), so hosts whose clocks differ agree on the windows (audit B-18).
 *
 * The pool is yours; the store never closes it.
 */
export class PostgresUsageStore extends SqlUsageStore {
    constructor(pool: PgPoolLike, opts: PostgresUsageStoreOptions = {}) {
        super(pgClient(pool), opts);
    }

    protected override async lock(tx: SqlQueryable, key: string): Promise<void> {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`${this.entries}:${key}`]);
    }

    protected override async now(tx: SqlQueryable): Promise<number> {
        const { rows } = await tx.query('SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now');
        return Number(rows[0]!.now);
    }

    /** As the base, plus `CREATE SCHEMA IF NOT EXISTS` when a schema was given. */
    override ddl(): string[] {
        const statements = super.ddl();
        return this.schema ? [`CREATE SCHEMA IF NOT EXISTS ${this.schema}`, ...statements] : statements;
    }
}
