/**
 * Which memory goes into an agent's prompt (SPEC-0048). The engine does not decide it: a `MemoryRetrieval` function does,
 * set on the engine (every agent) or on a profile (that agent). It receives the agent and its own task, and returns the
 * text that goes into the prompt; an empty string puts nothing there.
 *
 * The lessons that `learning` approved are not part of it: they reach the prompt through their own hook.
 */
import type { AgentProfile } from '../types';
import type { MemorySystem } from './MemorySystem';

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
