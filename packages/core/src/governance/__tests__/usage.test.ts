/** SPEC-0047 F1a: the two stores of agent-core against the shared battery. SQL and Redis run it from agent-usage (F2). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileUsageStore, MemoryUsageStore } from '../usage';
import { usageStoreConformance } from '../../testing';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'usage-')); dirs.push(d); return d; };

const memory = new MemoryUsageStore();   // one object: every make() sees the same reservations
usageStoreConformance('MemoryUsageStore', { make: () => memory });

const file = join(dir(), 'usage.json');
// Every make() is a new object over the same file, as separate processes would be.
usageStoreConformance('FileUsageStore', { make: () => new FileUsageStore(file), timeoutMs: 60_000 });

describe('FileUsageStore', () => {
    it('keeps the reservations after the object is gone (a restart)', async () => {
        const path = join(dir(), 'u.json');
        const r = await new FileUsageStore(path).reserve({ mandateId: 'm', key: 'k1', amounts: [{ name: 'amount', value: 100, total: 100 }] });
        expect(r.ok).toBe(true);
        expect((await new FileUsageStore(path).reserve({ mandateId: 'm', key: 'k2', amounts: [{ name: 'amount', value: 1, total: 100 }] })).ok).toBe(false);
        expect(await new FileUsageStore(path).pending('m')).toHaveLength(1);   // never settled: it keeps counting (D9)
    });

    it('refuses a file that is not its own instead of starting from zero', async () => {
        const path = join(dir(), 'other.json');
        writeFileSync(path, JSON.stringify({ something: 'else' }));
        await expect(new FileUsageStore(path).reserve({ mandateId: 'm', key: 'k', amounts: [] })).rejects.toThrow(/not a usage file/);
    });
});
