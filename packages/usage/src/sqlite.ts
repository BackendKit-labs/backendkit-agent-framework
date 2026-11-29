import { sqliteClient } from '@backendkit-labs/agent-flow-sql';
import type { SqliteClientOptions, SyncSqliteDb } from '@backendkit-labs/agent-flow-sql';
import { SqlUsageStore } from './sql-usage-store';
import type { SqlUsageStoreOptions } from './sql-usage-store';

export type SqliteUsageStoreOptions = SqlUsageStoreOptions & SqliteClientOptions;

/**
 * `UsageStore` on SQLite (SPEC-0047 F2): one file, no service, for the processes of one host. Give it an open handle, `new DatabaseSync(path)`
 * from `node:sqlite` or a `better-sqlite3` `Database`, and call `migrate()` once.
 *
 * ```ts
 * import { DatabaseSync } from 'node:sqlite';
 * const usage = new SqliteUsageStore(new DatabaseSync('./usage.db'));
 * await usage.migrate();
 * const policy = mandatePolicy({ verifier, usage });
 * ```
 *
 * Several processes can open the same file: SQLite's lock keeps their reservations apart. The time of a call is the process's clock;
 * for processes on several hosts, use `PostgresUsageStore`. One handle serves one store; the caller closes it.
 */
export class SqliteUsageStore extends SqlUsageStore {
    constructor(db: SyncSqliteDb, opts: SqliteUsageStoreOptions = {}) {
        super(sqliteClient(db, opts), { tablePrefix: opts.tablePrefix });
    }
}
