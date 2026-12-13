import { randomUUID } from 'crypto';
import type { Episode, EpisodicConfig, MemoryStoreBackend, RetentionConfig, SummarizeFn, StoredRecord } from './types';
import { InMemoryStore } from './stores/InMemoryStore';
import { JsonFileStore } from './stores/JsonFileStore';
import { keywordScore } from './scoring';

interface EpisodeRecord extends StoredRecord {
    content: string;
    tags: string[];
    recallCount: number;
    lastRecalledAt: string | null;
    pinned?: boolean;
}

/**
 * Episodic memory — a time-ordered log of agent experiences.
 *
 * Supports keyword-based recall and tag filtering. Retention limits and
 * optional LLM-based summarization keep the store from growing unbounded.
 */
export class EpisodicMemory {
    private readonly backend: MemoryStoreBackend;
    private readonly maxEpisodes: number;
    /** How many episodes may be pinned at once (SPEC-0052 F2). */
    readonly maxPinned: number;
    private readonly summarizeAfter: number;
    private readonly summarizeFn?: SummarizeFn;
    private episodesSinceSummary = 0;

    constructor(episodicCfg: EpisodicConfig = {}, retentionCfg: RetentionConfig = {}) {
        this.backend = makeBackend(episodicCfg);
        this.maxEpisodes = retentionCfg.maxEpisodes ?? Infinity;
        this.maxPinned = retentionCfg.maxPinned ?? DEFAULT_MAX_PINNED;
        if (!Number.isInteger(this.maxPinned) || this.maxPinned < 0) {
            throw new Error('retention.maxPinned must be a whole number, 0 or more');
        }
        this.summarizeAfter = retentionCfg.summarizeAfter ?? Infinity;
        this.summarizeFn = retentionCfg.summarizeFn;
        // A summarizer with nothing to trigger it would never run (ADR-0007: a declared limit is applied or refused; audit D-15).
        if (this.summarizeFn && !(this.summarizeAfter > 0 && Number.isFinite(this.summarizeAfter))) {
            throw new Error('retention.summarizeFn needs retention.summarizeAfter (a positive number of episodes): without it the summarizer never runs');
        }
    }

    private summarizing = false;

    /**
     * Store an experience. Returns the new episode ID. `pinned`: kept whatever the retention (`maxEpisodes`, summaries)
     * and recalled first (SPEC-0052 F2); past `maxPinned` it throws (`code: 'MEMORY_PIN_LIMIT'`) and stores nothing.
     */
    remember(content: string, tags: string[] = [], options: { pinned?: boolean } = {}): string {
        // The cap check and the write hold together, against what every process wrote (`exclusive` re-reads the store).
        const id = this.exclusive(() => {
            if (options.pinned && this.pinnedRecords().length >= this.maxPinned) {
                throw Object.assign(new Error(this.maxPinned === 0
                    ? 'Pinning is disabled (retention.maxPinned is 0).'
                    : `There are already ${this.maxPinned} pinned ${this.maxPinned === 1 ? 'memory' : 'memories'}, the most allowed: unpin one before pinning another.`),
                { code: 'MEMORY_PIN_LIMIT' });
            }
            const newId = randomUUID();
            this.backend.insert({
                id: newId, content, tags, createdAt: new Date().toISOString(), recallCount: 0, lastRecalledAt: null,
                ...(options.pinned ? { pinned: true } : {}),
            });
            this.prune();
            return newId;
        });

        this.episodesSinceSummary++;

        if (this.summarizeFn && !this.summarizing && this.episodesSinceSummary >= this.summarizeAfter) {
            this.episodesSinceSummary = 0;
            this.summarizing = true;
            // Runs in the background; a summarizer that fails must not become an unhandled rejection (it would end the process)
            // nor leave the episodes stuck: it is said, and the next episode tries again (audit D-07).
            this.runSummarization()
                .catch(err => {
                    this.episodesSinceSummary = this.summarizeAfter;
                    console.warn(`[EpisodicMemory] summarization failed, will retry on the next episode: ${err instanceof Error ? err.message : String(err)}`);
                })
                .finally(() => { this.summarizing = false; });
        }

        return id;
    }

    /** Retrieve episodes most relevant to a text query (keyword overlap). Increments recallCount on matched records. */
    recall(query: string, limit = 10, options: { pinned?: boolean } = {}): Episode[] {
        const now = new Date().toISOString();
        // `pinned: false`: only unpinned episodes, for a block that already shows the pinned ones first.
        const all = (this.backend.getAll() as EpisodeRecord[]).filter(r => options.pinned !== false || !r.pinned);

        const scored = all
            .map(r => ({ r, score: keywordScore(query, `${r.content} ${r.tags.join(' ')}`) }))
            .filter(x => x.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);

        // One write for the whole result set, not one per matched episode.
        const touched = scored.map(({ r }) => ({ ...r, recallCount: (r.recallCount ?? 0) + 1, lastRecalledAt: now }));
        if (this.backend.upsertMany) this.backend.upsertMany(touched);
        else for (const t of touched) this.backend.upsert(t.id, t);

        return scored.map(x => ({ ...toEpisode(x.r), score: x.score }));
    }

    /**
     * Every episode that matches `query` (keyword overlap > 0) with its score, best first; ties go to the newest. Unlike
     * `recall`, it changes nothing: call `markRecalled` with the ones actually used (SPEC-0048).
     */
    rank(query: string): Episode[] {
        return (this.backend.getAll() as EpisodeRecord[])
            .map((r, i) => ({ r, i, score: keywordScore(query, `${r.content} ${r.tags.join(' ')}`) }))
            .filter(x => x.score > 0)
            .sort((a, b) => b.score - a.score || b.i - a.i)
            .map(x => ({ ...toEpisode(x.r), score: x.score }));
    }

    /** Counts a recall of these episodes (`recallCount`, `lastRecalledAt`), so the ones used survive pruning. */
    markRecalled(ids: string[]): void {
        if (ids.length === 0) return;
        const now = new Date().toISOString();
        const wanted = new Set(ids);
        const touched = (this.backend.getAll() as EpisodeRecord[])
            .filter(r => wanted.has(r.id))
            .map(r => ({ ...r, recallCount: (r.recallCount ?? 0) + 1, lastRecalledAt: now }));
        if (this.backend.upsertMany) this.backend.upsertMany(touched);
        else for (const t of touched) this.backend.upsert(t.id, t);
    }

    /** Retrieve episodes that carry a specific tag, newest first. */
    recallByTag(tag: string, limit = 10): Episode[] {
        return (this.backend.getAll() as EpisodeRecord[])
            .filter(r => r.tags.includes(tag))
            .slice(-limit)
            .map(toEpisode);
    }

    /** Return the N most recently stored episodes. */
    recallRecent(n = 10): Episode[] {
        return (this.backend.getAll() as EpisodeRecord[])
            .slice(-n)
            .map(toEpisode);
    }

    /** The pinned episodes, oldest first, as every process left them (a shared store is re-read). */
    recallPinned(): Episode[] {
        return this.exclusive(() => this.pinnedRecords().map(toEpisode));
    }

    /**
     * Unpins an episode: it stays as any other, and counts against `maxEpisodes` again (pruned now if over). False when
     * there is no pinned episode with that id.
     */
    unpin(id: string): boolean {
        return this.exclusive(() => {
            const record = this.pinnedRecords().find(r => r.id === id);
            if (!record) return false;
            const { pinned: _pinned, ...rest } = record;
            void _pinned;
            this.backend.upsert(id, rest as EpisodeRecord);
            this.prune();
            return true;
        });
    }

    count(): number { return this.backend.count(); }

    private pinnedRecords(): EpisodeRecord[] {
        return (this.backend.getAll() as EpisodeRecord[]).filter(r => r.pinned === true);
    }

    /** With the store fresh and no other writer in between, when the backend can (`MemoryStoreBackend.exclusive`). */
    private exclusive<T>(fn: () => T): T {
        return this.backend.exclusive ? this.backend.exclusive(fn) : fn();
    }

    /** Only unpinned episodes count against maxEpisodes, and only they are pruned: by relevance, so the ones recalled survive. */
    private prune(): void {
        if (this.maxEpisodes === Infinity) return;
        const unpinned = (this.backend.getAll() as EpisodeRecord[]).filter(r => !r.pinned);
        if (unpinned.length <= this.maxEpisodes) return;
        const toDelete = [...unpinned].sort((a, b) => episodeRelevance(b) - episodeRelevance(a)).slice(this.maxEpisodes).map(r => r.id);
        this.backend.deleteByIds(toDelete);
    }

    // ── Private ────────────────────────────────────────────────────────────────

    private async runSummarization(): Promise<void> {
        // A pinned episode is never folded into a summary.
        const oldestRecords = (this.backend.getAll() as EpisodeRecord[]).filter(r => !r.pinned).slice(0, this.summarizeAfter);
        if (oldestRecords.length === 0 || !this.summarizeFn) return;

        const summary = await this.summarizeFn(oldestRecords.map(toEpisode));
        // The summary replaces what it covers; keeping both would make the store grow by one on every pass.
        this.backend.deleteByIds(oldestRecords.map(r => r.id));
        this.remember(summary, ['summary']);
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toEpisode(r: EpisodeRecord): Episode {
    return { id: r.id, content: r.content, tags: r.tags, createdAt: new Date(r.createdAt), ...(r.pinned ? { pinned: true } : {}) };
}

/** How an episode reads in a memory block. A pinned one carries its id, so the model can unpin it (`memory_unpin`). */
export function episodeLine(e: Episode): string {
    const date = e.createdAt.toISOString().slice(0, 10);
    const tags = e.tags.length ? ` [${e.tags.join(', ')}]` : '';
    return `- ${date}${tags}: ${e.content}${e.pinned ? ` (id: ${e.id})` : ''}`;
}

/**
 * The `## Pinned` section within `limit` characters (SPEC-0052 F2): whole lines while they fit, and a line saying how many
 * did not; a pinned line gives up its place to that notice when both do not fit. Empty when not even the notice fits.
 */
export function pinnedSection(pinned: Episode[], limit: number): string {
    if (pinned.length === 0) return '';
    const header = '## Pinned';
    const notice = (n: number) => `- (${n} more pinned ${n === 1 ? 'memory does' : 'memories do'} not fit)`;
    const lines: string[] = [];
    let cost = header.length;
    for (const e of pinned) {
        const line = episodeLine(e);
        if (cost + 1 + line.length <= limit) { lines.push(line); cost += 1 + line.length; }
    }
    let skipped = pinned.length - lines.length;
    while (skipped > 0 && lines.length > 0 && cost + 1 + notice(skipped).length > limit) {
        cost -= 1 + lines.pop()!.length;
        skipped++;
    }
    if (skipped > 0) {
        if (cost + 1 + notice(skipped).length > limit) return '';
        lines.push(notice(skipped));
    }
    return `${header}\n${lines.join('\n')}`;
}

/** Default `retention.maxPinned`. */
export const DEFAULT_MAX_PINNED = 20;

function makeBackend(cfg: EpisodicConfig): MemoryStoreBackend {
    return cfg.provider === 'json' && cfg.path
        ? new JsonFileStore(cfg.path)
        : new InMemoryStore();
}

/**
 * Relevance score for pruning: balances recency with how often the episode has been recalled.
 * Frequently-accessed episodes decay slower than stale ones never retrieved.
 *   recency  = 1 / (1 + daysSince * 0.1)  → halves every ~10 days
 *   utility  = log(1 + recallCount)         → logarithmic utility gain per recall
 */
function episodeRelevance(r: EpisodeRecord): number {
    const daysSince = (Date.now() - new Date(r.createdAt).getTime()) / 86_400_000;
    const recency   = 1 / (1 + daysSince * 0.1);
    const utility   = Math.log1p(r.recallCount ?? 0);
    return recency * 0.6 + utility * 0.4;
}
