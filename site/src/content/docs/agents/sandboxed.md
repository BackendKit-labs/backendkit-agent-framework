---
title: Agents that run code
description: Confine what an agent can run - modes, presets, a docker backend, and a policy that fails closed.
---

An agent that runs commands can do whatever the account running it can. `@backendkit-labs/agent-sandbox` puts **one policy** in front of every command: how much of the host it may touch, and whether a person must agree first.

```bash
npm i @backendkit-labs/agent-sandbox
```

## Modes

| Mode | Meaning |
|---|---|
| `read-only` | Nothing can be written, anywhere |
| `workspace-write` | Writes only inside the workspace |
| `danger-full-access` | No confinement |

Each call also has a network setting: `none` (the default for the first two modes) or `allow`.

## Presets

| Preset | Mode | A person must agree to |
|---|---|---|
| `read-only` | `read-only` | nothing (nothing writes) |
| `ask` (default) | `workspace-write` | file writes, commands and other effects |
| `auto-edit` | `workspace-write` | commands and other effects |
| `full` | `danger-full-access` | nothing |

"Other effects" are the tools that may change something outside the workspace: one that is `destructive` (a payment, an email) or does not declare `readOnly: true`, and is neither a file edit (`writeTools`) nor the agent's own state (`ownStateTools`). No workspace confines them, so only `full` lets them run unasked. With no approver given to the engine, a tool that asks is refused.

## It fails closed

The service picks the first backend that can really **enforce** the mode you asked for. If none can, the command does not run.

```ts
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandboxPolicy, createSandboxService, DockerBackend, NoneBackend } from '@backendkit-labs/agent-sandbox';

const dir = mkdtempSync(join(tmpdir(), 'sandbox-'));
const caller = { agentId: 'coder', sessionId: 's1' };
const request = { tool: 'run_command', command: 'echo hi > written.txt', cwd: dir };

// workspace-write, and only the host to run on: the host cannot confine, so nothing runs.
const hostOnly = createSandboxService({ policy: createSandboxPolicy({ preset: 'ask' }), backends: [new NoneBackend()] });
const a = await hostOnly.run(caller, request);
console.log('host only:', a.ok ? 'ran' : a.code);

// docker first, but no daemon answers (here: a docker CLI that does not exist). Still not a run on the host.
const dockerDown = createSandboxService({
  policy: createSandboxPolicy({ preset: 'ask' }),
  backends: [new DockerBackend({ bin: 'docker-not-installed' }), new NoneBackend()],
});
const b = await dockerDown.run(caller, request);
console.log('docker down:', b.ok ? 'ran' : b.code);
if (!b.ok) console.log(b.reason);   // which backend was skipped, and why

console.log('written.txt exists:', existsSync(join(dir, 'written.txt')));
// host only: SANDBOX_UNAVAILABLE
// docker down: SANDBOX_UNAVAILABLE
// written.txt exists: false
```

- **docker** enforces `read-only` and `workspace-write`, never `danger-full-access` (a container is not full access). If the daemon does not answer you get `SANDBOX_UNAVAILABLE`, **not a run on the host**.
- **none** (the host) claims only `danger-full-access` with the network open. Checking that a directory is inside the workspace is not confinement, so it does not pretend to be more.
- A denied call is `SANDBOX_DENIED` (the policy says no, for example a working directory outside the workspace); an unenforceable one is `SANDBOX_UNAVAILABLE`. The service never throws for either.

## With docker

The same request with a daemon running. The workspace is mounted, the rest of the host is not, and the network is off:

```ts
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandboxPolicy, createSandboxService, DockerBackend } from '@backendkit-labs/agent-sandbox';

const dir = mkdtempSync(join(tmpdir(), 'sandbox-'));
writeFileSync(join(dir, 'notes.txt'), 'original');
const caller = { agentId: 'coder', sessionId: 's1' };
const docker = new DockerBackend({ image: 'alpine:3.20' });   // any image with the tools your commands need

const write = createSandboxService({ policy: createSandboxPolicy({ preset: 'ask' }), backends: [docker] });
const w = await write.run(caller, { tool: 'run_command', command: 'echo hi > inside.txt; echo x > /workspace/../outside.txt; wget -q -T 3 -O- http://1.1.1.1 >/dev/null 2>&1 || echo no network', cwd: dir });
console.log(w.ok && w.backend, w.ok && w.result.output.trim());
console.log('inside.txt:', existsSync(join(dir, 'inside.txt')), '| outside.txt:', existsSync(join(dir, '..', 'outside.txt')));

const readOnly = createSandboxService({ policy: createSandboxPolicy({ preset: 'read-only' }), backends: [docker] });
await readOnly.run(caller, { tool: 'run_command', command: 'echo changed > notes.txt', cwd: dir });
console.log('notes.txt:', readFileSync(join(dir, 'notes.txt'), 'utf8'));
// docker sh: can't create /workspace/../outside.txt: Permission denied
//        no network
// inside.txt: true | outside.txt: false
// notes.txt: original
```

The package's own tests run this matrix against a real daemon in CI (writes, escapes, read-only, network, environment, abort), and fail there if no daemon answers.

## In an engine

Give the engine the service as `sandbox`. Every tool reaches it through `ctx.sandbox`, and the engine asks it before each call: in `read-only` a tool with an effect is refused before it runs (a command tool such as `run_command` is not refused: it runs confined by the backend, which cannot write); in `ask` a command needs a person, and with nobody to ask it is refused.

```ts
import { createBaseEngine, defineTool, selfAssertedIdentities, z, type AgentProfile } from '@backendkit-labs/agent-core';
import { createSandboxPolicy, createSandboxService, NoneBackend } from '@backendkit-labs/agent-sandbox';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

let started = 0;
const runTests = defineTool({
  name: 'run_tests',
  description: 'Runs the test suite',
  destructive: true,                           // it runs a command: it has an effect
  input: z.object({}),
  execute: async (_args, ctx) => {
    started++;
    const out = await ctx.sandbox!.run({ agentId: ctx.agentId, sessionId: ctx.sessionId }, { tool: 'run_tests', command: 'npm test', cwd: process.cwd() });
    return out.ok ? out.result.output : `Error: ${out.code}`;
  },
});

const builder: AgentProfile = {
  id: 'builder', name: 'Builder', icon: '🛠️', description: 'Builds and tests',
  systemPrompt: 'Run the tests.', allowedTools: ['run_tests'],
};

const yes = {
  ref: { kind: 'human' as const, id: 'ana' },
  request: async () => ({ decision: 'approve' as const, by: { kind: 'human' as const, id: 'ana' }, at: new Date().toISOString() }),
};

async function attempt(label: string, preset: 'read-only' | 'ask', approver?: typeof yes) {
  started = 0;
  const engine = createBaseEngine({
    agentIdentity: selfAssertedIdentities(),
    identity: { userId: 'me' },
    providers: { mock: scriptedProvider([{ tool_calls: [{ id: 'r', name: 'run_tests', args: {} }] }, { content: 'done' }]) },
    defaultProvider: 'mock', agents: [builder], defaultAgent: 'builder', tools: [runTests],
    transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
    sandbox: createSandboxService({ policy: createSandboxPolicy({ preset }), backends: [new NoneBackend()] }),
    ...(approver ? { approver } : {}),
  });
  const result = await engine.run('run the tests');
  const call = result.toolCalls[0];
  console.log(`${label}: success ${call?.success}, tool started ${started} times, said: ${call?.preview?.slice(0, 60)}`);
}

await attempt('read-only', 'read-only');
await attempt('ask, nobody to ask', 'ask');
await attempt('ask, ana approves', 'ask', yes);
// read-only: success false, tool started 0 times, said: Tool call "run_tests" refused by the sandbox policy (SANDBOX
// ask, nobody to ask: success false, tool started 0 times, said: Tool call "run_tests" refused (SANDBOX_DENIED): needs approv
// ask, ana approves: success true, tool started 1 times, said: Error: SANDBOX_UNAVAILABLE
```

The third case is the one to read twice. Ana approved, so the tool ran; but the only backend is the host, which cannot confine `workspace-write`, so the **command** did not. An approval says a person agreed; it does not make a host able to enforce a mode. Add `new DockerBackend()` before `NoneBackend` and the same call runs in a container.

For a person at a terminal use `consoleApprover()`, and set `approverTimeoutMs` so a question nobody answers ends as a denial instead of a run that waits forever.

## A child is never wider than its parent

An agent that creates another agent cannot hand it more power than it has. `checkNarrower(parent, child)` compares two policies at their *widest* (a rule cannot hide a widening): the child may not exceed the parent's mode or network, and must ask at least as much.

## What it does not confine

Say this out loud before relying on it:

- Tools that start processes **on their own**. Only calls through `ctx.sandbox.run(...)` are confined (`run_command` is). A custom or MCP tool that spawns a process itself is outside.
- `read-only` refuses a tool by what it **declares**, not by what it does: only a tool with `readOnly: true` (and not `destructive`) gets through. A tool that writes but declares `readOnly: true` is believed, so declare it honestly.
- File tools run in the host process, so a backend does not confine them; the service judges the path instead, following symlinks and junctions.

Host processes also start from a scrubbed environment: variables named like `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `CREDENTIAL`, cookies, private values or DSNs are dropped, and so is any variable whose **value** is a connection string with credentials (`postgres://user:pass@host`), whatever it is called. A policy lets chosen names through with `env.allow`.

Reference: the [`agent-sandbox` page](../../packages/sandbox/).
