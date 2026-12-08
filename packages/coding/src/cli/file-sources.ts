import { isOk } from '@backendkit-labs/result';
import type { AgentSource, InstructionLayer, InstructionSource } from '@backendkit-labs/agent-core';
import { discoverAgents } from './agent-discovery';
import type { AgentDiscoveryConfig } from './agent-discovery';
import { runContextPipeline, StageCache } from './context';
import { CONTEXT_LIMITS, capContext } from './context/limits';

/** Agents from `~/.{appName}/agents`, `{workingDir}/.{appName}/agents` and, if configured, a remote registry. */
export function fileAgentSource(config: AgentDiscoveryConfig): AgentSource {
    return { list: () => discoverAgents(config) };
}

export interface FileInstructionSourceOptions {
    /** Names `~/.{appName}/` (USER.md, the project context and session notes). */
    appName: string;
    cwd?: string;
    cache?: StageCache;
}

/**
 * Instruction layers from the files of a terminal app: `AGENT.md`, `USER.md`, the project context, and the session
 * notes. Add it to `instructionSources` of `createBaseEngine`.
 */
export function fileInstructionSource(opts: FileInstructionSourceOptions): InstructionSource {
    const cache = opts.cache ?? new StageCache();
    return {
        async load(ctx) {
            const result = await runContextPipeline({ appName: opts.appName, cwd: ctx.cwd ?? opts.cwd, cache });
            if (!isOk(result)) throw result.error;
            const r = result.value;
            const layers: InstructionLayer[] = [];
            if (r.instructions.agentMd) layers.push({ title: 'Project Instructions (AGENT.md)', content: capContext(r.instructions.agentMd, CONTEXT_LIMITS.agentMd) });
            if (r.instructions.userMd) layers.push({ title: 'Developer Preferences (USER.md)', content: capContext(r.instructions.userMd, CONTEXT_LIMITS.userMd) });
            if (r.project.content) layers.push({ title: 'Project Context', content: capContext(r.project.content, CONTEXT_LIMITS.project) });
            if (r.session.content) layers.push({ title: 'Active Session', content: capContext(r.session.content, CONTEXT_LIMITS.session) });
            return layers;
        },
    };
}
