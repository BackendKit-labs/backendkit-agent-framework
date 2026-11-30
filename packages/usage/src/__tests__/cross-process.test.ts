import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real processes over one store (SPEC-0047 F2). Within one process the SQLite client queues every statement, so only separate processes
// show that the database itself keeps the total. They use the BUILT package (the CI builds before it tests): without `dist` they fail.
const worker = join(__dirname, 'fixtures', 'worker.js');
const dist = join(__dirname, '..', '..', 'dist', 'index.js');
const url = process.env.TEST_POSTGRES_URL;
if (!url && process.env.REQUIRE_POSTGRES) throw new Error('REQUIRE_POSTGRES is set and TEST_POSTGRES_URL is not');

function run(args: string[]): Promise<{ passed: number }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--no-warnings', worker, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; let err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => {
            let line: { passed?: number; fatal?: string } = {};
            try { line = JSON.parse(out.trim().split('\n').pop() || '{}'); } catch { /* reported below */ }
            if (code !== 0 || line.fatal || typeof line.passed !== 'number') return reject(new Error(`worker exited ${code}: ${line.fatal ?? ''}${err}${out}`));
            resolve(line as { passed: number });
        });
    });
}

describe('across processes', () => {
    beforeAll(() => { if (!existsSync(dist)) throw new Error('dist is not built: run `npm run build` first'); });

    it('four processes reserving 10 uses each against a total of 7 on one SQLite file: exactly 7 pass', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'usage-xp-'));
        try {
            const file = join(dir, 'u.db');
            const { DatabaseSync } = require('node:sqlite');
            const { SqliteUsageStore } = require(dist);
            const db = new DatabaseSync(file);
            await new SqliteUsageStore(db).migrate();
            db.close();
            const results = await Promise.all([0, 1, 2, 3].map(() => run(['sqlite', file, 'm-xp', '10', '7'])));
            expect(results.reduce((s, r) => s + r.passed, 0)).toBe(7);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    }, 60_000);

    (url ? it : it.skip)('four processes reserving 10 uses each against a total of 7 on one Postgres: exactly 7 pass', async () => {
        const { Pool } = require('pg');
        const { PostgresUsageStore } = require(dist);
        const schema = `usage_xp_${Date.now().toString(36)}`;
        const pool = new Pool({ connectionString: url, max: 1 });
        try {
            await new PostgresUsageStore(pool, { schema }).migrate();
            const results = await Promise.all([0, 1, 2, 3].map(() => run(['postgres', url!, schema, 'm-xp', '10', '7'])));
            expect(results.reduce((s, r) => s + r.passed, 0)).toBe(7);
        } finally {
            await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
            await pool.end();
        }
    }, 60_000);

    const redisHost = process.env.REDIS_HOST ?? 'localhost';
    const redisPort = process.env.REDIS_PORT ?? '6379';
    it('four processes reserving 10 uses each against a total of 7 on one Redis: exactly 7 pass', async () => {
        const up = await new Promise<boolean>(res => { const s = require('node:net').connect(Number(redisPort), redisHost); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
        if (!up && process.env.REQUIRE_REDIS) throw new Error('REQUIRE_REDIS is set and Redis is not reachable');
        if (!up) return;
        const prefix = `usage-xp-${Date.now().toString(36)}`;
        const results = await Promise.all([0, 1, 2, 3].map(() => run(['redis', `${redisHost}:${redisPort}`, prefix, 'm-xp', '10', '7'])));
        expect(results.reduce((s, r) => s + r.passed, 0)).toBe(7);
    }, 60_000);
});
