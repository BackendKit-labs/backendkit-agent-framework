/** Audit 2026-11-26, D-04: two checkpoints of one feature close together do not overwrite each other. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createCheckpoint, listCheckpoints } from '../index';

describe('checkpoint names (D-04)', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-cp-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('three checkpoints of the same feature in the same second are three files, all listed', async () => {
        const files = await Promise.all([
            createCheckpoint(dir, 'login', 'first', 's1'),
            createCheckpoint(dir, 'login', 'second', 's2'),
            createCheckpoint(dir, 'login', 'third', 's3'),
        ]);
        expect(new Set(files).size).toBe(3);
        const bodies = files.map(f => fs.readFileSync(f, 'utf-8'));
        expect(bodies.some(b => b.includes('first'))).toBe(true);
        expect(bodies.some(b => b.includes('third'))).toBe(true);
        expect(await listCheckpoints(dir)).toHaveLength(3);
    });
});
