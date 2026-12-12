import { defineTool, z } from '../tools/defineTool';
import { ToolError } from '../tools/tool-error';
import type { ExecutionContext, ToolDefinition } from '../types';
import type { EpisodicMemory } from './EpisodicMemory';
import type { SemanticMemory } from './SemanticMemory';

interface MemoryTiers { episodic: EpisodicMemory; semantic: SemanticMemory }

export function buildMemoryTools(
    episodic: EpisodicMemory,
    semantic: SemanticMemory,
): ToolDefinition[] {
    return memoryTools(() => ({ episodic, semantic }));
}

/**
 * The memory tools of an engine whose memory belongs to the subject of each run (SPEC-0052): each call uses the memory the
 * engine gives that call (`ctx.advancedMemory`). A run without a subject has none, and the tool says so instead of writing anywhere.
 */
export function buildSubjectMemoryTools(): ToolDefinition[] {
    return memoryTools((ctx) => {
        const memory = ctx.advancedMemory;
        if (!memory) throw new ToolError('MEMORY_NO_SUBJECT', 'Memory is not available: this run has no subject.');
        return memory;
    });
}

function memoryTools(tiers: (ctx: ExecutionContext) => MemoryTiers): ToolDefinition[] {
    return [
        defineTool({
            name: 'memory_remember',
            ownState: true,          // it writes only this agent's memory (SPEC-0049): no approval
            description: 'Store an experience or observation in long-term episodic memory.',
            input: z.object({
                content: z.string().describe('What to remember'),
                tags:    z.array(z.string()).default([]).describe('Optional tags (e.g. ["deploy", "error", "pr-123"])'),
            }),
            execute: async ({ content, tags }, ctx) => {
                const { episodic } = tiers(ctx);
                const id = episodic.remember(content, tags);
                return `Stored in episodic memory (id: ${id}). Total episodes: ${episodic.count()}.`;
            },
        }),

        defineTool({
            name: 'memory_recall',
            readOnly: true,          // it only reads the memory
            concurrencySafe: true,
            description: 'Search episodic memory for past experiences relevant to a query.',
            input: z.object({
                query: z.string().describe('What to search for'),
                limit: z.number().int().min(1).max(20).default(5),
            }),
            execute: async ({ query, limit }, ctx) => {
                const episodes = tiers(ctx).episodic.recall(query, limit);
                if (episodes.length === 0) return 'No relevant episodes found.';
                return episodes.map(e =>
                    `[${e.createdAt.toISOString().slice(0, 10)}${e.tags.length ? ` #${e.tags.join(' #')}` : ''}] ${e.content}`
                ).join('\n');
            },
        }),

        defineTool({
            name: 'memory_save_knowledge',
            ownState: true,          // it writes only this agent's memory (SPEC-0049): no approval
            description: 'Store a piece of knowledge or decision in semantic memory for future retrieval.',
            input: z.object({
                content:  z.string().describe('Knowledge to store'),
                metadata: z.record(z.string(), z.string()).default({}).describe('Optional key-value metadata'),
            }),
            execute: async ({ content, metadata }, ctx) => {
                const { semantic } = tiers(ctx);
                const id = await semantic.index(content, metadata);
                return `Stored in semantic memory (id: ${id}). Total entries: ${semantic.count()}.`;
            },
        }),

        defineTool({
            name: 'memory_search_knowledge',
            readOnly: true,          // it only reads the memory
            concurrencySafe: true,
            description: 'Search semantic memory for relevant knowledge or past decisions.',
            input: z.object({
                query: z.string().describe('What to search for'),
                limit: z.number().int().min(1).max(10).default(5),
            }),
            execute: async ({ query, limit }, ctx) => {
                const results = await tiers(ctx).semantic.search(query, limit);
                if (results.length === 0) return 'No relevant knowledge found.';
                return results.map(k => `[score=${(k.score ?? 0).toFixed(2)}] ${k.content}`).join('\n');
            },
        }),
    ];
}
