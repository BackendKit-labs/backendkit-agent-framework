---
title: Hand an audit to a third party
description: From an agent's tool calls to a bundle an auditor checks offline with only your public key - and what a change to it looks like.
---

An auditor, a customer or a regulator asks what your agent did last month. "Here is our log" is not an answer: you could have edited it. This guide goes the whole way: the agent acts, the log is signed and anchored, you export a bundle, the auditor checks it **without trusting you**, and a change to it is caught.

The three scripts share a directory. Run them in order (`npx tsx operator.ts`, then `auditor.ts`, then `tamper.ts`). [Audit](../../concepts/audit/) explains the levels of trust; this is the code.

## 1. The operator: act, sign, anchor, export

The agent pays two invoices. The policy lets the small one through and refuses the large one; **both** calls are evidence.

```ts
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  anchorAuditLog, createBaseEngine, defineTool, ed25519Signer, exportAuditBundle, fileAnchor, HashChainAuditSink,
  selfAssertedIdentities, z, type AgentProfile, type ToolPolicy,
} from '@backendkit-labs/agent-core';
import { scriptedProvider, mockTransport } from '@backendkit-labs/agent-testkit';

// The key that signs checkpoints. In production it lives in your key store; the auditor gets only the public half, by another channel.
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
mkdirSync('auditor', { recursive: true });
writeFileSync('auditor/operator-key.pem', publicKey.export({ type: 'spki', format: 'pem' }).toString());

const audit = new HashChainAuditSink('audit.log', {
  checkpoints: { signer: ed25519Signer(privateKey, 'ops-2026'), path: 'checkpoints.ndjson' },
});

const pay = defineTool({
  name: 'pay_invoice', description: 'Pays an invoice', destructive: true,
  input: z.object({ invoice: z.string(), amount: z.number() }),
  execute: async ({ invoice }) => `paid ${invoice}`,
});
const rules: ToolPolicy = {
  decide: (_who, call) => ((call.args.amount as number) > 1_000 ? { effect: 'deny', reason: 'above 1,000' } : { effect: 'allow' }),
};
const treasurer: AgentProfile = {
  id: 'treasurer', name: 'Treasurer', icon: '💶', description: 'Pays invoices',
  systemPrompt: 'Pay invoices.', allowedTools: ['pay_invoice'],
};

const engine = createBaseEngine({
  agentIdentity: selfAssertedIdentities(),
  identity: { userId: 'carlos' },
  providers: { mock: scriptedProvider([
    { tool_calls: [
      { id: 'a', name: 'pay_invoice', args: { invoice: 'INV-1', amount: 400 } },
      { id: 'b', name: 'pay_invoice', args: { invoice: 'INV-2', amount: 9_000 } },
    ] },
    { content: 'Paid INV-1; INV-2 was refused.' },
  ]) },
  defaultProvider: 'mock', agents: [treasurer], defaultAgent: 'treasurer', tools: [pay],
  transport: mockTransport().transport, workingDir: process.cwd(), iterationMode: 'auto',
  policy: rules,
  audit,
});
await engine.run('Pay the open invoices');

audit.checkpoint();   // sign the head now: before an export, at the end of the day

// The witness lives where the operator cannot write (another host, a WORM volume, a timestamp service). A local folder stands in for it here.
await anchorAuditLog({ log: 'audit.log', anchors: 'anchors.ndjson', anchor: fileAnchor('witness/heads.ndjson') });

const manifest = exportAuditBundle({
  log: 'audit.log', checkpoints: 'checkpoints.ndjson', anchors: 'anchors.ndjson',
  publicKeys: { 'ops-2026': publicKey }, outDir: 'bundle',
});
console.log(`exported ${manifest.entries} entries, ${manifest.checkpoints} checkpoint, ${manifest.anchors} anchor`);
// exported 2 entries, 1 checkpoint, 1 anchor
```

What goes to the auditor: the `bundle/` folder. What goes **separately**: the public key, and access to the witness. A key that travels inside the bundle proves only that the bundle agrees with itself.

## 2. The auditor: check it without trusting the operator

The auditor uses the key they received apart, and **their own** reading of the witness, never a path the bundle names.

```ts
import { readFileSync } from 'node:fs';
import { fileAnchor, verifyAuditBundleAnchored } from '@backendkit-labs/agent-core';

const result = await verifyAuditBundleAnchored('bundle', {
  trustedKeys: { 'ops-2026': readFileSync('auditor/operator-key.pem', 'utf8') },
  anchors: [fileAnchor('witness/heads.ndjson')],
});
if (!result.ok) throw new Error(`rejected: ${result.reason}`);
// `ok` means the bundle agrees with itself and with what signs it, not that something signs it all. Demand that checkpoints and the witness cover every entry.
if (result.signedUpTo < result.entries || result.anchoredUpTo < result.entries) {
  throw new Error(`rejected: of ${result.entries} entries, ${result.signedUpTo} signed and ${result.anchoredUpTo} anchored`);
}
console.log(`ok: ${result.entries} entries, signed up to ${result.signedUpTo}, anchored up to ${result.anchoredUpTo}, keys from the ${result.keySource}`);

for (const line of readFileSync('bundle/audit.ndjson', 'utf8').trim().split('\n')) {
  const { seq, event } = JSON.parse(line);
  console.log(`#${seq} ${event.principal.agentId} for ${event.principal.userId}: ${event.tool} ${event.decision}${event.reason ? ` (${event.reason})` : ''}`);
}
// ok: 2 entries, signed up to 2, anchored up to 2, keys from the verifier
// #1 treasurer for carlos: pay_invoice allow
// #2 treasurer for carlos: pay_invoice deny (above 1,000)
```

Each event says who acted, for whom, which tool, what was decided and why. The arguments are there only as a hash (`argsHash`): the log holds no amounts, no names.

## 3. A change is caught

Someone with the bundle rewrites the refusal as an approval. First naively; then recomputing every hash of the chain so it agrees with itself again; then, as well, removing the checkpoints and anchors that hold the old head:

```ts
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { canonicalJson, fileAnchor, verifyAuditBundleAnchored } from '@backendkit-labs/agent-core';

const options = {
  trustedKeys: { 'ops-2026': readFileSync('auditor/operator-key.pem', 'utf8') },
  anchors: [fileAnchor('witness/heads.ndjson')],
};

// The auditor's rule from step 2: consistent, and every entry signed and anchored.
async function verdict(dir: string): Promise<string> {
  const result = await verifyAuditBundleAnchored(dir, options);
  if (!result.ok) return `rejected: ${result.reason}`;
  if (result.signedUpTo < result.entries || result.anchoredUpTo < result.entries) {
    return `rejected: of ${result.entries} entries, ${result.signedUpTo} signed and ${result.anchoredUpTo} anchored`;
  }
  return 'accepted';
}

function forge(dir: string, rehash: boolean, strip = false) {
  cpSync('bundle', dir, { recursive: true });
  let prevHash = '';
  const lines = readFileSync(`${dir}/audit.ndjson`, 'utf8').trim().split('\n').map((line, i) => {
    const entry = JSON.parse(line);
    if (entry.event.decision === 'deny') { entry.event.decision = 'allow'; delete entry.event.reason; }
    if (rehash) {
      if (i > 0) entry.prevHash = prevHash;
      entry.hash = createHash('sha256').update(`${entry.seq}\n${entry.prevHash}\n${canonicalJson(entry.event)}`).digest('hex');
      prevHash = entry.hash;
    }
    return JSON.stringify(entry);
  });
  writeFileSync(`${dir}/audit.ndjson`, lines.join('\n') + '\n');
  if (strip) {
    writeFileSync(`${dir}/checkpoints.ndjson`, '');
    rmSync(`${dir}/anchors.ndjson`, { force: true });
  }
}

forge('bundle-edited', false);
forge('bundle-rehashed', true);
forge('bundle-stripped', true, true);
for (const dir of ['bundle-edited', 'bundle-rehashed', 'bundle-stripped']) console.log(`${dir}: ${await verdict(dir)}`);
// bundle-edited: rejected: the log is not intact at entry 2: hash does not match the content (the entry was modified)
// bundle-rehashed: rejected: checkpoint 1 signs a head that is not the hash of entry 2 (the log differs from what was signed)
// bundle-stripped: rejected: of 2 entries, 0 signed and 0 anchored
```

The first edit breaks the chain. The second makes the chain consistent again, and is caught because the signed checkpoint and the witness hold the old head. The third removes what holds the old head, and the bundle is then consistent: `verifyAuditBundleAnchored` answers `ok: true`, with `signedUpTo: 0`, `anchoredUpTo: 0` and a warning. It is caught only because the auditor demands that signatures and the witness cover every entry. **Check those numbers, not only `ok`.**

With that rule, only someone with **both** the signing key and write access to the witness could rewrite the past, which is why the witness has to live out of the operator's reach.

## What the auditor still cannot know

- **What happened after the last checkpoint and anchor.** The result reports it (`unsignedTail`, entries after `anchoredUpTo`). Checkpoint and anchor before every export.
- **That the operator recorded everything.** The log proves what is in it was not changed; a tool that bypassed the engine wrote nothing. Run every tool through the engine, a flow step or a served tool, which all write the same event.
- **What the arguments were.** Only their hash. To check that an event is about a given invoice, the auditor needs the arguments from another source and hashes them.
