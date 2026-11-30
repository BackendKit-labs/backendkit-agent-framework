# @backendkit-labs/agent-usage

Where a mandate keeps what it has used of its totals, on **SQLite, Postgres and Redis**. A mandate of [`@backendkit-labs/agent-core`](https://www.npmjs.com/package/@backendkit-labs/agent-core) can say "up to 5 000 EUR in total" or "50 uses a day". `mandatePolicy({ usage })` enforces that, and this package lets the total hold for every process and host that shares the database, and across restarts ([SPEC-0047](https://github.com/BackendKit-labs/backendkit-agent-framework/blob/master/docs/specs/SPEC-0047-limite-acumulado-del-apoderamiento.md)).

For one process, `MemoryUsageStore` in core is enough. For the processes of one host, use `FileUsageStore` in core. This package is for totals that several hosts share, or that live in the database you already run.

## Install

```bash
npm install @backendkit-labs/agent-usage @backendkit-labs/agent-core
```

You need Node 22.13 or newer. The package has no driver dependency: you give it an open handle.
- **SQLite:** `node:sqlite` (built in) or `better-sqlite3`.
- **Postgres:** a `pg.Pool`.
- **Redis:** an `ioredis` client (`Redis` or `Cluster`), or anything with its `eval(script, numKeys, ...args)`.

## Use

```ts
import { Pool } from 'pg';
import { mandatePolicy } from '@backendkit-labs/agent-core';
import { PostgresUsageStore } from '@backendkit-labs/agent-usage';

const usage = new PostgresUsageStore(new Pool({ connectionString }), { schema: 'governance' });
await usage.migrate();                         // CREATE SCHEMA and the tables, if they do not exist; safe on every start

const policy = mandatePolicy({ verifier, usage }); // the same store for every process that uses the mandate
```

```ts
import { DatabaseSync } from 'node:sqlite';
import { SqliteUsageStore } from '@backendkit-labs/agent-usage';

const usage = new SqliteUsageStore(new DatabaseSync('./usage.db'));
await usage.migrate();
```

### Redis

```ts
import { Redis } from 'ioredis';
import { RedisUsageStore } from '@backendkit-labs/agent-usage';

const usage = new RedisUsageStore({ redis: new Redis(url) });   // nothing to migrate
```

- **Atomic:** a reservation is one Lua script.
- **Redis Cluster:** every key of a mandate carries the same hash tag, so they live in one slot.
- **Totals over the whole life** are kept as running sums. A window reads only the reservations inside it.
- **Measures are counted in millionths**, as whole numbers, in every store: in core, SQL and Redis.
  - Every store adds exactly and decides alike, at the edge of a total too: a reservation of 0.1 and one of 0.2 fill a total of 0.3.
  - A value is read as its decimal (`String(value)`), at every magnitude. Past the sixth decimal a value counts up and a total counts down, so never more than signed passes.
  - A sum the caller makes in floating point is what it is: 0.1 + 0.2 computed in JavaScript is 0.30000000000000004, and it counts as 0.300001.
  - A value or a total over 8 589 934 592 (2^33) is refused. Up to it, a JavaScript number holds every decimal of six places, so what was written is what is counted; past it, a number cannot carry six decimals.
  - The `max` of one call is not bound to that cap: it is compared exactly at any magnitude.

## What it guarantees

It passes the `UsageStore` conformance battery of core (`usageStoreConformance` in `@backendkit-labs/agent-core/testing`).

- **A total is never passed, even by calls at the same time.**
  - A reservation is one transaction that reads what is used and inserts only if every total fits.
  - In Postgres, the reservations of one mandate take a transaction lock on it (`pg_advisory_xact_lock`), so they run one at a time. Different mandates run in parallel.
  - In SQLite, the write lock of the file does the same, for every process that opens it.
  - In Redis, the reservation is a single Lua script.
- **The same idempotency key is the same reservation.** A retry counts once.
- **A reservation is settled after the call:**
  - `counted` if the call ran, or may have;
  - `released` if it never started, which gives the amount back.
  - A reservation that is never settled keeps counting. `pending(mandateId)` lists them, and `release(token, { id, reason })` gives one back on purpose, recording who and why.
- **Windows go by minutes.** A use leaves its window one minute after the exact moment at the earliest, never before.
  - In Postgres and Redis the time of a call is the clock of the server, so hosts whose clocks differ agree.
  - SQLite uses the clock of the process: it serves one host.

## Tables (SQL)

`migrate()` creates `<prefix>entries` (one row per reservation) and `<prefix>values` (what each reservation set aside of each measure). The prefix defaults to `usage_`. `ddl()` returns the statements, for those who apply migrations with their own tool.

The store never deletes rows: what a mandate used stays as its record.
