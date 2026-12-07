import { selfAssertedIdentities, type CallbackTransport } from '@backendkit-labs/agent-core';
import type { CodingEngineOptions } from '@backendkit-labs/agent-coding';
import { gitAnalystPolicy } from './policy';

// Cost controls (optional). AGENT_BUDGET_USD caps the spend of ONE tool call: the run is stopped once
// crossed. A cap and cost tracking need prices; use your model's price list (approximate is fine).
//   AGENT_BUDGET_USD=0.10  AGENT_PRICE_IN_PER_M=0.30  AGENT_PRICE_OUT_PER_M=1.20
function envNumber(name: string): number | undefined {
    const raw = process.env[name];
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
    return n;
}

function costOptions() {
    const budget = envNumber('AGENT_BUDGET_USD');
    const priceIn = envNumber('AGENT_PRICE_IN_PER_M');
    const priceOut = envNumber('AGENT_PRICE_OUT_PER_M');
    if (budget === undefined && priceIn === undefined && priceOut === undefined) return {};
    return {
        observability: {
            costTracker: {
                ...(priceIn  !== undefined ? { inputPricePerMToken:  priceIn }  : {}),
                ...(priceOut !== undefined ? { outputPricePerMToken: priceOut } : {}),
                ...(budget   !== undefined ? { budget: { perRun: budget } }     : {}),
            },
        },
        abortOnBudget: budget !== undefined,
    };
}

/** What every prompt tool's engine is built with. Apart from index.ts so the checks can see what the server runs with. */
export function engineOptions(transport: CallbackTransport): Partial<CodingEngineOptions> {
    return {
        appName: 'git-analyst', transport,
        // costOptions() adds the optional per-call spending cap.
        ...costOptions(),
        // Who this agent is and on whose behalf it acts: both are required.
        agentIdentity: selfAssertedIdentities(),
        identity: { userId: process.env.USERNAME ?? process.env.USER ?? 'me' },
        // Served over MCP, so nobody can be asked: the policy says what runs (read tools and `git log`, nothing else).
        policy: gitAnalystPolicy(),
    };
}
