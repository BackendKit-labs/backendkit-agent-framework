---
title: Memory and learning
description: How an agent remembers across sessions, and how repeated failures become lessons that a person approves.
---

Two different things, often confused. **Memory** is what the agent knows. **Learning** is what the agent changes about itself - and in this framework, nothing it learns applies itself.

## In plain words

**What it is.** **Memory** is what the agent knows across sessions (what happened, what is known). **Learning** is what the agent changes about itself. They are often confused; in this framework nothing the agent learns applies itself.

**Why you need it.** Without memory every session starts blank. Without a rule for learning, an agent that rewrites its own instructions after a bad day becomes something nobody reviewed.

**How it works here.** Memory has two layers: episodic (what happened) and semantic (what is known). What worked and what failed is learning, not memory. Learning turns repeated failures into **lessons proposed to a person**, who approves or rejects them; only then do they change anything.

**What it does not do.** Memory is **not verified truth**: it holds what the agent saw or concluded, which can be wrong or out of date. And learning never edits an agent behind your back: an agent cannot approve what it learned.

**In one line.** Memory is **what it knows**; learning is **what it proposes to change, and a person decides**.

## Memory

Session history is kept for you. For anything that should outlive a session there is a two-layer memory:

| Layer | Holds | Example |
|---|---|---|
| `EpisodicMemory` | What happened | "Last week we refactored auth" |
| `SemanticMemory` | What is known | "Alice owns the auth module" |

```ts
import { createMemorySystem, selfAssertedIdentities } from '@backendkit-labs/agent-core';

const memory = createMemorySystem({
  episodic:   { provider: 'json', path: './memory/episodes.json' },
  semantic:   { provider: 'json', path: './memory/knowledge.json' },
  retention:  { maxEpisodes: 500, summarizeAfter: 50 },     // prunes by relevance; can compress with a model
});

const engine = createBaseEngine({ agentIdentity: selfAssertedIdentities(), identity: { userId: 'me' }, /* ... */ memorySystem: memory });
```

Stores are pluggable (an in-memory one for tests, a JSON file for production, your own through `MemoryStoreBackend`), and memory *tools* let the agent write its own notes. Old, unused entries fade by a forgetting curve.

**Writing memory asks nobody.** `memory_remember` and `memory_save_knowledge` declare `ownState`: they write only the agent's own memory, so they run without approval, also when there is nobody to ask (since agent-core 0.55, SPEC-0049). This has a cost if one memory serves **several users**: what one user gets the agent to store, another user's run can retrieve. Give each user their own memory (a memory per subject, below). If the memory must be shared, add a policy that asks before writing it; adding a policy can only tighten, so this one is enough:

```ts
const askBeforeMemory: ToolPolicy = {
  decide: (_principal, call) => call.tool.ownState ? { effect: 'ask', reason: 'shared memory' } : { effect: 'allow' },
};
// policy: [defaultToolPolicy, askBeforeMemory]
```

**A memory per subject.** An agent that works for many customers, repositories or devices gives each its own memory: pass `memorySystem` a function, `(subject) => createMemorySystem({ ... })`, and say on each run for whom it works, `engine.run(input, { subject: 'acme' })`. One engine can then go through 200 customers in a night without mixing what it remembers of each; the next night, each customer's memory is there for that customer only. The subject is set by your code, never by the model; without one (and without `identity.userId`) the run has no memory. See the core reference, "A memory per subject".

**What must never be forgotten.** Pin it: `memory_remember` with `pinned: true` (or `episodic.remember(text, tags, { pinned: true })` from code). A pinned memory is never pruned by retention or folded into a summary, and it goes first into the prompt, whatever the task. There is a cap (`retention.maxPinned`, 20 by default): past it, pinning fails instead of pushing another out. See the core reference, "Pinned memories".

**Which memory each agent sees.** By default every agent of a run gets the memories that match what the user asked. You can change that per agent with `memoryRetrieval`, a function that receives the agent and its own task: a sub-agent asked to "check clause 7" can get what matches clause 7, a deterministic agent can get nothing (`noRetrieval`). `relevanceRetrieval` gives each agent only what matches its task above a threshold and within a character budget, and `combineRetrieval` chains several (the latest of a session, then what is relevant). See the core reference, "Which memory each agent gets".

## Learning

```ts
import { createLearning, selfAssertedIdentities } from '@backendkit-labs/agent-core';

const learning = createLearning({ dir: './learning' });
const engine = createBaseEngine({ agentIdentity: selfAssertedIdentities(), identity: { userId: 'me' }, /* ... */ learning });
```

With `learning` on the engine:

1. Every failed, timed-out, denied or blocked tool call becomes an **experience**.
2. The **same failure seen three times** (the tool, the kind of failure and, when the error has one, its code) becomes a **lesson** in that agent's system prompt and a **proposed rule** that waits for a person.
3. A person approves it, or not. **An agent cannot approve what it learned.** Approving, teaching and adding a rule require a human by default.

**The agent learns from what it does, never from a prompt.** A lesson is written only from structured facts (what failed, its code, its context) and from advice written in code: the `errorHints` of a tool, or what a vertical registers with `learning.registerHints(subjectOrDomain, { [kind]: advice })`. The free text an experience carries (an error message, the situation) may hold what someone wrote to the agent: it stays in the records, never in a prompt. Teaching and every decision of a person are actions of whoever is responsible for the agent: with `createLearning({ approverDirectory, ownerRoles, audit })` the directory decides who that is, and every attempt is audited. No tool lets a model teach or approve.

An approved rule is enforced when the engine also has `policy`, `approver` or `approvals`. With `learning` alone there is nobody to ask, so a tool that is neither `readOnly` nor `ownState` is refused before it runs; a refusal is not a failure of the tool, so nothing is learned from it. Lessons still come from `readOnly` tools that fail.

```ts
for (const p of await learning.proposals()) console.log(p.id, p.reason);
await learning.approve(id, { kind: 'human', id: 'ana' });
await learning.retire(id);                       // withdraw an approved rule
await learning.teach({ text: 'Totals are rounded to 2 decimals.', tools: ['post_invoice'] }, { kind: 'human', id: 'ana' });
```

Run it: [learn from repeated failures](../../guides/learn-from-repeated-failures/) goes from three failures to an approved rule, with an agent that cannot approve it.

What this gives you:

- **A tool can say what to do about each error.** `defineTool({ ..., errorHints: { ERP_PERIOD_CLOSED: 'The period is closed: post it in the next one.' } })`.
- **Lessons a person can write and review in git:** a lesson exports to markdown with a front matter and imports back.
- **Tenants never share what they learn.**
- **Stable prompt text.** A lesson carries no counts or dates, so more failures of the same pattern do not change the prompt and prompt caching keeps working.
- **Outcomes, not only failures:** `learning.trackOutcome({ agentId, domain, subject, ok, context })` counts a success against its subject, so a pattern is judged against how often the thing works *in that circumstance*. The trading-bot example uses this to learn which breakouts are worth taking.
- **Simulated time** for backtests and simulations.

## Skills

A **skill** is a block of instructions an agent loads when it is relevant (a PR review checklist, a stack's conventions). Skills can be defined inline with `SkillRegistry`, installed as packs, and invoked by slash commands in a terminal agent. `agent-coding` activates the packs for the stack it detects.

See it working: [the trading-bot example](../../examples/research-desk/).
