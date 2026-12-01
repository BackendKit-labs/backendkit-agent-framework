---
title: Cap the cost of a run and follow it
description: A run that stops when it crosses its budget, and one id that ties its result, its audit events and its spans together.
---

An agent in a loop can spend without limit: each pass sends the whole conversation again. This guide puts a **budget** on a run, shows it stopping, and then follows that run by its **id** through the result, the audit and the traces.

[Observability and cost](../../concepts/observability-and-cost/) lists the pieces; this is them, run.

```ts
import { createBaseEngine, defineTool, selfAssertedIdentities, z, type AgentProfile, type AuditEvent, type Span } from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

const search = defineTool({
  name: 'search', description: 'Searches the archive', readOnly: true,
  input: z.object({ q: z.string() }),
  execute: async ({ q }) => `nothing about ${q} yet`,
});
const researcher: AgentProfile = {
  id: 'researcher', name: 'Researcher', icon: '🔎', description: 'Searches',
  systemPrompt: 'Search until you find it.', allowedTools: ['search'],
};

// A model that keeps searching. Each pass reports its usage, as a real provider does: 200,000 tokens in.
const pass = (n: number) => ({ tool_calls: [{ id: `s${n}`, name: 'search', args: { q: `try ${n}` } }], metrics: { inputTokens: 200_000, outputTokens: 1_000 } });
const model = scriptedProvider([1, 2, 3, 4, 5, 6, 7, 8].map(pass));

const audit: AuditEvent[] = [];
const spans: Span[] = [];

const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(),
  identity: { userId: 'me' },
  providers: { mock: model }, defaultProvider: 'mock', agents: [researcher], defaultAgent: 'researcher', tools: [search],
  transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto', maxIterations: 20,
  observability: {
    costTracker: { inputPricePerMToken: 0.30, outputPricePerMToken: 1.20, budget: { perRun: 0.20 } },   // 20 cents per run
    tracing: { exporter: (span) => { spans.push(span); } },
  },
  abortOnBudget: true,
  audit: { write: (event) => { audit.push(event); } },
});

const result = await engine.run('Find the 2019 contract');
console.log('budget exceeded:', result.budgetExceeded, '| model passes:', model.calls.length, 'of 8 | searches:', result.toolCalls.length);

const id = result.runId;
console.log('audit events of this run:', audit.filter(e => e.runId === id).length, 'of', audit.length);
console.log('every span tagged with it:', spans.length > 0 && spans.every(s => s.tags.run_id === id));
// budget exceeded: true | model passes: 4 of 8 | searches: 3
// audit events of this run: 3 of 3
// every span tagged with it: true
```

Each pass costs about 6.1 cents (200,000 tokens in at $0.30 per million, 1,000 out at $1.20). The fourth one crosses 20 cents: it is paid for, its answer is thrown away, and the run stops. Without `abortOnBudget` the tracker only reports the overrun.

`result.runId` is the id of the turn. Every audit event of the run carries it as `runId`, every span as the tag `run_id`: from an alert on a span you reach the audit events of that run, and from an audit event the trace. Pass your own with `engine.run(input, { runId })`, for example the id of the flow run the turn belongs to.

## What it does not do

- **It does not stop a call midway.** The call that crosses the budget completes and is paid; its answer is discarded. Set the budget below what you can afford by one call.
- **It does not know your prices.** You give them (`MODEL_PRICING` has reference prices for some models). Without usage from the provider, it counts nothing.
- **It is not a bill.** It estimates from the usage the provider reports; your invoice is the provider's.
