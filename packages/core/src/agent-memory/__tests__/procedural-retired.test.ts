import * as core from '../../index';
import { createMemorySystem } from '../MemorySystem';

/**
 * SPEC-0019 F7 (SPEC-0017 F6): `ProceduralMemory` is retired. Its `trigger -> action -> outcome` patterns are experiences of
 * the learning module (`createLearning`), where a pattern becomes a lesson and a proposed rule a person approves. Memory has
 * two tiers: episodic and semantic.
 */
describe('the memory system has no procedural tier', () => {
    it('offers the episodic and semantic tools, and no memory_learn_pattern', () => {
        const memory = createMemorySystem({ episodic: { provider: 'in-memory' }, semantic: { provider: 'in-memory' } });
        expect(memory.getTools().map((t) => t.name).sort()).toEqual(
            ['memory_recall', 'memory_remember', 'memory_save_knowledge', 'memory_search_knowledge', 'memory_unpin']);
        expect('procedural' in memory).toBe(false);
    });

    it('core no longer exports ProceduralMemory', () => {
        expect('ProceduralMemory' in core).toBe(false);
    });
});
