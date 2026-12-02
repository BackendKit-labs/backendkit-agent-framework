/**
 * `ok` from a bundle check means the whole log is covered (agent-core 0.51): every entry under a valid signature, and with
 * `verifyAuditBundleAnchored` every entry under a verified anchor. Before, a bundle stripped of its checkpoints and anchors (a log
 * rewritten and rehashed by someone with neither the key nor the witness) came back `ok: true` with `signedUpTo: 0` and a warning.
 * `allowPartial: true` accepts a bundle that is consistent but not fully covered (a log still being written), as before.
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HashChainAuditSink } from '../audit';
import { ed25519Signer } from '../audit-checkpoint';
import { anchorAuditLog, fileAnchor } from '../audit-anchor';
import { exportAuditBundle, verifyAuditBundle, verifyAuditBundleAnchored } from '../audit-bundle';
import type { AuditEvent } from '../types';

const event = (n: number): AuditEvent => ({
    at: `2026-11-21T10:00:0${n % 10}.000Z`, principal: { agentId: 'main', sessionId: 's', chain: ['main'] },
    tool: `tool-${n}`, argsHash: 'a'.repeat(64), decision: 'allow', outcome: 'ok', durationMs: 1,
} as AuditEvent);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'audit-strict-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A log of `n` entries, signed up to `signed` (0: never), anchored up to `anchorAt` (0: never; true: the last entry). */
async function bundle(n: number, signed: number, anchor: boolean | number) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const log = join(dir, 'audit.ndjson'), cps = join(dir, 'checkpoints.ndjson'), anchors = join(dir, 'anchors.ndjson');
    const witness = join(dir, 'witness', 'heads.ndjson');
    const sink = new HashChainAuditSink(log, { checkpoints: { signer: ed25519Signer(privateKey, 'k1'), path: cps } });
    const anchorAt = anchor === true ? n : anchor === false ? 0 : anchor;
    writeFileSync(anchors, '');
    for (let i = 1; i <= n; i++) {
        sink.write(event(i));
        if (i === signed) sink.checkpoint();
        if (i === anchorAt) await anchorAuditLog({ log, anchors, anchor: fileAnchor(witness) });
    }
    const out = join(dir, 'bundle');
    exportAuditBundle({ log, checkpoints: cps, anchors, publicKeys: { k1: publicKey }, outDir: out });
    return { out, trustedKeys: { k1: publicKey }, anchors: [fileAnchor(witness)] };
}

describe('verifyAuditBundle: ok means every entry is signed', () => {
    it('a fully signed bundle is ok', async () => {
        const b = await bundle(3, 3, false);
        expect(verifyAuditBundle(b.out, { trustedKeys: b.trustedKeys })).toMatchObject({ ok: true, entries: 3, signedUpTo: 3, unsignedTail: 0 });
    });

    it('a bundle with no checkpoints is not ok', async () => {
        const b = await bundle(3, 0, false);
        const r = verifyAuditBundle(b.out, { trustedKeys: b.trustedKeys });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toBe('3 of 3 entries are not covered by any signature: sign a checkpoint before exporting, or pass allowPartial: true');
    });

    it('a bundle with an unsigned tail is not ok', async () => {
        const b = await bundle(4, 2, false);
        const r = verifyAuditBundle(b.out, { trustedKeys: b.trustedKeys });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toContain('2 of 4 entries are not covered by any signature');
    });

    it('allowPartial accepts it, and still reports how much is covered', async () => {
        const b = await bundle(4, 2, false);
        expect(verifyAuditBundle(b.out, { trustedKeys: b.trustedKeys, allowPartial: true })).toMatchObject({ ok: true, signedUpTo: 2, unsignedTail: 2 });
    });
});

describe('signing the head before every export is safe', () => {
    const setup = (every?: number) => {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const log = join(dir, 'audit.ndjson'), cps = join(dir, 'checkpoints.ndjson');
        const open = () => new HashChainAuditSink(log, { checkpoints: { signer: ed25519Signer(privateKey, 'k1'), path: cps, ...(every ? { every } : {}) } });
        const exportAndVerify = (name: string) => {
            const out = join(dir, name);
            exportAuditBundle({ log, checkpoints: cps, publicKeys: { k1: publicKey }, outDir: out });
            return verifyAuditBundle(out, { trustedKeys: { k1: publicKey } });
        };
        return { open, exportAndVerify, cps };
    };

    it('two exports with nothing written in between: both ok, one checkpoint', () => {
        const s = setup();
        const sink = s.open();
        for (let i = 1; i <= 3; i++) sink.write(event(i));
        s.open().checkpoint();
        expect(s.exportAndVerify('b1')).toMatchObject({ ok: true, signedUpTo: 3, checkpoints: 1 });
        s.open().checkpoint();
        expect(s.exportAndVerify('b2')).toMatchObject({ ok: true, signedUpTo: 3, checkpoints: 1 });
        sink.write(event(4));
        s.open().checkpoint();
        expect(s.exportAndVerify('b3')).toMatchObject({ ok: true, signedUpTo: 4, checkpoints: 2 });
    });

    it('an export right after the automatic checkpoint: ok, no second checkpoint', () => {
        const s = setup(3);
        const sink = s.open();
        for (let i = 1; i <= 3; i++) sink.write(event(i));   // `every: 3` signs entry 3
        expect(sink.checkpoint()).toMatchObject({ seq: 3 });
        s.open().checkpoint();
        expect(s.exportAndVerify('b')).toMatchObject({ ok: true, signedUpTo: 3, checkpoints: 1 });
    });

    it('two asynchronous signs of the same head at once write one checkpoint', async () => {
        const { privateKey } = generateKeyPairSync('ed25519');
        const inner = ed25519Signer(privateKey, 'k1');
        const slow = { kid: 'k1', sign: (m: string | Uint8Array) => new Promise<string>(r => setTimeout(() => r(inner.sign(m as never) as string), 20)) };
        const cps = join(dir, 'checkpoints.ndjson');
        const sink = new HashChainAuditSink(join(dir, 'audit.ndjson'), { checkpoints: { signer: slow as never, path: cps } });
        sink.write(event(1));
        const [a, b] = await Promise.all([sink.checkpointAsync(), sink.checkpointAsync()]);
        expect(readFileSync(cps, 'utf8').trim().split('\n')).toHaveLength(1);
        expect(a!.sig).toBe(b!.sig);
    });

    it('a file that already repeats a checkpoint (written by agent-core 0.50) still verifies', () => {
        const s = setup();
        const sink = s.open();
        for (let i = 1; i <= 3; i++) sink.write(event(i));
        sink.checkpoint();
        const line = readFileSync(s.cps, 'utf8');
        writeFileSync(s.cps, line + line);   // the same head signed twice, as 0.50 did
        expect(s.exportAndVerify('b')).toMatchObject({ ok: true, signedUpTo: 3, checkpoints: 2 });
    });
});

describe('verifyAuditBundleAnchored: ok means every entry is signed and anchored', () => {
    it('signed and anchored to the end is ok', async () => {
        const b = await bundle(3, 3, true);
        expect(await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors })).toMatchObject({ ok: true, anchored: true, anchoredUpTo: 3 });
    });

    it('signed but not anchored is not ok', async () => {
        const b = await bundle(3, 3, false);
        const r = await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.reason).toBe('3 of 3 entries are not covered by a verified anchor: anchor the log before exporting, or pass allowPartial: true');
    });

    it('a bundle stripped of its checkpoints and anchors is not ok', async () => {
        const b = await bundle(3, 0, false);
        const r = await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors });
        expect(r.ok).toBe(false);
    });

    it('allowPartial reaches the signature check too: signed up to the middle, anchored to the end', async () => {
        const b = await bundle(4, 2, true);
        const strict = await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors });
        expect(strict.ok).toBe(false);
        if (!strict.ok) expect(strict.reason).toContain('2 of 4 entries are not covered by any signature');
        expect(await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors, allowPartial: true })).toMatchObject({ ok: true, signedUpTo: 2, anchoredUpTo: 4 });
    });

    it('anchored only up to the middle is not ok; allowPartial accepts it', async () => {
        const b = await bundle(4, 4, 2);
        const strict = await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors });
        expect(strict.ok).toBe(false);
        if (!strict.ok) expect(strict.reason).toContain('2 of 4 entries are not covered by a verified anchor');
        expect(await verifyAuditBundleAnchored(b.out, { trustedKeys: b.trustedKeys, anchors: b.anchors, allowPartial: true })).toMatchObject({ ok: true, signedUpTo: 4, anchoredUpTo: 2 });
    });
});
