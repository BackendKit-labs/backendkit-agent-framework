import { usageStoreConformance } from '@backendkit-labs/agent-core/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteUsageStore } from '../index';

// The battery of core (SPEC-0047 F1a) against SQLite, through both drivers it accepts. One file per battery: every store of it is over the
// same storage, so "two stores over the same storage" is real.
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => { close(): void } };
const BetterSqlite = require('better-sqlite3') as new (path: string) => { close(): void };

const dir = mkdtempSync(join(tmpdir(), 'usage-sqlite-'));
const handles: Array<{ close(): void }> = [];
afterAll(() => { for (const h of handles) h.close(); rmSync(dir, { recursive: true, force: true }); });

function battery(name: string, open: (file: string) => { close(): void }) {
    const file = join(dir, `${name}.db`);
    usageStoreConformance(`SqliteUsageStore (${name})`, {
        make: async () => { const db = open(file); handles.push(db); const s = new SqliteUsageStore(db as never); await s.migrate(); return s; },
    });
}
battery('node-sqlite', f => new DatabaseSync(f));
battery('better-sqlite3', f => new BetterSqlite(f));

describe('SqliteUsageStore', () => {
    it('rejects a table prefix it cannot put in a statement', () => {
        const db = new DatabaseSync(':memory:'); handles.push(db);
        expect(() => new SqliteUsageStore(db as never, { tablePrefix: 'x; DROP' })).toThrow(/invalid table prefix/);
    });

    it('migrate is safe to run again, and keeps what was used', async () => {
        const db = new DatabaseSync(':memory:'); handles.push(db);
        const s = new SqliteUsageStore(db as never);
        await s.migrate();
        expect((await s.reserve({ mandateId: 'm', key: 'k1', amounts: [], uses: { total: 1 } })).ok).toBe(true);
        await s.migrate();
        expect((await s.reserve({ mandateId: 'm', key: 'k2', amounts: [], uses: { total: 1 } })).ok).toBe(false);
    });

    it('what was used outlives the handle: a new one over the same file sees it', async () => {
        const file = join(dir, 'restart.db');
        const a = new DatabaseSync(file);
        const first = new SqliteUsageStore(a as never); await first.migrate();
        expect((await first.reserve({ mandateId: 'm', key: 'k1', amounts: [{ name: 'amount', value: 70, total: 100 }] })).ok).toBe(true);
        a.close();
        const b = new DatabaseSync(file); handles.push(b);
        const second = new SqliteUsageStore(b as never);
        const r = await second.reserve({ mandateId: 'm', key: 'k2', amounts: [{ name: 'amount', value: 40, total: 100 }] });
        expect(r).toMatchObject({ ok: false, usage: { measures: [{ name: 'amount', used: 70, total: 100 }] } });
    });
});
