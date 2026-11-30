/**
 * Issues a mandate in the profile the default verifier reads. For tests and demos, and for an operator who empowers its own agents
 * with its own key. A mandate issued by someone else (a company's identity system, a wallet) comes from them, not from here.
 */
import { createPublicKey, type KeyObject, randomUUID } from 'node:crypto';
import type { Mandate } from '@backendkit-labs/agent-core';
import { signJws, type JwsAlgorithm, type KeyInput } from './jws';
import { MANDATE_VCT, MANDATE_VCT_V2, MANDATE_VCT_V3 } from './verifier';

export interface IssueMandateOptions {
    privateKey: KeyInput;
    /** `EdDSA` for an Ed25519 key, `ES256` for a P-256 key. */
    alg: JwsAlgorithm;
    kid?: string;
    issuer: string;
    /** Who empowers. */
    subject: string;
    /** The id. Default: a random one. */
    id?: string;
    agent?: string;
    /** The digital identity (SPEC-0044) of the agent it is issued to: the mandate only covers the agent whose identity is this one. */
    agentIdentity?: string;
    /**
     * The public key of the agent (Ed25519): ties the credential to it (`cnf`). The credential is then good only in the hands of whoever can sign with
     * the matching key, and the verifier asks the agent to prove it. Absent: a bearer credential.
     */
    holderKey?: KeyObject | string;
    actions: string[];
    resources?: string[];
    limits?: Mandate['limits'];
    /** Seconds since the epoch. Default: now. */
    notBefore?: number;
    /** Seconds since the epoch. Required: a mandate has an end. */
    expiresAt: number;
    /**
     * The credential type. Default: the first profile; the second when the limits carry `measures`; the third when they carry a total (a measure
     * with `total` or `window`, or `uses`, SPEC-0047). What a profile cannot carry is never put in it: a verifier that does not know it would drop
     * it. Asking for a profile that cannot carry the limits is an error.
     */
    vct?: string;
}

/** The public key as a JWK, from a public or a private key (a private one gives its public half). */
function publicJwk(key: KeyObject | string) {
    const pub = typeof key !== 'string' && key.type === 'public' ? key : createPublicKey(key);
    return pub.export({ format: 'jwk' });
}

/** How many decimals the written form of a number has: `String(1e-7)` is "1e-7", seven. */
function decimalsOf(value: number): number {
    const [mantissa, exp = '0'] = String(value).toLowerCase().split('e');
    const fraction = (mantissa!.split('.')[1] ?? '').replace(/0+$/, '');
    return Math.max(0, fraction.length - Number(exp));
}

export function issueMandate(o: IssueMandateOptions): string {
    const hasMeasures = (o.limits?.measures?.length ?? 0) > 0;
    const hasTotals = o.limits?.uses !== undefined || (o.limits?.measures ?? []).some(m => m.total !== undefined || m.window !== undefined);
    if (hasMeasures && o.vct === MANDATE_VCT) throw new Error(`issueMandate: measures need the profile "${MANDATE_VCT_V2}"`);
    if (hasTotals && o.vct !== undefined && o.vct !== MANDATE_VCT_V3) throw new Error(`issueMandate: totals (total, window, uses) need the profile "${MANDATE_VCT_V3}"`);
    // A usage store counts measures in whole millionths, exactly up to 2^33 = 8589934592 (agent-core MAX_MEASURE; kept here so this package still
    // works with a core that does not export it). A larger total would make every call of the mandate fail: refused here, at issue.
    const MAX_TOTAL = 2 ** 33;
    for (const m of o.limits?.measures ?? []) {
        if (typeof m.total === 'number' && m.total > MAX_TOTAL) throw new Error(`issueMandate: the total of "${m.name}" has to be at most ${MAX_TOTAL}, the largest a usage store counts exactly`);
    }
    // Measures count in millionths (agent-core): a cap finer than that counts down and a value up, so not even an equal call would fit it.
    const caps: Array<[string, unknown]> = [];
    for (const m of o.limits?.measures ?? []) caps.push([m.name, m.max], [m.name, m.total]);
    caps.push(['amount', (o.limits as { amount?: { max?: unknown } } | undefined)?.amount?.max]);
    for (const [name, cap] of caps) {
        if (typeof cap === 'number' && Number.isFinite(cap) && decimalsOf(cap) > 6) {
            throw new Error(`issueMandate: the cap of "${name}" (${cap}) has more than six decimals; measures count in millionths`);
        }
    }
    // With totals the id is what a usage store keeps the mandate under: refused here, at issue, rather than as a deny at every call.
    if (hasTotals && o.id !== undefined && (o.id.includes('\u0000') || Buffer.byteLength(o.id, 'utf8') > 512)) {
        throw new Error('issueMandate: with totals the id has to be at most 512 bytes in UTF-8 and without NUL, as the usage stores keep it');
    }
    const payload: Record<string, unknown> = {
        iss: o.issuer,
        sub: o.subject,
        jti: o.id ?? `mandate-${randomUUID()}`,   // unique and unguessable (audit B-17)
        iat: Math.floor(Date.now() / 1000),
        nbf: o.notBefore ?? Math.floor(Date.now() / 1000),
        exp: o.expiresAt,
        ...(o.holderKey !== undefined ? { cnf: { jwk: publicJwk(o.holderKey) } } : {}),
        vct: o.vct ?? (hasTotals ? MANDATE_VCT_V3 : hasMeasures ? MANDATE_VCT_V2 : MANDATE_VCT),
        mandate: {
            ...(o.agent !== undefined ? { agent: o.agent } : {}),
            ...(o.agentIdentity !== undefined ? { agentIdentity: o.agentIdentity } : {}),
            actions: o.actions,
            ...(o.resources !== undefined ? { resources: o.resources } : {}),
            ...(o.limits !== undefined ? { limits: o.limits } : {}),
        },
    };
    return signJws(o.privateKey, { alg: o.alg, typ: 'dc+sd-jwt', ...(o.kid !== undefined ? { kid: o.kid } : {}) }, payload);
}
