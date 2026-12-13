/**
 * Which memory goes into an agent's prompt (SPEC-0048). The engine does not decide it: a `MemoryRetrieval` function does,
 * set on the engine (every agent) or on a profile (that agent). It receives the agent and its own task, and returns the
 * text that goes into the prompt; an empty string puts nothing there.
 *
 * The lessons that `learning` approved are not part of it: they reach the prompt through their own hook.
 */
import type { AgentProfile } from '../types';
import type { MemorySystem } from './MemorySystem';
import { episodeLine } from './EpisodicMemory';

export interface MemoryRetrievalContext {
    /** The agent the prompt is for. */
    agent: AgentProfile;
    /** What this agent is asked to do: the user's request for the agent that runs the turn, the delegated question for a sub-agent. */
    task: string;
    /** What the user asked in this run. For the agent that runs the turn it is the same as `task`. */
    userRequest: string;
    memory: MemorySystem;
    /** Characters the block should fit in (`memoryBudget`, default 4 000). The engine does not cut what a retrieval returns. */
    budget: number;
    /** Aborted with the run. */
    signal?: AbortSignal;
}

export type MemoryRetrieval = (ctx: MemoryRetrievalContext) => Promise<string>;

/** The default memory block budget, in characters. */
export const DEFAULT_MEMORY_BUDGET = 4_000;

/**
 * The engine's behaviour before SPEC-0048 and still its default: the memory system's block for the user's request
 * (`buildContextBlock`), the same for every agent of the run. The engine computes it once per run, not once per agent.
 */
export const defaultRetrieval: MemoryRetrieval = ({ memory, userRequest }) => memory.buildContextBlock(userRequest);

/** No memory in the prompt. The agent can still look things up with the memory tools when it decides to. */
export const noRetrieval: MemoryRetrieval = async () => '';

// ── relevanceRetrieval ────────────────────────────────────────────────────────

export interface RelevanceRetrievalOptions {
    /**
     * What relevance is measured against: the agent's `task` (default), the `userRequest`, or `both`, where an entry's
     * score is `taskWeight` × its score for the task + the rest × its score for the request.
     */
    query?: 'task' | 'userRequest' | 'both';
    /** With `query: 'both'`, the weight of the task, 0 to 1. Default 0.7. */
    taskWeight?: number;
    /**
     * The least score an entry needs to go in. Default: 0.2 for keyword overlap (the share of the query's words found in
     * the entry) and 0.3 for embeddings (cosine similarity). A number given here applies to both.
     */
    minRelevance?: number;
    /** Characters for the block; overrides the `budget` the engine passes. */
    budget?: number;
    /** Which memory to look in. Default both. */
    sources?: Array<'episodic' | 'semantic'>;
    /**
     * Pinned episodes first, whatever the task, before what is relevant (SPEC-0052 F2). Default true (when `sources`
     * includes episodic). What does not fit in the budget is said in one line, never left out silently.
     */
    pinned?: boolean;
}

const PINNED_HEADER = '## Pinned';
const KEYWORD_MIN = 0.2;
const EMBEDDING_MIN = 0.3;
/** How many knowledge entries a semantic search returns before the threshold and the budget pick from them. */
const SEMANTIC_CANDIDATES = 50;

/** `embedded`: scored by cosine similarity (an entry the semantic search matched by its embedding), not by keywords. */
interface Candidate { id: string; source: 'episodic' | 'semantic'; line: string; score: number; embedded: boolean }

/**
 * What matches the agent's task, best first, down to a threshold and up to the budget (SPEC-0048 D4). Episodes are
 * scored by keyword overlap; knowledge by embeddings when the semantic memory has an `embedFn`, otherwise by keywords.
 * Entries are cut whole, never halfway. Only the episodes that go in count as recalled.
 */
export function relevanceRetrieval(options: RelevanceRetrievalOptions = {}): MemoryRetrieval {
    const sources = new Set(options.sources ?? ['episodic', 'semantic']);
    const taskWeight = Math.min(1, Math.max(0, options.taskWeight ?? 0.7));

    return async ({ task, userRequest, memory, budget }) => {
        const mode = options.query ?? 'task';
        const queries: Array<[string, number]> = mode === 'userRequest' ? [[userRequest, 1]]
            : mode === 'task' || task === userRequest ? [[task, 1]]
            : [[task, taskWeight], [userRequest, 1 - taskWeight]];

        const pinned = sources.has('episodic') && options.pinned !== false ? memory.episodic.recallPinned() : [];
        const pinnedIds = new Set(pinned.map(e => e.id));
        const scores = new Map<string, Candidate>();
        const add = (c: Omit<Candidate, 'score'>, score: number, weight: number) => {
            const prev = scores.get(c.id);
            scores.set(c.id, { ...c, score: (prev?.score ?? 0) + score * weight });
        };

        for (const [q, weight] of queries) {
            if (sources.has('episodic')) {
                for (const e of memory.episodic.rank(q)) {
                    if (pinnedIds.has(e.id)) continue;   // already in, first
                    const date = e.createdAt.toISOString().slice(0, 10);
                    const tags = e.tags.length ? ` [${e.tags.join(', ')}]` : '';
                    add({ id: `e:${e.id}`, source: 'episodic', line: `- ${date}${tags}: ${e.content}`, embedded: false }, e.score ?? 0, weight);
                }
            }
            if (sources.has('semantic')) {
                for (const k of await memory.semantic.search(q, SEMANTIC_CANDIDATES)) {
                    // A search falls back to keywords without an embedFn or when no entry has an embedding: each says how
                    add({ id: `k:${k.id}`, source: 'semantic', line: `- ${k.content}`, embedded: k.scoredBy === 'cosine' }, k.score ?? 0, weight);
                }
            }
        }

        const minFor = (c: Candidate): number => options.minRelevance ?? (c.embedded ? EMBEDDING_MIN : KEYWORD_MIN);
        const ranked = [...scores.values()].filter(c => c.score >= minFor(c)).sort((a, b) => b.score - a.score);

        const limit = options.budget ?? budget;
        const sections: Record<Candidate['source'], string[]> = { episodic: [], semantic: [] };
        const header = { episodic: '## Relevant Past Experiences', semantic: '## Relevant Knowledge' };
        // Pinned first: whole lines while they fit, and a line saying how many did not.
        const pinnedLines: string[] = [];
        let used = 0;
        if (pinned.length > 0) {
            const notice = (n: number) => `- (${n} more pinned ${n === 1 ? 'memory does' : 'memories do'} not fit)`;
            let cost = PINNED_HEADER.length;
            for (const e of pinned) {
                const line = episodeLine(e);
                if (cost + line.length + 1 <= limit) { pinnedLines.push(line); cost += line.length + 1; }
            }
            let skipped = pinned.length - pinnedLines.length;
            while (skipped > 0 && pinnedLines.length > 0 && cost + notice(skipped).length + 1 > limit) {
                cost -= pinnedLines.pop()!.length + 1;
                skipped++;
            }
            if (skipped > 0 && cost + notice(skipped).length + 1 <= limit) { pinnedLines.push(notice(skipped)); cost += notice(skipped).length + 1; }
            if (pinnedLines.length > 0) used = cost;
        }
        const recalled: string[] = [];
        // The block is `header\nline\nline` per section, sections joined by a blank line: each line costs its length + 1,
        // and opening a section costs its header + 2 for the blank line when another section is already in.
        for (const c of ranked) {
            const opening = sections[c.source].length === 0 ? header[c.source].length + (used > 0 ? 2 : 0) : 0;
            const cost = c.line.length + 1 + opening;
            if (used + cost > limit) continue;   // whole entries only; a shorter one further down may still fit
            sections[c.source].push(c.line);
            used += cost;
            if (c.source === 'episodic') recalled.push(c.id.slice(2));
        }
        memory.episodic.markRecalled(recalled);

        return [
            ...(pinnedLines.length > 0 ? [`${PINNED_HEADER}\n${pinnedLines.join('\n')}`] : []),
            ...(['episodic', 'semantic'] as const)
                .filter(s => sections[s].length > 0)
                .map(s => `${header[s]}\n${sections[s].join('\n')}`),
        ].join('\n\n');
    };
}

// ── combineRetrieval ──────────────────────────────────────────────────────────

/**
 * Several retrievals in order, one block after another (SPEC-0048 D5). Each gets the budget the previous ones left;
 * once it is spent, the rest are not called. One that fails is left out and the others still go in.
 *
 * @example
 * // A coding agent: the latest of the session, then what matches the task
 * combineRetrieval(
 *   async ({ memory }) => memory.episodic.recallRecent(5).map(e => `- ${e.content}`).join('\n'),
 *   relevanceRetrieval(),
 * )
 */
export function combineRetrieval(...retrievals: MemoryRetrieval[]): MemoryRetrieval {
    return async (ctx) => {
        const parts: string[] = [];
        let left = ctx.budget;
        for (const retrieval of retrievals) {
            if (left <= 0) break;
            const text = await Promise.resolve().then(() => retrieval({ ...ctx, budget: left })).catch(() => '');
            if (typeof text !== 'string' || !text) continue;
            parts.push(text);
            left -= text.length + 2;
        }
        return parts.join('\n\n');
    };
}
