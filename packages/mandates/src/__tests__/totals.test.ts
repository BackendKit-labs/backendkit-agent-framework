/**
 * SPEC-0047 F3: the third profile of the credential carries totals: `total` and `window` on a measure, and `limits.uses`. A total is never
 * accepted and dropped: the older profiles refuse it, a verifier that only knows them refuses a credential of the third, and anything it does
 * not understand in a total is refused. Then, with a real engine and a usage store, the total holds.
 */
import { generateKeyPairSync } from 'node:crypto';
import { createBaseEngine, mandatePolicy, MemoryAuditSink, MemoryUsageStore, type AgentProfile, type ToolDefinition } from '@backendkit-labs/agent-core';
import { checkPowers, issueMandate, jwtMandateVerifier, MANDATE_VCT, MANDATE_VCT_V2, MANDATE_VCT_V3, signJws } from '../index';

const issuer = generateKeyPairSync('ed25519');
const nowS = Math.floor(Date.now() / 1000);
const request = { principal: { agentId: 'buyer', sessionId: 's', chain: ['buyer'], userId: 'carlos' }, call: { tool: { name: 'pay' } as never, args: {} } };
const credential = (limits: Record<string, unknown>, over: Record<string, unknown> = {}) => issueMandate({
    privateKey: issuer.privateKey, alg: 'EdDSA', issuer: 'did:example:bank', subject: 'carlos', agent: 'buyer', actions: ['pay'],
    limits: limits as never, notBefore: nowS - 60, expiresAt: nowS + 3600, ...over,
});
const verifier = (c: string, extra = {}) => jwtMandateVerifier({ trustedIssuers: { 'did:example:bank': issuer.publicKey }, credentialFor: () => c, ...extra });
const reason = async (c: string, extra = {}) => { const r = await verifier(c, extra).verify(request); return r.ok ? 'OK' : r.reason; };
const handmade = (vct: string, mandate: unknown) => signJws(issuer.privateKey, { alg: 'EdDSA', typ: 'dc+sd-jwt' }, { iss: 'did:example:bank', sub: 'carlos', jti: `x-${Math.random()}`, exp: nowS + 60, vct, mandate });
const vctOf = (c: string) => (JSON.parse(Buffer.from(c.split('.')[1]!, 'base64url').toString('utf8')) as { vct: string }).vct;

describe('the issuer: totals travel in the third profile', () => {
    it('picks the third when a measure has a total or a window, or there are uses; the second for measures only; the first otherwise', () => {
        expect(vctOf(credential({ uses: { total: 2 } }))).toBe(MANDATE_VCT_V3);
        expect(vctOf(credential({ measures: [{ name: 'amount', total: 100, unit: 'EUR' }] }))).toBe(MANDATE_VCT_V3);
        expect(vctOf(credential({ measures: [{ name: 'rows', max: 5 }] }))).toBe(MANDATE_VCT_V2);
        expect(vctOf(credential({ amount: { max: 10, currency: 'EUR' } }))).toBe(MANDATE_VCT);
    });
    it('refuses, when there are totals, an id the usage stores could not keep (over 512 bytes, or with a NUL); 512 bytes are issued', () => {
        expect(() => credential({ uses: { total: 2 } }, { id: 'é'.repeat(257) })).toThrow(/id .* at most 512 bytes/);
        expect(() => credential({ uses: { total: 2 } }, { id: 'm\u0000x' })).toThrow(/id .* NUL/);
        expect(vctOf(credential({ uses: { total: 2 } }, { id: 'x'.repeat(512) }))).toBe(MANDATE_VCT_V3);
        expect(() => credential({ amount: { max: 10, currency: 'EUR' } }, { id: 'é'.repeat(257) })).not.toThrow();   // without totals nothing stores it
    });

    it('refuses a total over the largest a usage store counts exactly (8589934592), so it fails at issue and not at every call', () => {
        expect(() => credential({ measures: [{ name: 'tokens', total: 8_589_934_592.5 }] })).toThrow(/at most 8589934592/);
        expect(() => credential({ measures: [{ name: 'tokens', total: 1e10 }] })).toThrow(/total of "tokens" .* at most 8589934592/);
        expect(vctOf(credential({ uses: { total: 1e10 } }))).toBe(MANDATE_VCT_V3);   // uses are a count, not millionths
        expect(vctOf(credential({ measures: [{ name: 'tokens', total: 8_589_934_592 }] }))).toBe(MANDATE_VCT_V3);
        expect(() => credential({ measures: [{ name: 'tokens', max: 1e12 }] })).not.toThrow();   // a cap of one call is not kept by any store
    });

    it('refuses a cap (max or total) with more than six decimals: measures count in millionths, so even an equal call would not fit', () => {
        expect(() => credential({ measures: [{ name: 'amount', total: 0.0000001 }] })).toThrow(/"amount" .* six decimals/);
        expect(() => credential({ measures: [{ name: 'amount', max: 1.1234567 }] })).toThrow(/"amount" .* six decimals/);
        expect(() => credential({ measures: [{ name: 'amount', max: 300000000.0000004 }] })).toThrow(/six decimals/);
        expect(() => credential({ amount: { max: 0.0000005, currency: 'EUR' } })).toThrow(/six decimals/);
        expect(() => credential({ measures: [{ name: 'amount', max: 1.123456, total: 0.000001 }] })).not.toThrow();
        expect(() => credential({ measures: [{ name: 'tokens', max: 1e303 }] })).not.toThrow();
    });

    it('refuses to put totals in an older profile', () => {
        expect(() => credential({ uses: { total: 2 } }, { vct: MANDATE_VCT_V2 })).toThrow(/totals .* need the profile "urn:backendkit:mandate:3"/);
        expect(() => credential({ measures: [{ name: 'amount', total: 1 }] }, { vct: MANDATE_VCT })).toThrow();
    });
});

describe('the verifier reads the totals of the third profile', () => {
    it('gives the uses and the measures with their totals and windows in the mandate', async () => {
        const c = credential({ uses: { total: 50, window: { seconds: 86400 } }, measures: [{ name: 'amount', max: 1000, total: 5000, unit: 'EUR' }, { name: 'rows', total: 300, window: { seconds: 3600 } }] });
        const r = await verifier(c).verify(request);
        expect(r).toMatchObject({ ok: true, mandate: { limits: {
            uses: { total: 50, window: { seconds: 86400 } },
            measures: [{ name: 'amount', max: 1000, total: 5000, unit: 'EUR' }, { name: 'rows', total: 300, window: { seconds: 3600 } }],
        } } });
    });

    it('older profiles refuse a total instead of dropping it, and say which profile it needs', async () => {
        expect(await reason(handmade(MANDATE_VCT_V2, { actions: ['pay'], limits: { measures: [{ name: 'amount', max: 5, total: 100 }] } }))).toMatch(/restriction this verifier cannot enforce.*total/);
        expect(await reason(handmade(MANDATE_VCT_V2, { actions: ['pay'], limits: { uses: { total: 2 } } }))).toMatch(/totals need "urn:backendkit:mandate:3"/);
        expect(await reason(handmade(MANDATE_VCT, { actions: ['pay'], limits: { uses: { total: 2 } } }))).toMatch(/totals need "urn:backendkit:mandate:3"/);
    });

    it('a verifier that only knows the first two profiles refuses a credential of the third', async () => {
        expect(await reason(credential({ uses: { total: 2 } }), { vct: [MANDATE_VCT, MANDATE_VCT_V2] })).toMatch(/is not a "urn:backendkit:mandate:1" or "urn:backendkit:mandate:2" credential/);
    });

    it('refuses what it does not understand in a total', async () => {
        const bad = (limits: unknown) => reason(handmade(MANDATE_VCT_V3, { actions: ['pay'], limits }));
        expect(await bad({ measures: [{ name: 'amount', window: { seconds: 60 } }] })).toMatch(/no cap|window needs a total/);
        expect(await bad({ measures: [{ name: 'amount', max: 5, window: { seconds: 60 } }] })).toMatch(/a window needs a total/);
        expect(await bad({ measures: [{ name: 'amount', total: 5, window: { seconds: 60, calendar: 'month' } }] })).toMatch(/restriction this verifier cannot enforce.*calendar/);
        expect(await bad({ measures: [{ name: 'amount', total: -1 }] })).toMatch(/total of "amount".*not a valid number/);
        expect(await bad({ measures: [{ name: 'amount' }] })).toMatch(/no cap/);
        expect(await bad({ uses: { total: 2, per: 'day' } })).toMatch(/restriction this verifier cannot enforce.*per/);
        expect(await bad({ uses: { total: 'many' } })).toMatch(/total of uses/);
        expect(await bad({ uses: { total: 2, window: { seconds: 0 } } })).toMatch(/positive number of seconds/);
    });
});

describe('the adapter kit: a power may carry totals and uses, and they are checked', () => {
    it('accepts valid ones and refuses the rest with the action named', () => {
        expect(checkPowers([{ power: { action: 'pay', measures: [{ name: 'amount', total: 100, unit: 'EUR' }], uses: { total: 3 } }, extraKeys: [] }])).toMatchObject({ ok: true });
        expect(checkPowers([{ power: { action: 'pay', uses: { total: 3, per: 'day' } }, extraKeys: [] }])).toMatchObject({ ok: false, reason: expect.stringContaining('the uses of "pay"') });
        expect(checkPowers([{ power: { action: 'pay', measures: [{ name: 'amount', max: 1, window: { seconds: 5 } }] }, extraKeys: [] }])).toMatchObject({ ok: false });
    });
});

describe('with an engine and a usage store: the total of a signed credential holds', () => {
    const agent: AgentProfile = { id: 'buyer', name: 'Buyer', icon: 'b', description: 'x', systemPrompt: 'Pay.', allowedTools: ['pay'] };
    async function pay(cred: string, usage: MemoryUsageStore, amounts: number[]) {
        const ran: number[] = [];
        const tool = { name: 'pay', description: 'pay', parameters: {}, destructive: true, execute: async (a: { amount: number }) => { ran.push(a.amount); return 'paid'; } } as unknown as ToolDefinition;
        const audit = new MemoryAuditSink();
        const turns = [...amounts.map((amount, i) => ({ tool_calls: [{ id: `c${i}`, name: 'pay', args: { amount, i } }] })), { content: 'done' }];
        let i = 0;
        const provider = { chat: async (_m: unknown, _t: unknown, cb: any) => {
            const turn = turns[Math.min(i++, turns.length - 1)] as any;
            if (turn.tool_calls) { for (const t of turn.tool_calls) cb.onToolCall?.(t.name, JSON.stringify(t.args), t.id); cb.onDone({ role: 'assistant', content: null, tool_calls: turn.tool_calls.map((t: any) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) }); }
            else { cb.onChunk?.(turn.content); cb.onDone({ role: 'assistant', content: turn.content }); }
        } };
        const engine = createBaseEngine({
            requireAgentIdentity: false, providers: { mock: provider as never }, defaultProvider: 'mock', agents: [agent], defaultAgent: 'buyer', tools: [tool],
            transport: { emit: () => undefined } as never, workingDir: process.cwd(), iterationMode: 'auto', audit, identity: { userId: 'carlos' },
            policy: mandatePolicy({ verifier: verifier(cred), measureOf: { amount: (a) => ({ value: Number(a.amount), unit: 'EUR' }) }, usage }),
        } as never);
        await engine.run('pay');
        return { ran, refused: audit.events.filter(e => e.tool === 'pay' && e.decision !== 'allow').map(e => e.reason) };
    }

    it('uses total 2 and amount total 100: 40 and 40 run, the third does not', async () => {
        const usage = new MemoryUsageStore();
        const out = await pay(credential({ uses: { total: 2 }, measures: [{ name: 'amount', total: 100, unit: 'EUR' }] }), usage, [40, 40, 40]);
        expect(out.ran).toEqual([40, 40]);
        expect(out.refused[0]).toMatch(/in total/);
    });
});
