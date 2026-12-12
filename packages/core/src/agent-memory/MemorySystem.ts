import type { ToolDefinition } from '../types';
import { EpisodicMemory } from './EpisodicMemory';
import { SemanticMemory } from './SemanticMemory';
import { buildMemoryTools } from './tools';
import type { MemorySystemConfig } from './types';

/**
 * Unified facade for the agent memory system.
 *
 * - episodic:   time-ordered log of experiences (recall by keyword or tag)
 * - semantic:   knowledge base (recall by keyword or vector similarity)
 *
 * What worked or failed, learned from repetition, is the learning module (`createLearning`): it turns a repeated pattern
 * into a lesson and a rule that a person approves. The procedural tier that did this here was retired (SPEC-0019 F7).
 *
 * Use buildContextBlock() to inject relevant memories into system prompts,
 * and getTools() to register the memory tools with the agent engine.
 *
 * @example
 * const memory = createMemorySystem({
 *   episodic:   { provider: 'json', path: '~/.bk/memory/episodes.json' },
 *   semantic:   { provider: 'json', path: '~/.bk/memory/knowledge.json', embedFn: myEmbedder },
 *   retention:  { maxEpisodes: 1000, summarizeAfter: 100, summarizeFn: myLLMSummarizer },
 * });
 */
export class MemorySystem {
    readonly episodic: EpisodicMemory;
    readonly semantic: SemanticMemory;

    constructor(private readonly config: MemorySystemConfig = {}) {
        this.episodic   = new EpisodicMemory(config.episodic, config.retention);
        this.semantic   = new SemanticMemory(config.semantic, config.retention);
    }

    /**
     * Build a markdown context block combining relevant memories from both tiers.
     * Inject the result into agent system prompts for in-context retrieval.
     */
    async buildContextBlock(query: string): Promise<string> {
        const parts: string[] = [];

        const recent = this.episodic.recall(query, 5);
        if (recent.length > 0) {
            parts.push('## Relevant Past Experiences');
            for (const e of recent) {
                const date = e.createdAt.toISOString().slice(0, 10);
                const tagStr = e.tags.length ? ` [${e.tags.join(', ')}]` : '';
                parts.push(`- ${date}${tagStr}: ${e.content}`);
            }
        }

        const knowledge = await this.semantic.search(query, 3);
        if (knowledge.length > 0) {
            parts.push('## Relevant Knowledge');
            for (const k of knowledge) {
                parts.push(`- ${k.content}`);
            }
        }

        return parts.join('\n\n');
    }

    /** Returns pre-built ToolDefinitions to register with the agent engine. */
    getTools(): ToolDefinition[] {
        return buildMemoryTools(this.episodic, this.semantic);
    }
}

/**
 * The memory of each subject (SPEC-0052, ADR-0012): called once per subject the engine works for (a customer, a repository, a
 * device...), and the engine keeps what it returns. Return a different instance for every subject: an instance already given to
 * another subject fails the run.
 */
export type MemoryFactory = (subject: string) => MemorySystem;

/** Factory shorthand for MemorySystem. */
export function createMemorySystem(config?: MemorySystemConfig): MemorySystem {
    return new MemorySystem(config);
}
