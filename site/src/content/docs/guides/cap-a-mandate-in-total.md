---
title: Cap a mandate in total
description: A signed mandate that says "up to N in total" - three deletions a day, 1,000 EUR a month - and holds across calls, processes and restarts. Runnable, with a test that fails if the total is not enforced.
---

**Goal:** an agent that acts alone under a signed [mandate](../../concepts/mandates/) until it has used up a total, and then asks a person. Two domains:
- a cleanup agent that may delete **3 records a day**;
- a buyer that may spend **1,000 EUR a month**.

A per-call cap (`max`) says how much one call may use. A **total** says how much all the calls of a mandate may use together, over its whole life or over a sliding `window`. It can be on any measure, or on the number of uses.

## 1. The mandate and who checks it

An issuer signs the credential (here with a key made on the spot), and the verifier trusts that issuer. A mandate with totals has to name the agent it is for.

```ts
import { generateKeyPairSync } from 'node:crypto';
import { issueMandate, jwtMandateVerifier } from '@backendkit-labs/agent-mandates';

const issuer = generateKeyPairSync('ed25519');
const now = Math.floor(Date.now() / 1000);

/** A credential signed by "the bank", for one agent, with the actions and limits given. */
export function signedMandate(agent: string, actions: string[], limits: Parameters<typeof issueMandate>[0]['limits']): string {
  return issueMandate({
    privateKey: issuer.privateKey, alg: 'EdDSA', issuer: 'did:example:bank', subject: 'ana', agent, actions, limits,
    notBefore: now - 60, expiresAt: now + 3600,
  });
}

/** The verifier of the policy: it trusts the bank, and reads the credential the agent presents. */
export const verifierFor = (credential: string) =>
  jwtMandateVerifier({ trustedIssuers: { 'did:example:bank': issuer.publicKey }, credentialFor: () => credential });
```

## 2. Three deletions a day

`limits.uses` counts the calls the mandate covers, and `window: { seconds: 86400 }` makes it a sliding day. The policy keeps what was used in a `UsageStore`; here it is one in memory. The model asks to delete five records, and the person who answers the "ask" says no.

```ts
import { createBaseEngine, defineTool, mandatePolicy, selfAssertedIdentities, z, type AgentProfile, type UsageStore } from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';
import { signedMandate, verifierFor } from './mandate';

const janitor: AgentProfile = {
  id: 'janitor', name: 'Janitor', icon: '🧹', description: 'Deletes stale records',
  systemPrompt: 'Delete the records you are asked to.', allowedTools: ['delete_record'],
};

/** A cleanup run under a mandate of 3 deletions a day. `usage` is where the policy keeps what was used. */
export async function cleanup(ids: string[], usage: UsageStore | undefined) {
  const deleted: string[] = [];
  let asked = 0;
  const deleteRecord = defineTool({
    name: 'delete_record', description: 'Delete a record', destructive: true,
    input: z.object({ id: z.string() }),
    execute: async ({ id }) => { deleted.push(id); return `deleted ${id}`; },
  });
  // Whoever answers when the mandate does not cover a call. Here a person who says no.
  const approver = {
    ref: { kind: 'human' as const, id: 'lead' },
    request: async () => {
      asked++;
      return { decision: 'reject' as const, by: { kind: 'human' as const, id: 'lead' }, reason: 'enough for today', at: new Date().toISOString() };
    },
  };
  const credential = signedMandate('janitor', ['delete_record'], { uses: { total: 3, window: { seconds: 86_400 } } });
  const engine = createBaseEngine({
    agentIdentity: selfAssertedIdentities(), identity: { userId: 'ana' },
    providers: { mock: scriptedProvider([
      ...ids.map((id, i) => ({ tool_calls: [{ id: `d${i}`, name: 'delete_record', args: { id } }] })),
      { content: 'done' },
    ]) },
    defaultProvider: 'mock', agents: [janitor], defaultAgent: 'janitor', tools: [deleteRecord],
    transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
    policy: mandatePolicy({ verifier: verifierFor(credential), ...(usage ? { usage } : {}) }),
    approver,
  });
  await engine.run('clean up');
  return { deleted, asked };
}
```

Run it:

```ts
import { MemoryUsageStore } from '@backendkit-labs/agent-core';
import { cleanup } from './cleanup';

const out = await cleanup(['r1', 'r2', 'r3', 'r4', 'r5'], new MemoryUsageStore());
console.log(`deleted ${out.deleted.length} of 5 (${out.deleted.join(', ')}); a person was asked ${out.asked} times`);
// deleted 3 of 5 (r1, r2, r3); a person was asked 2 times
```

The first three deletions run alone. The fourth goes past the total, so the policy asks a person. The answer is no, and the tool never runs.

## 3. 1,000 EUR a month

The same thing on an amount. `measureOf` tells the policy how much each call uses. `total` and `window` go on the measure, and a per-call `max` can sit next to them. This time the person approves the call that goes past the total. An approved call that ran **counts**, so the total stays honest: what follows asks too.

```ts
import { createBaseEngine, defineTool, mandatePolicy, MemoryUsageStore, selfAssertedIdentities, z, type AgentProfile } from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';
import { signedMandate, verifierFor } from './mandate';

const paid: number[] = [];
const pay = defineTool({
  name: 'pay', description: 'Pay a supplier', destructive: true,
  input: z.object({ amount: z.number(), currency: z.string() }),
  execute: async ({ amount }) => { paid.push(amount); return `paid ${amount}`; },
});
const buyer: AgentProfile = {
  id: 'buyer', name: 'Buyer', icon: '🛒', description: 'Pays suppliers',
  systemPrompt: 'Pay what you are asked to.', allowedTools: ['pay'],
};
let asked = 0;
const approver = {
  ref: { kind: 'human' as const, id: 'cfo' },
  request: async () => {
    asked++;
    return { decision: 'approve' as const, by: { kind: 'human' as const, id: 'cfo' }, at: new Date().toISOString() };
  },
};

const credential = signedMandate('buyer', ['pay'], {
  measures: [{ name: 'amount', unit: 'EUR', max: 600, total: 1000, window: { seconds: 30 * 86_400 } }],
});
const usage = new MemoryUsageStore();
const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(), identity: { userId: 'ana' },
  providers: { mock: scriptedProvider([
    ...[400, 500, 200, 10].map((amount, i) => ({ tool_calls: [{ id: `p${i}`, name: 'pay', args: { amount, currency: 'EUR' } }] })),
    { content: 'done' },
  ]) },
  defaultProvider: 'mock', agents: [buyer], defaultAgent: 'buyer', tools: [pay],
  transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
  policy: mandatePolicy({
    verifier: verifierFor(credential), usage,
    measureOf: { amount: (args) => ({ value: Number(args.amount), unit: String(args.currency) }) },
  }),
  approver,
});
await engine.run('pay the suppliers');
console.log(`paid ${paid.join(' + ')} = ${paid.reduce((a, b) => a + b, 0)} EUR; the CFO was asked ${asked} times`);
// paid 400 + 500 + 200 + 10 = 1110 EUR; the CFO was asked 2 times
```

400 and 500 run alone. 200 would take the month to 1,100, so the CFO is asked, and approves. After that the month is over its total, so the payment of 10 asks too.

Amounts are counted exactly, in millionths: a payment of 0.10 and one of 0.20 fill a total of 0.30.

## 4. Test that the total holds

A test that fails if the total is not enforced. Without a store, a mandate with totals covers nothing: not even the first deletion runs alone, and the test catches it. It uses only `node:assert`, so it works under any runner.

```ts
import assert from 'node:assert/strict';
import { MemoryUsageStore } from '@backendkit-labs/agent-core';
import { cleanup } from './cleanup';

const out = await cleanup(['a', 'b', 'c', 'd'], new MemoryUsageStore());
assert.deepEqual(out.deleted, ['a', 'b', 'c'], 'three deletions run alone');
assert.equal(out.asked, 1, 'the fourth asks a person');

// And without a store the policy refuses to run on trust: every call goes to the person.
const unguarded = await cleanup(['a'], undefined);
assert.deepEqual(unguarded.deleted, [], 'with no store, a mandate with totals covers nothing');
console.log('ok: the total holds');
```

## 5. Share the total between processes

A `MemoryUsageStore` lives as long as its process. When several processes or hosts act under one mandate, give them **one** store, and the total holds for all of them. Calls at the same time, a restart or a second host never pass it together.

```js
// One host, several processes: a file, locked on every change.
import { FileUsageStore } from '@backendkit-labs/agent-core';
const usage = new FileUsageStore('./usage.json');

// Several hosts: SQL or Redis, from @backendkit-labs/agent-usage (no driver dependency: you pass the handle).
import { SqliteUsageStore, PostgresUsageStore, RedisUsageStore } from '@backendkit-labs/agent-usage';
import { mandatePolicy } from '@backendkit-labs/agent-core';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { Redis } from 'ioredis';

const onSqlite = new SqliteUsageStore(new DatabaseSync('./usage.db'));
await onSqlite.migrate();
const onPostgres = new PostgresUsageStore(new pg.Pool({ connectionString: process.env.DATABASE_URL }), { schema: 'governance' });
await onPostgres.migrate();
const onRedis = new RedisUsageStore({ redis: new Redis(process.env.REDIS_URL) });

const policy = mandatePolicy({ verifier, usage: onPostgres });
```

Every store passes the same battery (`usageStoreConformance` in `@backendkit-labs/agent-core/testing`). Use it to test a store of your own.

## What else to know

- **A call reserves what it needs before it runs**, in one atomic step, and that reservation is settled after the call:
  - **counted** if the call ran, or may have;
  - **released** if it never started.

  The same idempotency key is the same reservation, so a retry counts once.
- **A reservation that is never settled keeps counting** (a process that died mid-call). `usage.pending(mandateId)` lists them, and `usage.release(token, { id, reason })` gives one back on purpose, recording who and why.
- **Windows go by minutes.** A use leaves its window one minute after the exact moment at the earliest, never before. In Postgres and Redis the clock is the server's.
- **Totals have a cap:** a value or a total over 8,589,934,592 is refused, because a JavaScript number cannot carry six decimals past that. For measures that grow large (tokens, bytes), issue the total in a larger unit.
- **A cap may not have more than six decimals.** `issueMandate` refuses a `max` or `total` finer than a millionth, since not even an equal call would fit it.

**Go deeper:** [Mandates](../../concepts/mandates/) explains what a mandate is for, and [`@backendkit-labs/agent-usage`](../../packages/usage/) covers the shared stores.
