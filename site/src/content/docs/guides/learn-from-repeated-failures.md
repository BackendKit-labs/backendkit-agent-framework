---
title: Learn from repeated failures
description: An agent that fails the same way three times gets a lesson in its prompt and a rule a person approves - and an agent cannot approve it.
---

An agent posts invoices to an ERP. At month end the period is closed and the call fails with `ERP_PERIOD_CLOSED`, every time, in every session. Without learning, each session repeats the mistake. With `learning` on the engine, the third failure becomes:
- a **lesson** in the agent's system prompt, from then on;
- a **proposed rule** ("ask a person before `post_invoice`") that does nothing until a person approves it.

[Memory and learning](../../concepts/memory-and-learning/) explains the idea; this is the code, run.

```ts
import {
  createBaseEngine, createLearning, defineTool, selfAssertedIdentities, ToolError, z, type AgentProfile,
} from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

const postInvoice = defineTool({
  name: 'post_invoice', description: 'Posts an invoice to the ERP', destructive: true,
  input: z.object({ invoice: z.string() }),
  execute: async () => { throw new ToolError('ERP_PERIOD_CLOSED', 'the accounting period is closed'); },
  errorHints: { ERP_PERIOD_CLOSED: 'The period is closed: post it in the next open period.' },   // what to do about it
});

const clerk: AgentProfile = {
  id: 'clerk', name: 'Clerk', icon: '🧾', description: 'Posts invoices',
  systemPrompt: 'Post the invoices you are given.', allowedTools: ['post_invoice'],
};

const learning = createLearning();     // in memory here; `{ dir: './learning' }` keeps it on disk
const day = [
  { tool_calls: [{ id: 'p', name: 'post_invoice', args: { invoice: 'INV-9' } }] },
  { content: 'I could not post INV-9.' },
];
const model = scriptedProvider([...day, ...day, ...day, ...day]);   // four days, the same attempt
let asked = 0;

const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(),
  identity: { userId: 'me' },
  providers: { mock: model }, defaultProvider: 'mock', agents: [clerk], defaultAgent: 'clerk', tools: [postInvoice],
  transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
  policy: { decide: () => ({ effect: 'allow' }) },        // your policy lets the clerk post without asking
  approver: {
    ref: { kind: 'human', id: 'ana' },
    request: async () => { asked++; return { decision: 'approve', by: { kind: 'human', id: 'ana' }, at: new Date().toISOString() }; },
  },
  learning,                                               // its rules combine with your policy: ask beats allow
});

for (let d = 1; d <= 3; d++) await engine.run('Post INV-9');

const system = (call: number) => model.calls[call].find(m => m.role === 'system')?.content ?? '';
console.log('day 1, lesson in the prompt:', system(0).includes('ERP_PERIOD_CLOSED'));

const [proposal] = await learning.proposals();
console.log('proposed:', proposal.reason);

try { await learning.approve(proposal.id, { kind: 'agent', id: 'clerk' }); }
catch (err) { console.log('an agent approves it:', (err as Error).message); }

await learning.approve(proposal.id, { kind: 'human', id: 'ana' }, 'confirmed with accounting');
console.log('a person was asked before the rule:', asked);

await engine.run('Post INV-9');
console.log('day 4, lesson in the prompt:', system(6).includes('post it in the next open period'));
console.log('day 4, a person was asked:', asked);
// day 1, lesson in the prompt: false
// proposed: Learned from 3 repetitions of tool:tool_error:post_invoice#ERP_PERIOD_CLOSED
// an agent approves it: A learned rule needs approval from human, not from agent
// a person was asked before the rule: 0
// day 4, lesson in the prompt: true
// day 4, a person was asked: 1
```

What each line shows:
- Day 1 has no lesson. After three failures with the same tool and the same code, the agent's prompt carries one, with the hint the tool gave for that code (`errorHints`).
- The proposed rule is waiting. **An agent cannot approve it**: approving, teaching and adding rules need a person by default (`approverKinds`).
- Your policy allowed `post_invoice` without asking, so before the rule nobody was asked. Once a person approves it, the learned rule joins the policy (ask beats allow) and the next `post_invoice` asks a person first.

The lesson carries no counts or dates, so more failures of the same kind do not change the prompt (and prompt caching keeps working). Each tenant learns on its own.

## What it does not do

- **It does not fix the tool.** It tells the agent what happened before and, once a person agrees, makes the risky call ask first.
- **It does not learn from one failure.** Three of the same kind (`threshold`), within 30 days (`window`). A failure that happens once is noise.
- **It does not act on its own.** A rule that nobody approved changes nothing.
- **It needs someone to ask.** An approved rule is enforced only when the engine has `policy`, `approver` or `approvals`, as in the example. With `learning` alone there is nobody to ask: a tool that is neither `readOnly` nor `ownState`, like `post_invoice`, is refused before it runs, and a refusal is not a failure of the tool, so nothing is learned from it.
