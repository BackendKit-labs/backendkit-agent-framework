---
title: Migrate between versions
description: What broke in each breaking release of agent-core, agent-coding, agent-sandbox and agent-web, and what to change in your code.
---

Before 1.0, a minor bump is a breaking one: `^0.39.0` does not cover `0.40.0`. This page lists the breaking releases in order, so you can jump several at once. For each one: what changed and what you change.

:::tip[The order that works]
1. Raise the dependency ranges in `package.json` and install.
2. Run `tsc`, then **run your tests**. The compiler catches renamed imports; it does not catch [a change of behavior](#validation-throws-since-agent-core-034).
:::

## A memory per subject and pinned memories (agent-core 0.57)

Nothing you use today stops working; a few things you may check against do change (SPEC-0052).

- **A memory tool more:** with a `memorySystem`, `memory_unpin` is registered beside the other four. A test that lists the engine's tools sees it. agent-coding gives it to its agents.
- **`memory_remember` takes `pinned`** (default false). `maxEpisodes` now counts only unpinned episodes; without pins nothing changes.
- **The default memory block** starts with a `## Pinned` section when there are pinned episodes, and `buildContextBlock(query, { budget })` takes the budget for it.
- **`Principal` and the audit event** may carry `subject`: when the run declares one (`run(input, { subject })`), and, with a memory function, the subject the memory was for.
- **A backend of your own** (`MemoryStoreBackend`) may add `exclusive(fn)` so the pinned cap holds across processes; without it the cap is checked against that instance only.
- **New, optional:** `memorySystem` accepts `(subject) => MemorySystem`, a memory per customer, repository or device. See the core reference, "A memory per subject" and "Pinned memories".

## Lessons only from structured facts (agent-core 0.56)

The agent learns from the results of what it does, never from a prompt (SPEC-0051). A learned lesson no longer carries the `detail` or the `situation` of its experiences: they may hold what someone wrote to the agent.

- **Advice you passed in `detail` (`record` / `trackOutcome`):** register it in code instead, `learning.registerHints(subjectOrDomain, { [kind]: advice })`. The lesson then reads `kind (context): advice`. Without advice it reads `kind keeps happening.`
- **A subject, context or error code with spaces or other characters** no longer reaches the prompt. Use plain tokens (`breakout/trend_flat`, `ERP_PERIOD_CLOSED`).
- **Lines already stored** are written again from structured facts the first time they are read.
- **To make teaching and approving an action of the person responsible:** `createLearning({ approverDirectory, ownerRoles, audit })`. `retire` and `forget` take who acts (`retire(id, by)`, `forget(id, by)`), and it is required once there is a directory.
- **agent-enterprise and agent-coding** register their catalog's recommendations as hints. A coding audit finding's own recommendation, which a model wrote, no longer reaches a lesson.

## One approval path (agent-core 0.55.1)

`onToolApproval` with no `policy` used to go through a separate gate. Now every engine decides through the policies, and the callback is the approver (SPEC-0050). What it asks, what it shows and what it answers stay the same: the preview, the texts, a callback that throws failing the run, and `approverTimeoutMs` / `forbidSelfApproval` applying only with an `approver`. These cases tighten:

- **A sandbox policy and nobody to approve:** a call that needs a person is now refused where it used to run. That is a `destructive` tool when the sandbox asks for nothing (`full`), and with any preset a call flagged by `alwaysAsk`, a `readOnly` tool's included. Give the engine `onToolApproval`, or an `approver`, so a person decides (`allowUngovernedTools: true` still lets them run unasked, for tests and scripts).
- **With a `policy`, `approver` or `approvals`:** a check that cannot be made now asks a person (ADR-0010):
  - a tool's `alwaysAsk` that throws (it used to deny the call);
  - an `alwaysAsk` that returns something other than `true` or `false` (it used to pass);
  - arguments that are not JSON, on a tool with `alwaysAsk` (they used to pass).

## Writing memory no longer asks (agent-core 0.55)

`memory_remember` and `memory_save_knowledge` now declare `ownState` (a new fact: the tool writes only the agent's own state). Before, with an approver each memory write asked; with nobody to ask it was refused. Now it runs in both cases (SPEC-0049).

- **An approver or UI that expected `memory_remember` requests** no longer gets them.
- **One `MemorySystem` shared by several users:** what one user gets stored, another user's run can retrieve. Give each user their own memory, or add a policy that asks for `ownState` tools (see [Memory and learning](../../concepts/memory-and-learning/)).
- **A policy of your own** that replaced `defaultToolPolicy` only to let memory writes run can go back to the default.
- **Your own tools** that write only the agent's state can declare `ownState: true`. `defineTool` rejects it combined with `readOnly` or `destructive`.
- **MCP `toolFacts` with `ownState`** throw: a remote tool does not write the agent's own state.
- **With nobody to ask, a call a tool flags with `alwaysAsk`** is now refused, also for a `readOnly` tool (it used to run): it needs a person and there is none.

## Reflection is gone (agent-core 0.53, agent-coding 0.33)

The Reflection Engine is removed (deprecated since 0.41): in agent-core `ReflectionEngine`, `FailureCatalog`, `PatternDetector`, `PolicyPromoter`, `DomainRegistry`, `DomainCommands` and their types; in agent-coding the `orchestration.reflection` option, the audit, test, commit, agent and bootstrap hooks, `HistoricalLoader` and `LessonsMemoGenerator`. The [learning module](../../concepts/memory-and-learning/) (`createLearning`) replaces it, and with orchestration agent-coding has it on by default.

- **`orchestration: { reflection: true }`:** remove it. Learning is on with `orchestration`; `orchestration: { learning: false }` turns it off.
- **Rules reflection promoted to `~/.<appName>/manifest.yaml`** are no longer read: nobody approved them. A rule you want back: propose and approve it through the learning module, or pass it in `orchestration.customRules`.
- **`audits/lecciones-aprendidas.md`** is no longer written nor put in the prompt. Lessons come from learning, per agent.
- **The CLI context pipeline** (`runContextPipeline`, from `@backendkit-labs/agent-coding/cli`) drops its `manifest` and `lessons` stages: `PipelineResult` has no `manifest` or `lessons`, and the types `ManifestResult` and `LessonsResult` are gone. `FrameworkFeatures` has no `reflection`.
- **`PolicyRule`, `PolicyCondition`, `PolicyAction` and `AuditFinding`:** import them from `@backendkit-labs/agent-coding/pipeline`, not from agent-core (`RawAuditFinding` is the one without an id yet).
- **`CustomDomainDefinition`:** agent-enterprise exports its own `EnterpriseDomain` and `FailureTypeDefinition`.
- **agent-enterprise, `complianceGate({ reflection })`:** the option is now `learning` (same `EnterpriseLearning`, or any `recordGateOutcome`).
- **agent-enterprise, rules in the vault's `manifest.yaml` with no `approvedBy`** (what reflection promoted on its own) are kept in the file but no longer applied. To keep one, approve it through `EnterpriseLearning` or add `approvedBy`/`approvedAt` by hand in a reviewed commit.
- **`AuditReporter.connectReflectionEngine` / `disconnectReflectionEngine`** are gone: use `connectLearning` and `disconnectLearning`.

## The procedural memory is gone (agent-core 0.53)

`ProceduralMemory`, the `procedural` tier of `createMemorySystem` and its tool `memory_learn_pattern` are removed (deprecated since 0.41). A pattern "in this situation, this action worked or failed" is now an experience of the [learning module](../../concepts/memory-and-learning/) (`createLearning`), which turns a repeated one into a lesson and a rule a person approves. Memory keeps two tiers: episodic and semantic.

- **`createMemorySystem({ procedural: ... })`:** remove the `procedural` entry (TypeScript rejects it; plain JavaScript ignores it).
- **An agent with `memory_learn_pattern` in `allowedTools`, or a prompt that names it:** use `memory_remember` for a discovery the agent should recall, and give the engine `learning` to learn from repeated failures.
- **`ProceduralMemory`, `ProceduralConfig`, `Pattern` or `retention.maxPatterns` in your code:** remove them.
- **A `patterns.json` already on disk** (agent-coding's, the templates') or a `proc.json` in agent-enterprise's `sessions/<id>/` is no longer read; delete it when you like.
- **agent-coding and agent-enterprise** no longer configure it, and the coding agents' prompts point to `memory_remember`.

## A trigger whose run failed reaches `onError` (agent-web 0.7)

A `TriggerBus` trigger (cron, webhook, queue) used to call `onComplete` with the run's text, `''` or partial, when the run had failed: it ended with an error (the provider refused the key, for example), was aborted, or was stopped by its budget (`abortOnBudget`). `onError` was called only when something threw. Now each of those reaches `onError` with the reason, and a queue job is marked failed. `TriggerResult` also has `budgetExceeded`, `aborted` and `errors`: a run that cost more than its budget but was not stopped still reaches `onComplete`, with `budgetExceeded: true`.

- **A trigger without `onError`:** add one. Without it a failed run is silent, as before, but it no longer looks like a run that found nothing.
- **Code that checked `output === ''` in `onComplete` to detect a failure:** move it to `onError`.
- **Code that builds a `TriggerResult` (a test fake):** add the three fields.
- **agent-core:** agent-web 0.7 needs agent-core 0.42 or later.

## A delegate with no final answer is an error (agent-core 0.52)

`ask_agent` (and `ctx.askAgent`, `consultAgent`) used to hand back the last text the delegate wrote on any turn, as a success, even when it had not finished. Until 0.51 that covered three cases: it was still calling tools at `maxIterations`, its last turn had no text (an earlier "let me look at the file…" came back as the answer, or `''`), or the run was aborted. Now each of them is an error: the asking agent gets `Error: agent "x" stopped after N iterations without a final answer; partial: …` (or `ended without an answer`, or `was stopped: the run was aborted`), the delegation's `tool_result` and `RunResult.toolCalls` entry say `success: false`, its audit outcome is `error`, and the delegate's `block_end` has `status: 'error'`.

- **A tool that delegates with `ctx.askAgent`:** check for a result that starts with `Error:`, as it already had to for a refused delegation.
- **A long task that needs more turns:** raise `maxIterations`. A delegate stops there in every `iterationMode`.

A provider of your own that gives its text only in `onDone` (`onChunk` is optional) no longer loses it: the main agent, a delegate, a tool's `ctx.llmCall` and `adaptProviderToLLMClient` (agent-coding's intent detector and QA reviewer, and its episode summaries) all used to get `''` or nothing.

## The `auto-edit` preset asks before an effect outside the workspace (agent-sandbox 0.2)

`auto-edit` lets file edits run unasked. Until 0.1, it also let through any tool that is not a command: a `destructive` one (a payment, an email) or one that declares nothing ran without asking, and with no approver it simply ran. Now such a tool asks, as in `ask`; with no approver given to the engine, it is refused (`SANDBOX_DENIED`: needs approval and no approver is configured). `full` is unchanged: nothing asks.

- **A tool that edits files in the workspace:** list it in the policy's `writeTools`, and it runs unasked as before.
- **A tool that writes only the agent's own state** (its memory, its notes): list it in `ownStateTools`. agent-coding's `CODING_OWN_STATE_TOOLS` now includes the memory system's `memory_remember`, `memory_save_knowledge` and `memory_learn_pattern`, and `job_kill` (with `jobs: true`; it cancels only a job the same agent started). They run unasked under every preset, `read-only` included.
- **A tool that only reads:** declare `readOnly: true` on it.
- **Anything else** (payments, emails, APIs): give the engine an approver, or a `policy` that allows it.

## A bundle check is ok only when it covers every entry (agent-core 0.51)

`verifyAuditBundle` and `verifyAuditBundleAnchored` used to answer `ok: true` for a bundle that was consistent but covered by nothing past some point: no checkpoints, entries after the last one, or (anchored) entries after the last verified anchor. That is also what a log rewritten and rehashed by someone without the key looks like. Now such a bundle is `ok: false`, with a reason that says how many entries nothing covers.

- **Before exporting**, sign the head (`sink.checkpoint()`) and, if you anchor, anchor it: the bundle then verifies whole. Since 0.51, `checkpoint()` with nothing written since the last checkpoint returns that one and appends nothing, so calling it before every export is safe. Before, it signed the same head again and every later bundle failed with `checkpoint N does not go forward`; 0.51 accepts a file that already has such a repeat.
- **A log still being written**, checked on purpose: `allowPartial: true` gives the old answer, with `unsignedTail` and `anchoredUpTo` saying how much is covered. Don't pass it to judge evidence.

## With nobody to ask, a tool that may change something is refused (agent-core 0.51)

An engine with no `policy`, `approver`, `approvals`, `onToolApproval` or sandbox policy has nobody to answer an ask. Until 0.50 it ran every tool unasked. Now it runs only the tools that declare `readOnly: true`; any other (one that declares `destructive`, or nothing) is **refused**, with a reason that says how to fix it, and the audit records it as `deny`.

```ts
createBaseEngine({
  /* ... */
  agentIdentity: selfAssertedIdentities(), identity: { userId: 'carlos' },
  policy: { decide: () => ({ effect: 'allow' }) },   // you decide what runs; or an approver to ask a person
});
```

- **A tool that only reads** but declares nothing: declare it, `readOnly: true`. It runs as before.
- **An agent meant to act on its own** (an autonomous agent, a trigger): give it the policy that says what it may do. "Nobody configured anything" is no longer a permission.
- **Tests and scripts you run yourself:** `allowUngovernedTools: true` restores the old behaviour, explicitly.
- **With `learning` alone**, the learned rules were never enforced; now the calls they were about are refused unless something governs the engine (and a refused call teaches nothing).
- **MCP tools** carry `readOnly` only when you trust the server's annotations (`trustAnnotations`) or pin their facts (`toolFacts`) in its config. Otherwise every MCP tool counts as changing something.
- **`createCodingEngine` and `createEnterpriseSetup`** take `policy`, `approver`, `approvals` and `allowUngovernedTools` too. Without any (nor `onToolApproval` or a `sandbox`), their tools that write (`write_file`, `run_command`, `write_knowledge`...) are refused.
- **Projects made with `create-bk-agent`:** the example query is `readOnly`; the example action needs a policy or an approver.

## An agent needs an identity and a person to act for (agent-core 0.49)

Every tool call is now attributed to a digital identity of the agent, and says on whose behalf it acts. With neither, the call is **denied**, with a reason that says how to fix it. There is no warning period.

```ts
import { createBaseEngine, selfAssertedIdentities } from '@backendkit-labs/agent-core';

createBaseEngine({
  /* ... */
  agentIdentity: selfAssertedIdentities(),         // who the agent is
  identity: { userId: 'carlos' },                  // on whose behalf it acts
});
```

- **No identity provider yet?** `selfAssertedIdentities()` (or `staticAgentIdentities({...})`) satisfies the requirement. The identity is marked `assurance: 'self-asserted'` in every audit event, so a reader can tell it from one a provider vouches for.
- **With a provider:** pass its `AgentIdentityProvider`. The framework knows no provider or credential format.
- **Tests:** `requireAgentIdentity: false` lets an agent act without identity (it warns once per agent; not for regulated environments), or spread `testIdentity()` from `@backendkit-labs/agent-testkit`.
- **A provider that throws or does not answer in 5 s** denies the call, also with the opt-out. Tune it with `agentIdentityTimeoutMs` and `agentIdentityCacheMs`.

## A failing MCP tool now throws (agent-core 0.48)

`MCPClientManager` used to ignore `isError` in the answer of an MCP server. When a server said a call had failed (bad arguments, denied, an error), the tool returned the error text **as a normal result**: the audit log and the learning counted it as a success, and a script could not tell. Now the tool's `execute` throws a `ToolError` with the code `MCP_TOOL_ERROR` and the text of the server.

```ts
import { MCP_TOOL_ERROR, ToolError } from '@backendkit-labs/agent-core';

// before: a failure came back as a string, like a success
const out = await tool.execute(args, ctx);

// now: catch it where you call execute directly
try {
  const out = await tool.execute(args, ctx);
} catch (e) {
  if (e instanceof ToolError && e.code === MCP_TOOL_ERROR) { /* the server said it failed */ }
  else throw e;
}
```

- **Inside an engine** the model still reads the server's text. What changes is the record: the call is a **failed** call with its code in the audit log, and the learning can learn from it. Tools from MCP servers that fail now show up as failures there, where before they looked fine.
- **Detection:** TypeScript does not flag it; a test that makes the server fail does.

## `FileRunJournal` is removed (agent-core 0.47)

The first file journal, one file per event, is gone. `NdjsonRunJournal` replaces it: one file per run, tamper-evident, faster to read and write, and it takes over a dead owner's claim at once.

```ts
// before
const journal = new FileRunJournal(dir);

// now
const journal = new NdjsonRunJournal(dir);
```

- **Old runs are not read.** The two journals use different formats, so a run a `FileRunJournal` left on disk half done is not resumed, and a finished one is not found. Finish or read your open runs before you upgrade.
- **The claim works differently.** `NdjsonRunJournal` frees a claim when the process that holds it is gone (it checks the pid) and ignores the TTL. Two containers that share a volume cannot see each other's pids: for that case use `RedisRunJournal` or `PostgresRunJournal`.
- **Detection:** TypeScript flags the missing export.

## Package scope: `@bk/*` to `@backendkit-labs/*` (v0.15.0)

`@bk/agent-core`, `@bk/agent-coding` and `@bk/mcp-server` became `@backendkit-labs/agent-core`, `agent-coding` and `mcp-server`.

- **Imports:** replace the old specifiers with the new ones (`@bk/agent-core` to `@backendkit-labs/agent-core`, and so on).
- **Install:** `npm uninstall @bk/...` and install the new names.

## Validation throws since agent-core 0.34

`defineTool` used to **return** the text `Error: Invalid arguments ...` when the arguments did not match the schema. Now `execute` **throws** a `ToolArgumentError` (code `INVALID_ARGUMENTS`).

Inside an agent nothing changes for the model: the engine catches it and shows the same text, and the audit log now records an error instead of a success. It matters only if your code calls `tool.execute(...)` itself, outside an engine, which is common in tests and in wrappers.

```ts
// before: a bad argument came back as a string
const out = await tool.execute(args, ctx);

// now: catch it where you call execute
import { ToolArgumentError } from '@backendkit-labs/agent-core';

try {
  const out = await tool.execute(args, ctx);
} catch (e) {
  if (e instanceof ToolArgumentError) { /* handle the rejected arguments */ }
  else throw e;
}
```

- **Detection:** TypeScript does not flag it; a test that feeds bad arguments does.

## Zod 4 (agent-core 0.33)

Schemas passed to `defineTool` and `generateObject` must be zod 4. `agent-core` generates the JSON Schema with `z.toJSONSchema`.

| Zod 3 | Zod 4 |
|---|---|
| `z.record(value)` | `z.record(z.string(), value)` |
| `invalid_type_error`, `required_error` | one `error` option |
| error messages | different text, e.g. `Invalid input: expected number`: check tests that compare messages |

## The coding pipeline leaves agent-core (v0.40.0, agent-core 0.39)

`Orchestrator`, `QAService` and their types now live in `@backendkit-labs/agent-coding/pipeline`. The subpaths `agent-core/orchestration` and `agent-core/reflection` are gone.

- **Imports:** move the names to `@backendkit-labs/agent-coding/pipeline` and rename the subpaths. The audit hooks of `agent-core/reflection` go to the pipeline and the rest to the root.
- **Flagged, not moved:** `ProjectStoreData` and `SessionUpdates` no longer exist anywhere.
- **By hand:** the `store` and `blockedCommands` options of the engine are gone (approval now works from the facts each tool declares), and tools get shared objects through `services`.

## The terminal app leaves agent-core (v0.41.0, agent-core 0.40)

Agent discovery, the skill loader, the built-in commands, checkpoints, workspaces and trust (66 names) now live in `@backendkit-labs/agent-coding/cli`.

- **Imports:** the 66 names move to `@backendkit-labs/agent-coding/cli`.
- **Calls:**
  - `createBaseEngine({ agentDiscovery })` became `agentSources: [fileAgentSource({ appName })]`; skills and instructions have `skillSources` and `instructionSources`. This changes a call, not an import.
  - A **dynamic** import and a **method** that became a function are easy to miss. For example:

    ```ts
    // before
    const { SkillActivator } = await import('@backendkit-labs/agent-core');
    new SkillActivator().detectStack(cwd);

    // after
    const { detectStack } = await import('@backendkit-labs/agent-coding/cli');
    detectStack(cwd);
    ```

    Search your code for `import('@backendkit-labs/agent-core')` and `require('@backendkit-labs/agent-core')`.

## If it still fails

If `tsc` and the tests pass after the steps above, you are done. If not, the usual suspects are a dynamic `import()` or `require()` of a name that moved, a changed call (an option that became a hook or a source), and a behavior change like the one in [validation throws](#validation-throws-since-agent-core-034).
