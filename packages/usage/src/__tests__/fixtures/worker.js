// A separate process reserving against one store (SPEC-0047 F2). Prints one JSON line: how many of its reservations passed.
//   node worker.js sqlite <file> <mandateId> <count> <total>
//   node worker.js postgres <url> <schema> <mandateId> <count> <total>
//   node worker.js redis <host:port> <prefix> <mandateId> <count> <total>
const { SqliteUsageStore, PostgresUsageStore, RedisUsageStore } = require('../../../dist/index.js');

(async () => {
    const [, , kind, ...rest] = process.argv;
    let store; let close; let mandateId; let count; let total;
    if (kind === 'sqlite') {
        const { DatabaseSync } = require('node:sqlite');
        const [file, m, c, t] = rest;
        mandateId = m; count = Number(c); total = Number(t);
        const db = new DatabaseSync(file);
        store = new SqliteUsageStore(db);
        close = async () => db.close();
    } else if (kind === 'redis') {
        const { Redis } = require('ioredis');
        const [hostPort, prefix, m, c, t] = rest;
        mandateId = m; count = Number(c); total = Number(t);
        const [host, port] = hostPort.split(':');
        const redis = new Redis({ host, port: Number(port) });
        store = new RedisUsageStore({ redis, prefix });
        close = async () => redis.disconnect();
    } else {
        const { Pool } = require('pg');
        const [url, schema, m, c, t] = rest;
        mandateId = m; count = Number(c); total = Number(t);
        const pool = new Pool({ connectionString: url, max: 5 });
        store = new PostgresUsageStore(pool, { schema });
        close = () => pool.end();
    }
    const results = await Promise.all(Array.from({ length: count }, (_, i) =>
        store.reserve({ mandateId, key: `${process.pid}-${i}`, amounts: [], uses: { total } })));
    process.stdout.write(JSON.stringify({ pid: process.pid, passed: results.filter(r => r.ok).length }) + '\n');
    await close();
})().catch(err => { process.stdout.write(JSON.stringify({ fatal: String((err && err.stack) || err) }) + '\n'); process.exit(1); });
