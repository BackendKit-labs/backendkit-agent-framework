import { SemanticMemory, DEFAULT_MAX_KNOWLEDGE } from '../SemanticMemory';
import { MemorySystem } from '../MemorySystem';

describe('SemanticMemory — entry cap', () => {
    it('keeps the newest maxKnowledge entries and drops the oldest', async () => {
        const mem = new SemanticMemory({}, { maxKnowledge: 3 });
        for (const w of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) await mem.index(`note about ${w}`);
        expect(mem.count()).toBe(3);
        expect(await mem.search('alpha')).toEqual([]);          // oldest two gone
        expect(await mem.search('bravo')).toEqual([]);
        expect((await mem.search('echo')).map(k => k.content)).toEqual(['note about echo']);
    });

    it('has a default cap, and Infinity removes it', async () => {
        expect(DEFAULT_MAX_KNOWLEDGE).toBe(5_000);
        const open = new SemanticMemory({}, { maxKnowledge: Infinity });
        for (let i = 0; i < 20; i++) await open.index(`entry ${i}`);
        expect(open.count()).toBe(20);
    });

    it('a persisted store is capped too', async () => {
        const fs = await import('fs'); const os = await import('os'); const path = await import('path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sem-'));
        try {
            const file = path.join(dir, 'k.json');
            const mem = new SemanticMemory({ provider: 'json', path: file }, { maxKnowledge: 2 });
            for (let i = 0; i < 6; i++) await mem.index(`fact ${i}`);
            expect(new SemanticMemory({ provider: 'json', path: file }).count()).toBe(2);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});

describe('MemorySystem passes retention to every store', () => {
    it('caps semantic through the shared retention config', async () => {
        const sys = new MemorySystem({ retention: { maxKnowledge: 2 } });
        for (let i = 0; i < 5; i++) await sys.semantic.index(`k${i}`);
        expect(sys.semantic.count()).toBe(2);
    });
});
