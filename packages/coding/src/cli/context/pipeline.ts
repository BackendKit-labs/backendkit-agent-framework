import { run, type Result } from '@backendkit-labs/result';
import { sanitizeDiskContent } from '@backendkit-labs/agent-core';
import { CONTEXT_LIMITS, capContext } from './limits';
import { runStageInstructions, InstructionsResult } from './stages/stage-instructions';
import { runStageProject, ProjectResult } from './stages/stage-project';
import { runStageSession, SessionResult } from './stages/stage-session';

export type { Result };

export interface PipelineResult {
    instructions: InstructionsResult;
    project: ProjectResult;
    session: SessionResult;
    meta: {
        executedAt: string;
        changedStages: string[];
        elapsedMs: number;
    };
}

export interface PipelineChecksums {
    instructions: string;
    project: string;
    session: string;
}

interface StageCacheEntry<T> {
    checksum: string;
    data: T;
}

export class StageCache {
    private store = new Map<string, StageCacheEntry<unknown>>();

    get<T>(key: string): StageCacheEntry<T> | null {
        const entry = this.store.get(key);
        return entry ? (entry as StageCacheEntry<T>) : null;
    }

    set<T>(key: string, checksum: string, data: T): void {
        this.store.set(key, { checksum, data });
    }

    getChecksums(): PipelineChecksums {
        return {
            instructions: (this.store.get('instructions')?.checksum as string) ?? '',
            project: (this.store.get('project')?.checksum as string) ?? '',
            session: (this.store.get('session')?.checksum as string) ?? '',
        };
    }
}

export interface PipelineConfig {
    /** Application name — determines storage directory (e.g. 'deepseek-code' -> ~/.deepseek-code/) */
    appName: string;
    cwd?: string;
    cache?: StageCache;
    forceRefresh?: boolean;
}

export async function runContextPipeline(config: PipelineConfig): Promise<Result<PipelineResult, Error>> {
    return run(async () => {
        const start = Date.now();
        const { appName } = config;
        const cache = config.cache ?? new StageCache();
        const cwd = config.cwd ?? process.cwd();
        const forceRefresh = config.forceRefresh ?? false;

        const changedStages: string[] = [];

        const instructions = await runStageWithCache(
            'instructions', cache, forceRefresh,
            () => runStageInstructions(cwd, appName),
            () => changedStages.push('instructions'),
        );

        const project = await runStageWithCache(
            'project', cache, forceRefresh,
            () => runStageProject(cwd, appName),
            () => changedStages.push('project'),
        );

        const session = await runStageWithCache(
            'session', cache, forceRefresh,
            () => runStageSession(cwd, appName),
            () => changedStages.push('session'),
        );

        return {
            instructions,
            project,
            session,
            meta: {
                executedAt: new Date().toISOString(),
                changedStages,
                elapsedMs: Date.now() - start,
            },
        };
    });
}

async function runStageWithCache<T>(
    key: string,
    cache: StageCache,
    forceRefresh: boolean,
    runner: () => Promise<{ checksum: string; data: T }>,
    onChanged: () => void,
): Promise<T> {
    if (!forceRefresh) {
        const cached = cache.get<T>(key);
        if (cached) {
            const fresh = await runner();
            if (fresh.checksum === cached.checksum) return cached.data;
            cache.set(key, fresh.checksum, fresh.data);
            onChanged();
            return fresh.data;
        }
    }

    const fresh = await runner();
    cache.set(key, fresh.checksum, fresh.data);
    onChanged();
    return fresh.data;
}

export function formatPipelineForPrompt(result: PipelineResult): string[] {
    const sections: string[] = [];

    if (result.instructions.agentMd) {
        sections.push(formatSection('Project Instructions (AGENT.md)', capContext(sanitizeDiskContent(result.instructions.agentMd), CONTEXT_LIMITS.agentMd)));
    }
    if (result.instructions.userMd) {
        sections.push(formatSection('Developer Preferences (USER.md)', capContext(sanitizeDiskContent(result.instructions.userMd), CONTEXT_LIMITS.userMd)));
    }
    if (result.project.content) {
        sections.push(formatSection('Project Context', capContext(sanitizeDiskContent(result.project.content), CONTEXT_LIMITS.project)));
    }
    if (result.session.content) {
        sections.push(formatSection('Active Session', capContext(sanitizeDiskContent(result.session.content), CONTEXT_LIMITS.session)));
    }

    return sections;
}

function formatSection(title: string, content: string): string {
    return [
        '',
        `## ${title}`,
        '> Cargado por el Context Pipeline',
        '',
        content.trim(),
        '',
    ].join('\n');
}
