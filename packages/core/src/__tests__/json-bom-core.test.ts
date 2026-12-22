import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HistoryManager } from '../engine/HistoryManager';
import { FileLessonStore, FileRuleStore } from '../learning/stores';

// Files saved with a UTF-8 BOM (PowerShell 5 `Set-Content -Encoding utf8`, older Notepad) are the same JSON.
// Read as nothing, the history was overwritten at the next save; the approved rules and lessons threw instead of loading.
const BOM = '\uFEFF';
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bom-core-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('core JSON files saved with a BOM', () => {
    it('a saved history is loaded, and the next save keeps it', () => {
        const p = path.join(dir, 'history.json');
        fs.writeFileSync(p, BOM + JSON.stringify([{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'answer' }]));
        const h = new HistoryManager({ historyPath: p });
        expect(h.getAll().map(m => m.content)).toEqual(['earlier', 'answer']);
        h.push({ role: 'user', content: 'now' });
        h.save();
        expect(JSON.parse(fs.readFileSync(p, 'utf8')).map((m: { content: string }) => m.content)).toEqual(['earlier', 'answer', 'now']);
    });

    it('approved rules are listed, and adding one keeps them', async () => {
        const p = path.join(dir, 'rules.json');
        fs.writeFileSync(p, BOM + JSON.stringify([{ id: 'r1', text: 'one' }]));
        const store = new FileRuleStore(p);
        expect((await store.list()).map(r => r.id)).toEqual(['r1']);
        await store.add({ id: 'r2', text: 'two' } as never);
        expect((await store.list()).map(r => r.id)).toEqual(['r1', 'r2']);
    });

    it('taught lessons are listed, and adding one keeps them', async () => {
        const p = path.join(dir, 'lessons.json');
        fs.writeFileSync(p, BOM + JSON.stringify([{ id: 'l1', text: 'one' }]));
        const store = new FileLessonStore(p);
        expect((await store.list()).map(l => l.id)).toEqual(['l1']);
        await store.add({ id: 'l2', text: 'two' } as never);
        expect((await store.list()).map(l => l.id)).toEqual(['l1', 'l2']);
    });
});
