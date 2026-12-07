import { createBaseEngine, selfAssertedIdentities, type AgentProfile, type CallbackTransport, type LLMProvider } from '@backendkit-labs/agent-core';
import { OpenAICompatibleProvider } from '@backendkit-labs/agent-providers';
import { gitLogTool, rootsFromEnv } from './git-log';

/** The server's directory: the default repository and, without GIT_ANALYST_REPOS, the only readable root. */
export const CWD = process.env.AGENT_CWD ?? process.cwd();

/**
 * The one agent behind every prompt tool. Its only tool is `git_log`: no shell, no file writes, nobody to delegate to.
 * (`git_diff_review` needs no tool: the diff comes in the prompt.)
 */
export const ANALYST_PROFILE: AgentProfile = {
    id: 'analyst',
    name: 'Git analyst',
    icon: '◇',
    description: 'Reads git history and writes summaries, reviews and release notes.',
    systemPrompt:
        'You analyze git repositories. To see commits, call git_log; it is the only way you have to read a repository. ' +
        'Answer only from what git_log returned in this request. If git_log fails, say so and why, and do not guess.',
    allowedTools: ['git_log'],
};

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

/**
 * The model, from the environment: any OpenAI-compatible endpoint (`LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`),
 * or DeepSeek with just `DEEPSEEK_API_KEY`.
 */
export function providerFromEnv(): LLMProvider {
    const deepseek = !process.env.LLM_API_KEY && !!process.env.DEEPSEEK_API_KEY;
    const apiKey = process.env.LLM_API_KEY ?? process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error('Set LLM_API_KEY (with LLM_BASE_URL and LLM_MODEL) or DEEPSEEK_API_KEY');
    const baseUrl = process.env.LLM_BASE_URL ?? (deepseek ? 'https://api.deepseek.com' : 'https://api.openai.com/v1');
    const onDeepSeek = baseUrl.includes('deepseek');
    return new OpenAICompatibleProvider({
        apiKey,
        baseUrl,
        model: process.env.LLM_MODEL ?? (onDeepSeek ? 'deepseek-chat' : 'gpt-4o'),
        // DeepSeek has no json_schema, and rejects forced tool choices while it thinks.
        ...(onDeepSeek ? { structuredOutput: 'json_object' as const, disableThinkingForForcedTools: true } : {}),
    });
}

/** The engine each prompt tool runs on. Tests pass a scripted `provider`. */
export function createEngine(transport: CallbackTransport, opts: { provider?: LLMProvider } = {}) {
    return createBaseEngine({
        providers: { default: opts.provider ?? providerFromEnv() },
        defaultProvider: 'default',
        agents: [ANALYST_PROFILE],
        defaultAgent: 'analyst',
        // git_log reads only repositories under GIT_ANALYST_REPOS (default: the server's directory).
        tools: [gitLogTool({ roots: rootsFromEnv(CWD) })],
        transport,
        workingDir: CWD,
        maxIterations: 10,
        // costOptions() adds the optional per-call spending cap.
        ...costOptions(),
        // Who this agent is and on whose behalf it acts: both are required.
        agentIdentity: selfAssertedIdentities(),
        identity: { userId: process.env.USERNAME ?? process.env.USER ?? 'me' },
        // Served over MCP, nobody can be asked: with no approver and no policy the engine runs only `readOnly` tools,
        // and git_log is the only tool it has.
    });
}
