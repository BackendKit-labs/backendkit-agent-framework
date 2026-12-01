---
title: Hooks and context
description: Run your own code at fixed points of a turn, and keep a long conversation under the model's window.
---

Two engine options that most agents need sooner or later: **hooks**, to run your code at fixed points of a turn, and **context**, to keep a conversation that grows from overflowing the model.

## Hooks

**What it is.** An object with functions the engine calls at fixed points of a turn (`engine.run(input)`). A turn that matches an [MCP](../mcp/) route is a turn like the others: routed to the agent of that server, it gets every point; routed straight to a tool, there is no model, so it gets `beforeRun`, the tool hooks and `afterRun` (with the tool's result as the answer):

| Point | When | Can |
|---|---|---|
| `beforeRun(ctx)` | the turn starts, after the input guardrails | read the input, put things in `ctx.state` |
| `systemPrompt(ctx, profile)` | the system prompt of an agent is built | return a section to append |
| `beforeTool(ctx, call)` | a call the policy **allowed** is about to run | observe it |
| `afterTool(ctx, call, result)` | the allowed call ended: it ran, well or not, or it could not get its credentials | observe the result |
| `afterTurn(ctx, turn)` | the model answered without asking for tools | return `{ action: 'continue' }` to force another pass |
| `afterRun(ctx, result)` | the turn is over | observe the last answer of the model |

**Why.** Things that belong to your application and not to any one agent: house rules every agent must read, a metric per tool call, a second look at an answer before it is returned. Without hooks each of them is a wrapper around the engine.

**How.** `ctx.state` lives for the turn, so one point can leave something for another. Hooks run in the order you register them. A hook that throws **fails the turn**: the error names the hook and the point.

```ts
import { createBaseEngine, defineTool, selfAssertedIdentities, z, type AgentProfile, type EngineHooks } from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

const orderStatus = defineTool({
  name: 'order_status', description: 'Status of an order', readOnly: true,
  input: z.object({ id: z.string() }),
  execute: async ({ id }) => `Order ${id}: shipped on 3 March`,
});

const support: AgentProfile = {
  id: 'support', name: 'Support', icon: '🎧', description: 'Answers customers',
  systemPrompt: 'Answer customers.', allowedTools: ['order_status'],
};

const toolTimes: string[] = [];
const house: EngineHooks = {
  name: 'house',
  systemPrompt: () => 'Never promise a delivery date.',                  // every agent reads it
  afterTool: (_ctx, call, result) => { toolTimes.push(`${call.tool.name}:${result.success}`); },
  afterTurn: (ctx, turn) => {
    if (ctx.state.get('reviewed') || !/\bwill arrive\b/i.test(turn.text)) return;
    ctx.state.set('reviewed', true);
    return { action: 'continue', message: 'Your answer promises a delivery date. Rewrite it without one.' };
  },
};

const transport = mockTransport();
const model = scriptedProvider([
  { tool_calls: [{ id: 'o', name: 'order_status', args: { id: 'A-7' } }] },
  { content: 'It shipped on 3 March and will arrive tomorrow.' },
  { content: 'It shipped on 3 March.' },
]);

const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(),
  identity: { userId: 'me' },
  providers: { mock: model }, defaultProvider: 'mock', agents: [support], defaultAgent: 'support', tools: [orderStatus],
  transport: transport.transport, workingDir: process.cwd(), iterationMode: 'auto',
  hooks: [house],
});

const result = await engine.run('Where is order A-7?');
const system = model.calls[0].find(m => m.role === 'system')?.content ?? '';
console.log('house rule in the prompt:', system.includes('Never promise a delivery date.'));
console.log('tool calls seen:', toolTimes.join(', '));
console.log('model calls:', model.calls.length);
console.log('streamed to the user:', transport.text());
console.log('result.text:', result.text);
// house rule in the prompt: true
// tool calls seen: order_status:true
// model calls: 3
// streamed to the user: It shipped on 3 March and will arrive tomorrow.It shipped on 3 March.
// result.text: It shipped on 3 March.
```

The second answer promised a date, so `afterTurn` sent it back once with a message, and the model wrote a third. Look at what was streamed: **both** answers, one after the other. The first had already been streamed when the hook read it; `afterTurn` adds a pass, it does not take back what was said. Use it to make the agent continue or correct itself in the open (a review, a missing step). To keep an answer from the user until it is checked, use an `output` [guardrail](../guardrails/) with `guardrailOutputMode: 'buffer'`. `result.text` and `afterRun` get the final answer only: the last pass (empty for `afterRun` if that pass settled none, for example when it was aborted).

Extra passes are capped (`maxHookContinues`, default 5) and each one counts against `maxIterations`.

### What hooks are not

- **Not a place to allow or deny.** `beforeTool` sees only calls the policy already allowed, and a hook that throws fails the whole turn, not the one call. To refuse a call, write a [policy](../policy/); to change or stop text, a [guardrail](../guardrails/).
- **Not a separate process.** They run inside the turn and it waits for them: a slow hook makes every turn slow.

## Context

**What it is.** The engine keeps the conversation and sends it to the model on every pass. A model has a window; a long session, or a few big tool results, go past it. `context` keeps the history under a token budget.

**How.** Before each pass, when the history is above `threshold × maxTokens` (default 85 %), the engine brings it down to about 70 %:
1. Old tool results longer than `toolResultMaxChars` (8,000) are cut in the middle.
2. Then the oldest turns are **summarized** (`strategy: 'summarize'`, the default) or **dropped** (`'drop'`). The last `keepRecentTurns` (4) turns are kept whole first; if that is still over budget, fewer are kept, down to the current one.
3. If the current turn alone is too big (a long tool loop), its older tool results are cut too, keeping the newest `keepRecentToolResults` (4) whole.
4. If a summary fails, it drops instead: a broken summarizer does not stop the agent.

If the provider still says the request is too long, the engine compacts harder and retries, at most twice per turn (`overflowRetry`).

```ts
import { createBaseEngine, selfAssertedIdentities, type AgentProfile } from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

const clerk: AgentProfile = {
  id: 'clerk', name: 'Clerk', icon: '🗂️', description: 'Keeps notes',
  systemPrompt: 'Acknowledge each note.', allowedTools: [],
};

const model = scriptedProvider([{ content: 'Noted.' }, { content: 'Noted.' }, { content: 'Noted.' }, { content: 'Noted.' }]);
const summarizer = scriptedProvider([
  { content: 'Notes 1 and 2 were about the March shipment.' },
  { content: 'Notes 1 to 3 were about the March shipment.' },   // a later summary extends the previous one
]);
const transport = mockTransport();

const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(),
  identity: { userId: 'me' },
  providers: { mock: model, cheap: summarizer }, defaultProvider: 'mock',
  agents: [clerk], defaultAgent: 'clerk', tools: [],
  transport: transport.transport, workingDir: process.cwd(), iterationMode: 'auto',
  context: { maxTokens: 400, keepRecentTurns: 1, summarizer: { provider: 'cheap' } },
});

const filler = 'shipment detail '.repeat(40);          // ~160 tokens per note
for (let i = 1; i <= 4; i++) await engine.run(`Note ${i}: ${filler}`);

const last = JSON.stringify(model.calls[model.calls.length - 1]);
console.log('summary sent to the model:', last.includes('<conversation_summary>') && last.includes('March shipment'));
console.log('note 1 sent whole:', last.includes('Note 1:'));
console.log(transport.eventsOf('system').map(e => e.text).find(t => t.startsWith('[Context]')) !== undefined ? 'a [Context] event reports it' : 'no event');
// summary sent to the model: true
// note 1 sent whole: false
// a [Context] event reports it
```

The summary goes to the model as `<conversation_summary>...</conversation_summary>` at the start of the oldest kept turn. Point `summarizer` at a cheaper model: it writes summaries, it does not answer.

Without `context`, the only limit is `maxContextMessages` (200 messages by default), which counts messages, not tokens.

### What context is not

- **Not memory.** What is summarized or dropped is gone from the conversation. Facts that must survive go to [memory](../memory-and-learning/).
- **Not exact.** Tokens are estimated (about 4 characters per token), corrected with the usage the provider reports. Give `estimateTokens` your own counter if you need precision.
