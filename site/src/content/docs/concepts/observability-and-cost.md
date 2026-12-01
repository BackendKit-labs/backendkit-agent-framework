---
title: Observability and cost
description: Budgets that stop a run, cost and metrics, traces to OpenTelemetry, and an audit record per call.
---

An agent in production needs four answers: *what did it do, what did it cost, how is it behaving, and can I stop it.*

## In plain words

**What it is.** The four answers an agent in production owes you: **what it did, what it cost, how it is behaving, and can I stop it**.

**Why you need it.** An agent that cannot be measured cannot be run: a loop that spends ten euros on a bad prompt looks exactly like one that works until the invoice arrives.

**How it works here.** A cost tracker prices each model call from its token usage, and a **budget** stops the run when it is crossed (`budgetExceeded`). Metrics and traces go to OpenTelemetry, each run has one id that ties events together, and every tool call writes an audit record.

**What it does not do.** Costs are **estimates from the price list you give**, not the invoice. A budget stops a run; it does not undo what already ran. And observability does not govern: the [audit](../audit/) is the evidence, the [policy](../policy/) is the lock.

**In one line.** Observability is **seeing, measuring and stopping**, so a problem shows up in a graph and not in a bill.

## Cost and a hard stop

The cost tracker prices each model call from its token usage. With a **budget** the engine stops the run when it is crossed.

```ts
createBaseEngine({
  agentIdentity: selfAssertedIdentities(),   // who the agent is (SPEC-0044)
  identity: { userId: 'me' },                // on whose behalf it acts
  /* ... */
  observability: {
    costTracker: {
      inputPricePerMToken: 0.30,          // dollars per million tokens: use your model's price list
      outputPricePerMToken: 1.20,
      budget: { perRun: 0.10 },           // stop one run at 10 cents
    },
  },
  abortOnBudget: true,
});
```

When it trips, `result.budgetExceeded` is `true` and the turn is aborted. Run it, and follow the run by its id: [cap the cost of a run](../../guides/cap-the-cost-of-a-run/). `ObservabilityManager` ties cost tracking, metrics and tracing together; `MODEL_PRICING` has reference prices for common models.

## Metrics

`MetricsCollector` keeps a snapshot: active sessions, runs total, succeeded and failed, average duration. `agent-web` exposes them to Prometheus.

## Traces: OpenTelemetry

`@backendkit-labs/agent-otel` exports the engine's traces. Choose by how you run telemetry:

| You have | Use |
|---|---|
| A collector or backend that speaks OTLP/HTTP (Jaeger, Tempo, Langfuse, Datadog, the OpenTelemetry Collector) and no OpenTelemetry SDK | `otlpHttpSpanExporter` |
| An OpenTelemetry SDK already registered in the process | `otelApiSpanExporter` |

```ts
import { otlpHttpSpanExporter } from '@backendkit-labs/agent-otel';

const exporter = otlpHttpSpanExporter({ endpoint: 'http://localhost:4318', serviceName: 'support-agent' });
```

## Audit: one record per call

An `AuditSink` receives **exactly one event per tool call**, whether it ran or was refused, with the arguments as a SHA-256 only. `HashChainAuditSink` chains the records so a removed or edited line is detectable. See [governance](../governance/).

## One id per run

Every `engine.run()` has a `runId`. The result carries it (`result.runId`), every audit event of the run carries the same one (`AuditEvent.runId`), and every span of the run has it as the `run_id` tag. So you can go from an audit event to its run and its trace, and back: find the event, read its `runId`, filter the spans by `run_id`.

```ts
const r = await engine.run('close the month');
r.runId;                       // the same id is in each audit event and in the tag run_id of each span
await engine.run('close the month', { runId: flowRunId });   // or use your own, for example the id of the flow run this turn belongs to
```

A delegate belongs to the run of the agent that asked: one id for the whole turn. A tool called outside a run has no `runId`. The id is optional in the audit event, and the hash chain covers it like any other field.

## Cancellation and time limits

A tool call can have a time limit (`toolTimeoutMs`, or per tool). On expiry the call's `ctx.signal` is aborted and the model is told the call timed out; a late result is discarded. A tool that ignores the signal keeps running, so for a tool that is **not read-only** the model is also told that it may still be running and its effect may still happen: it should check before it tries again, and your tool should be safe to repeat: pass `ctx.idempotencyKey` to the system it writes to ([a write that is safe to repeat](../engine-and-tools/#a-write-that-is-safe-to-repeat)). Pass the signal to anything cancellable so stopping a turn stops the work.

## Seeing it live

`agent-web` has a `/monitor` WebSocket, a real-time read-only observer, and `agent-web-ui` ships a Kanban monitor on top of it.
