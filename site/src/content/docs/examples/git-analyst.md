---
title: git-analyst
description: An agent served over MCP, so any MCP client can call it as a tool - with one narrow read-only tool instead of a shell, and a cost budget.
---

*Needs a model key. Lives in `examples/git-analyst/`.*

An agent **served over MCP** with `AgentMCPServer`. Its tools (`git_summarize`, `git_diff_review`, `git_release_notes`) each turn their arguments into a prompt, so any MCP client (Claude, an IDE, another agent) can call "summarize the last 20 commits" as if it were a function.

## Run it

```bash
cd examples/git-analyst
npm install
npm run dev          # an MCP server at http://127.0.0.1:3010/mcp
npm run check        # what it may run, offline (no model, no key; needs git)
```

It reads from the environment:

- the model: `DEEPSEEK_API_KEY`, or any OpenAI-compatible endpoint with `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL`;
- `GIT_ANALYST_REPOS`: the folders whose repositories it may read, separated like `PATH` (default: the folder it runs in);
- an optional **cost budget** (`AGENT_BUDGET_USD`, with the model's prices) that stops a call that spends too much.

## How it works

**1. A tool of the server is a schema and a prompt.** The client sends arguments; the server turns them into the request the agent works on. The model is in the middle, unlike a [direct tool server](../../concepts/mcp/):

```ts
const server = new AgentMCPServer({
    name: 'git-analyst', version: '1.0.0', port: PORT,
    tools: [
        {
            name: 'git_summarize',
            description: 'Summarize recent git commits grouped by features, bug fixes, and chores.',
            schema: {
                cwd:         z.string().optional().describe('Repository path (defaults to server cwd)'),
                max_commits: z.number().optional().describe('Number of commits to analyze (default 20)'),
            },
            buildPrompt: ({ cwd, max_commits }) =>
                `Call git_log with ${JSON.stringify({ cwd: cwd ?? CWD, max_commits: max_commits ?? 20 })}\n` +
                `Then write a concise summary grouped by: Features, Bug Fixes, and Chores. Be brief.`,
        },
        /* git_diff_review, git_release_notes ... */
    ],
```

**2. One agent, one tool.** Every call runs on an engine with a single agent, `analyst`, whose only tool is `git_log`: no shell, no file writes, nobody to delegate to. The server says who the agent is and for whom it acts, and caps what one call may spend (`src/engine.ts`):

```ts
export const ANALYST_PROFILE: AgentProfile = {
    id: 'analyst', name: 'Git analyst', icon: '◇',
    description: 'Reads git history and writes summaries, reviews and release notes.',
    systemPrompt: 'You analyze git repositories. To see commits, call git_log ... If git_log fails, say so and why, and do not guess.',
    allowedTools: ['git_log'],
};

export function createEngine(transport: CallbackTransport, opts: { provider?: LLMProvider } = {}) {
    return createBaseEngine({
        providers: { default: opts.provider ?? providerFromEnv() }, defaultProvider: 'default',
        agents: [ANALYST_PROFILE], defaultAgent: 'analyst',
        tools: [gitLogTool({ roots: rootsFromEnv(CWD) })],   // reads repositories under GIT_ANALYST_REPOS
        transport, workingDir: CWD, maxIterations: 10,
        ...costOptions(),                                      // AGENT_BUDGET_USD, prices
        agentIdentity: selfAssertedIdentities(),               // who this agent is
        identity: { userId: process.env.USERNAME ?? 'me' },    // on whose behalf
    });
}
```

**3. What it may run.** Served over MCP, there is nobody to ask, and an engine with nobody to ask runs only the tools marked `readOnly`; `git_log` is one. The commits come from `git_log` and not from a shell command because the repository path comes from the caller, and a repository can run programs of its own while its log is read:

- it reads only repositories under the allowed folders, given by their top folder: the `.git` folder must be a real folder, also under them, and must not name another repository to read from (`commondir`, `alternates`; a `.git` file is refused too); git is told to read that folder (`GIT_DIR`), so it never walks up to a repository around it;
- it runs git with `GIT_NO_REPLACE_OBJECTS=1`: a replace ref cannot swap one commit for another;
- it runs git with `--no-show-signature`: a repository's config (`log.showSignature` with `gpg.program`) would otherwise run a program of its choosing on every signed commit;
- it runs git with `GIT_NO_LAZY_FETCH=1`: a repository set up as a partial clone would otherwise fetch a missing commit from its remote through a program of its choosing (`core.sshCommand`);
- git is called directly, never through a shell, by the absolute path found on `PATH` at start-up, and the repository is passed with `-C`, never as the working folder;
- the starting ref must begin with a letter, digit or `_` (`--output=x` is refused), and the count is 1 to 500.

`npm run check` builds such a repository, has the agent read it through `git_log`, and shows the program does not run.

What it does not promise: the allowed folders are trusted as content. Whoever can put files there can plant a repository whose `.git` folder holds links to another repository's objects and refs, and so show the history of any repository this server can read; whose config (`include.path`) makes git read a file on a network path; or whose `info/grafts` reorders its own history. Nothing runs that way, but list in `GIT_ANALYST_REPOS` only folders whose writers you trust.

**4. The budget is plain configuration of the engine:**

```ts
observability: { costTracker: { inputPricePerMToken, outputPricePerMToken, budget: { perRun: budget } } },
abortOnBudget: true,
```

## Read it for

- [serving an agent](../../agents/services/) as tools for other programs;
- giving an agent nobody can be asked one narrow [read-only](../../concepts/governance/) tool instead of a shell;
- putting a [budget](../../concepts/observability-and-cost/) on a service that others call and you pay for;
- the difference between this (a model decides how to answer) and a [direct tool server](../../concepts/mcp/#as-a-server-without-a-model) (no model).
