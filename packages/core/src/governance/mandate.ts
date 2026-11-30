/**
 * Mandates (SPEC-0043): a power of representation an agent acts under. It says, signed by someone with authority, who the agent
 * works for, what it may do, on what and up to how much. The framework does not read any credential format: a
 * {@link MandateVerifier} (yours, a package's, Steward's) turns a credential into a {@link Mandate}, and
 * {@link mandatePolicy} decides, with the facts of the call, whether the mandate covers it.
 *
 * Everything fails closed: no verifier answer, a verifier that throws, a mandate that is expired, not yet valid, for another person
 * or another agent, or one that limits something this policy cannot measure, is not a permission.
 *
 * It does not authenticate anyone: `principal.userId` is what the application says. The mandate says what the agent may do on behalf
 * of that person; that the person is who they claim to be is for whoever issued the credential.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { ToolDefinition } from '../types';
import { defaultToolPolicy } from './policy';
import type { ApproverKind, AuditMandate, PolicyDecision, Principal, SettleHook, ToolCall, ToolPolicy } from './types';
import type { UsageReservationRequest, UsageStore } from './usage';
import { millionthsExact } from './usage';

/** What an agent is empowered to do, in terms that do not depend on the format of the credential. */
export interface Mandate {
    /** Unique id of the mandate (the credential's id). */
    id: string;
    /** Who issued it: the party with authority to empower. The verifier decided it is one to trust. */
    issuer: string;
    /** The person or entity that empowers: on whose behalf the agent acts. */
    subject: string;
    /** The agent it is for. Absent: any agent of the holder. */
    agent?: string;
    /** The tools (by name) it covers. `'*'` covers every tool. */
    actions: string[];
    /** What it may be done on (ids, paths, accounts). Absent: no limit on that. Needs `resourceOf` in the policy. */
    resources?: string[];
    /** Hard limits. Each one needs the matching extractor in the policy, or the call is out of scope. */
    limits?: {
        /**
         * The same as the measure `{ name: 'amount', max, unit: currency }`, and checked as one. Kept because credentials of the first profile
         * and external formats carry it.
         * @deprecated Write `measures: [{ name: 'amount', max, unit: 'EUR' }]`. A mandate with both is ambiguous and covers nothing.
         */
        amount?: { max: number; currency?: string };
        /**
         * The quantities of a call the mandate caps: a `max` per operation (SPEC-0045) and, from profile 3, a `total` over many calls with an
         * optional sliding `window` (SPEC-0047, kept in the policy's `usage` store): the rows a call
         * deletes, the recipients it writes to, the size of what it publishes, the amount it spends (`amount`, with the currency as `unit`).
         * The policy says how to measure each one (`measureOf`); the framework knows no magnitude. A measure the policy cannot read leaves the
         * call outside the mandate.
         */
        measures?: MandateMeasure[];
        /**
         * How many times the mandate may be used in total (SPEC-0047 D3): each call it covers is one use. Not a measure: nothing of the call is read.
         * With `window`, over any period of that many seconds; without it, over the whole life of the mandate. Needs a `usage` store in the policy.
         */
        uses?: { total: number; window?: { seconds: number } };
    };
    /** ISO times. Absent `validUntil`: no expiry (the verifier may have decided otherwise). */
    validFrom?: string;
    validUntil?: string;
    /**
     * The digital identity of the agent this mandate was issued to (SPEC-0044 F3). When set, the mandate only covers the agent whose identity,
     * as its provider resolved it, is this one: a credential for another agent is no power here.
     */
    agentIdentity?: string;
    /**
     * Whether the verifier checked that the agent holds the key the credential is tied to (`proven`), or the credential is a bearer one (`none`,
     * the default when absent). Set by the verifier, after calling `request.prove`.
     */
    holderBinding?: 'proven' | 'none';
    /** The original credential, kept so a third party can compare it with the audit trail. Never logged: only its hash. */
    evidence?: string;
}

/** What the verifier is given: the call and who is making it. */
export interface MandateRequest {
    principal: Principal;
    call: ToolCall;
    /**
     * Proof of possession (SPEC-0044 F3): signs `challenge` with the key of the agent's digital identity. A verifier that finds a credential tied to a
     * key builds a challenge for THIS verification (verifier, nonce, credential) and asks the agent to sign it; it then checks the signature with the
     * key of the credential. Present only when `mandatePolicy` was given the identity provider.
     */
    prove?: (challenge: Uint8Array) => Promise<{ kid: string; signature: string }>;
}

export type MandateVerification = { ok: true; mandate: Mandate } | { ok: false; reason: string };

/**
 * Turns whatever credential the application holds for this agent into a verified {@link Mandate}: signature, trusted issuer,
 * validity and revocation are its job. Asynchronous: it may go to a network.
 */
export interface MandateVerifier {
    verify(request: MandateRequest): Promise<MandateVerification>;
}

export interface MandatePolicyOptions {
    verifier: MandateVerifier;
    /**
     * The amount a call spends, read from its arguments: the same as `measureOf.amount` with the currency as unit.
     * @deprecated Use `measureOf: { amount: (args) => ({ value, unit: currency }) }`. Giving both is refused.
     */
    amountOf?: (args: Record<string, unknown>) => { value: number; currency?: string } | undefined;
    /** What a call acts on, read from its arguments. Without it, a mandate that limits resources covers nothing. */
    resourceOf?: (args: Record<string, unknown>) => string | undefined;
    /**
     * How to measure each quantity a mandate may cap (`limits.measures`), by its name: `{ rows: (args) => ({ value: args.ids.length }) }`. Return
     * `undefined` when the call does not say. A mandate that caps a measure with no entry here, or that the call does not say, covers nothing.
     */
    measureOf?: Record<string, (args: Record<string, unknown>) => { value: number; unit?: string } | undefined>;
    /**
     * The tools this policy requires a mandate for (SPEC-0045 D11). The others are decided by `otherwise` and the verifier is not even asked.
     * Without it the mandate is required for EVERY call, as before. A mandate is for what is critical (money, deleting data, restarting, granting
     * access, publishing); what to count and when to allow are the business logic of the operator. Which tools are critical is the operator's
     * decision: by name, by `destructive`, or by `meta: { critical: true }` if the tools declare it. A predicate that throws denies the call.
     */
    appliesTo?: (tool: ToolDefinition) => boolean;
    /**
     * Who decides the tools `appliesTo` leaves out. Default `defaultToolPolicy`: a read-only tool runs, a destructive one asks a person, one that
     * declares nothing asks. Forgetting to include a critical tool in `appliesTo` is therefore annoying (it asks), never permissive. A policy here
     * that allows everything is the operator's own decision.
     */
    otherwise?: ToolPolicy;
    /** What happens to a call with a valid mandate that does not cover it. Default `ask` (a person decides). */
    outOfScope?: 'ask' | 'deny';
    /**
     * Who may decide what the mandate does not cover, when `outOfScope` asks (it has no effect with `'deny'`). Without it ANY person may, except the one who
     * asked when the engine runs with `forbidSelfApproval`: an order above the limit of a mandate could be approved by an intern.
     * - `approverRoles`: the roles one of which the approver must hold. The engine checks them against its `approverDirectory`, never against what the
     *   caller says; without a directory, or with a person nobody knows, the approval is not accepted. At least one role, and none of them empty.
     * - `accepts`: the kinds of approver accepted. Default `['human']`.
     * - `ttlSeconds`: how long the request stays valid.
     */
    outOfScopeApprover?: { approverRoles?: string[]; accepts?: ApproverKind[]; ttlSeconds?: number };
    /**
     * The identity provider of the engine. With it, a verifier can ask the agent to prove it holds the key a credential is tied to
     * (`request.prove`). Without it no proof can be made and a credential tied to a key is refused by the verifiers that require one.
     */
    agentIdentity?: { sign?: (agentId: string, message: Uint8Array, context: { sessionId: string; tenantId?: string; userId?: string }) => Promise<{ kid: string; signature: string }> | { kid: string; signature: string } };
    /**
     * Refuse a credential that is not tied to the agent's key (a bearer credential). Default false: it is accepted and the audit says
     * `holderBinding: none`, so it does not look like a possession was shown. `true` is the setting for a deployment that wants possession.
     */
    requireHolderBinding?: boolean;
    /** Require that the mandate is for the person the agent acts for (`principal.userId`). Default true. */
    requireSubject?: boolean;
    /**
     * Where what a mandate has used of its totals is kept (SPEC-0047). Needed by a mandate with a `total` on a measure or with `uses`: without it
     * such a mandate covers nothing. All the processes that use one mandate must share it, or each would spend the total again.
     */
    usage?: UsageStore;
    /** Clock, for tests. */
    now?: () => Date;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The part of a mandate that goes to the audit event: who, under what, for whom, never the credential itself. */
export function auditMandate(m: Mandate): AuditMandate {
    return {
        id: m.id,
        issuer: m.issuer,
        subject: m.subject,
        ...(m.agentIdentity !== undefined ? { agentIdentity: m.agentIdentity } : {}),
        holderBinding: m.holderBinding ?? 'none',
        ...(m.validUntil !== undefined ? { validUntil: m.validUntil } : {}),
        ...(m.evidence !== undefined ? { evidenceHash: sha256(m.evidence) } : {}),
    };
}

/**
 * A mandate that names an agent identity is a power of THAT agent: for any other it is not a power at all, so it is not "out of scope" (a person
 * could approve it) but a refusal. `undefined`: the mandate names no identity, or names this one.
 */
function identityBindingProblem(m: Mandate, principal: Principal): string | undefined {
    if (m.agentIdentity === undefined) return undefined;
    if (!principal.agentIdentity) return 'the mandate is bound to an agent identity and this agent has none';
    if (m.agentIdentity !== principal.agentIdentity.id) return 'the mandate is bound to another agent identity';
    return undefined;
}

/** The name of a measure: short, stable, lower case (SPEC-0045 D7). */
const MEASURE_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * A cap of a mandate on one quantity of a call: `max` per operation (SPEC-0045), `total` over many (SPEC-0047), or both. A total counts over the
 * whole life of the mandate, or with `window` over any period of that many seconds; it needs a `usage` store in the policy.
 */
export interface MandateMeasure { name: string; max?: number; total?: number; unit?: string; window?: { seconds: number } }

const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isWindow = (w: unknown): w is { seconds: number } =>
    !!w && typeof w === 'object' && typeof (w as { seconds?: unknown }).seconds === 'number' && Number.isFinite((w as { seconds: number }).seconds) && (w as { seconds: number }).seconds > 0;

/**
 * The caps of a mandate as one list: `limits.amount` is read as the measure `amount`, first, with its currency as unit. A limit that
 * cannot be read well is the reason the mandate covers nothing: a cap that is ambiguous or not a number is not a cap.
 */
export function mandateMeasures(m: Pick<Mandate, 'limits'>): { ok: true; measures: MandateMeasure[]; uses?: { total: number; window?: { seconds: number } } } | { ok: false; reason: string } {
    const out: MandateMeasure[] = [];
    const amount = m.limits?.amount;
    if (amount !== undefined) {
        if (!amount || typeof amount !== 'object') return { ok: false, reason: 'the amount limit of the mandate is not valid' };
        if (amount.currency !== undefined && (typeof amount.currency !== 'string' || amount.currency.length === 0)) return { ok: false, reason: 'the currency of the amount limit of the mandate is not valid' };
        out.push({ name: 'amount', max: amount.max, ...(amount.currency !== undefined ? { unit: amount.currency } : {}) });
    }
    const measures = m.limits?.measures;
    if (measures !== undefined) {
        if (!Array.isArray(measures)) return { ok: false, reason: 'the measures of the mandate are not a list' };
        for (const measure of measures) {
            const name = measure?.name;
            if (typeof name !== 'string' || !MEASURE_NAME.test(name)) return { ok: false, reason: `a measure of the mandate has no valid name (${String(name)})` };
            if (name === 'amount' && amount !== undefined) return { ok: false, reason: 'the mandate caps the amount twice (limits.amount and the measure "amount"): its cap would be ambiguous' };
            out.push({
                name, ...(measure.max !== undefined ? { max: measure.max } : {}), ...(measure.total !== undefined ? { total: measure.total } : {}),
                ...(measure.unit !== undefined ? { unit: measure.unit } : {}), ...(measure.window !== undefined ? { window: measure.window } : {}),
            });
        }
    }
    const seen = new Set<string>();
    for (const measure of out) {
        if (seen.has(measure.name)) return { ok: false, reason: `the measure "${measure.name}" appears more than once in the mandate: its cap would be ambiguous` };
        seen.add(measure.name);
        if (measure.max === undefined && measure.total === undefined) return { ok: false, reason: `the measure "${measure.name}" of the mandate has no cap (neither max nor total)` };
        if (measure.max !== undefined && !isAmount(measure.max)) return { ok: false, reason: `the cap of "${measure.name}" in the mandate is not a valid number` };
        if (measure.total !== undefined && !isAmount(measure.total)) return { ok: false, reason: `the total of "${measure.name}" in the mandate is not a valid number` };
        if (measure.window !== undefined && (measure.total === undefined || !isWindow(measure.window))) return { ok: false, reason: `the window of "${measure.name}" in the mandate is not valid (a positive number of seconds, with a total)` };
        if (measure.unit !== undefined && (typeof measure.unit !== 'string' || measure.unit.length === 0)) return { ok: false, reason: `the unit of "${measure.name}" in the mandate is not valid` };
    }
    const uses = m.limits?.uses;
    if (uses !== undefined) {
        if (!uses || typeof uses !== 'object' || !isAmount(uses.total)) return { ok: false, reason: 'the total of uses of the mandate is not a valid number' };
        if (uses.window !== undefined && !isWindow(uses.window)) return { ok: false, reason: 'the window of uses of the mandate is not valid (a positive number of seconds)' };
    }
    return { ok: true, measures: out, ...(uses !== undefined ? { uses: { total: uses.total, ...(uses.window ? { window: { seconds: uses.window.seconds } } : {}) } } : {}) };
}

type Measurer = (args: Record<string, unknown>) => { value: number; unit?: string } | undefined;

/** How the policy measures `name`: its `measureOf` entry, or for `amount` the deprecated `amountOf`. Both for `amount` is a conflict. */
function measurerOf(name: string, options: Pick<MandatePolicyOptions, 'amountOf' | 'measureOf'>): Measurer | 'conflict' | undefined {
    const own = options.measureOf && Object.prototype.hasOwnProperty.call(options.measureOf, name) ? options.measureOf[name] : undefined;
    if (name !== 'amount' || !options.amountOf) return own;
    if (own) return 'conflict';
    const amountOf = options.amountOf;
    return args => { const spent = amountOf(args); return spent === undefined ? undefined : { value: spent.value, ...(spent.currency !== undefined ? { unit: spent.currency } : {}) }; };
}

/** Does the mandate cover this call? The reason is the first thing that does not. */
export function mandateCovers(
    m: Mandate, principal: Principal, call: ToolCall, options: Pick<MandatePolicyOptions, 'amountOf' | 'resourceOf' | 'measureOf' | 'requireSubject' | 'now'> = {},
): { ok: true } | { ok: false; reason: string } {
    const r = coverage(m, principal, call, options);
    return r.ok ? { ok: true } : r;
}

/** `mandateCovers`, and what the call measured of each cap: what a total reserves (SPEC-0047). */
function coverage(
    m: Mandate, principal: Principal, call: ToolCall, options: Pick<MandatePolicyOptions, 'amountOf' | 'resourceOf' | 'measureOf' | 'requireSubject' | 'now'> = {},
): { ok: true; measured: Record<string, number> } | { ok: false; reason: string } {
    const now = (options.now?.() ?? new Date()).getTime();
    if (m.validFrom !== undefined && !(Date.parse(m.validFrom) <= now)) return { ok: false, reason: 'the mandate is not valid yet, or its start cannot be read' };
    if (m.validUntil !== undefined && !(now <= Date.parse(m.validUntil))) return { ok: false, reason: 'the mandate has expired, or its end cannot be read' };
    if (m.agent !== undefined && m.agent !== principal.agentId) return { ok: false, reason: `the mandate is for agent "${m.agent}", not "${principal.agentId}"` };
    const bound = identityBindingProblem(m, principal);
    if (bound) return { ok: false, reason: bound };
    if (options.requireSubject !== false) {
        if (principal.userId === undefined) return { ok: false, reason: 'the engine does not say who the agent acts for (identity.userId), so the mandate cannot be matched to a person' };
        if (m.subject !== principal.userId) return { ok: false, reason: 'the mandate empowers another person than the one the agent acts for' };
    }
    // A mandate comes from a verifier: its lists are checked as lists, or a text would match by substring ("delete_all" covers "delete").
    if (!isStringList(m.actions)) return { ok: false, reason: 'the mandate does not list its actions as a list of names' };
    if (!m.actions.includes('*') && !m.actions.includes(call.tool.name)) return { ok: false, reason: `the mandate does not cover "${call.tool.name}"` };

    if (m.resources !== undefined) {
        if (!isStringList(m.resources)) return { ok: false, reason: 'the mandate does not list its resources as a list of names' };
        const resource = options.resourceOf?.(call.args);
        if (resource === undefined) return { ok: false, reason: 'the mandate limits what the agent may act on and this call does not say what it acts on' };
        if (!m.resources.includes(resource)) return { ok: false, reason: `the mandate does not cover "${resource}"` };
    }

    // Every cap, the amount among them, is one measure checked the same way. A cap that cannot be read well is not a cap: the mandate covers
    // nothing rather than less than it says.
    const caps = mandateMeasures(m);
    if (!caps.ok) return caps;
    // What the call uses of each measure: what a total, if the mandate has one, reserves (SPEC-0047).
    const measured: Record<string, number> = {};
    for (const measure of caps.measures) {
        const name = measure.name;
        const measurer = measurerOf(name, options);
        if (measurer === 'conflict') return { ok: false, reason: `the policy measures "${name}" twice (measureOf.amount and amountOf): give one` };
        if (!measurer) return { ok: false, reason: `the mandate caps "${name}" and this policy does not know how to measure it` };
        let got: { value: number; unit?: string } | undefined;
        try { got = measurer(call.args); } catch (err) { return { ok: false, reason: `measuring "${name}" failed: ${err instanceof Error ? err.message : String(err)}` }; }
        if (got === undefined) return { ok: false, reason: `the mandate caps "${name}" and this call does not say how much it uses` };
        if (typeof got.value !== 'number' || !Number.isFinite(got.value) || got.value < 0) return { ok: false, reason: `the ${name} of the call is not a valid number` };
        if (measure.unit !== undefined && got.unit !== measure.unit) return { ok: false, reason: `the mandate measures "${name}" in ${measure.unit} and the call in ${got.unit ?? 'no unit'}` };
        // Counted in millionths, as the totals are: 0.1 + 0.2 is within a max of 0.3, and never more than signed passes.
        if (measure.max !== undefined && millionthsExact(got.value, 'up') > millionthsExact(measure.max, 'down')) return { ok: false, reason: `the ${name} ${got.value} is above the ${measure.max} the mandate allows` };
        measured[name] = got.value;
    }
    return { ok: true, measured };
}

/**
 * The policy that lets an agent act alone inside its mandate. No valid mandate: `deny`. A valid one that covers the call: `allow`,
 * with the mandate in the audit event. A valid one that does not cover it: `ask` (or `deny`, with `outOfScope: 'deny'`).
 *
 * Use it as the engine's `policy`. A policy that asks for the same tool still wins (an `ask` beats an `allow`), so do not combine it
 * with one that asks for what the mandate is meant to cover.
 */
export function mandatePolicy(options: MandatePolicyOptions): ToolPolicy {
    if (options.appliesTo !== undefined && typeof options.appliesTo !== 'function') throw new Error('mandatePolicy: appliesTo has to be a function of the tool');
    if (options.otherwise !== undefined && typeof options.otherwise?.decide !== 'function') throw new Error('mandatePolicy: otherwise has to be a ToolPolicy');
    if (options.amountOf && options.measureOf && Object.prototype.hasOwnProperty.call(options.measureOf, 'amount')) {
        throw new Error('mandatePolicy: give measureOf.amount or amountOf (deprecated), not both: they measure the same');
    }
    const who = options.outOfScopeApprover;
    if (who) {
        // A rule about who approves that is wrong must not turn into "anyone" or "no one" without a word: it fails when the policy is built.
        if (who.approverRoles !== undefined && (!Array.isArray(who.approverRoles) || who.approverRoles.length === 0 || who.approverRoles.some(r => typeof r !== 'string' || r.length === 0))) {
            throw new Error('mandatePolicy: outOfScopeApprover.approverRoles has to be a list of at least one role, none of them empty');
        }
        if (who.accepts !== undefined && (!Array.isArray(who.accepts) || who.accepts.length === 0)) throw new Error('mandatePolicy: outOfScopeApprover.accepts has to name at least one kind of approver');
        if (who.ttlSeconds !== undefined && !(Number.isFinite(who.ttlSeconds) && who.ttlSeconds > 0)) throw new Error('mandatePolicy: outOfScopeApprover.ttlSeconds has to be a positive number');
    }
    return {
        async decide(principal: Principal, call: ToolCall): Promise<PolicyDecision> {
            // The tools this policy does not require a mandate for are somebody else's decision, and the verifier is not asked about them.
            if (options.appliesTo) {
                let applies: boolean;
                try { applies = options.appliesTo(call.tool); } catch (err) {
                    return { effect: 'deny', reason: `mandatePolicy: appliesTo failed: ${err instanceof Error ? err.message : String(err)}` };
                }
                if (!applies) return (options.otherwise ?? defaultToolPolicy).decide(principal, call);
            }
            let verdict: Awaited<ReturnType<MandateVerifier['verify']>>;
            try {
                const provider = options.agentIdentity;
                const prove: MandateRequest['prove'] | undefined = principal.agentIdentity && provider?.sign
                    ? async (challenge) => provider.sign!(principal.agentId, challenge, { sessionId: principal.sessionId, ...(principal.tenantId ? { tenantId: principal.tenantId } : {}), ...(principal.userId ? { userId: principal.userId } : {}) })
                    : undefined;
                verdict = await options.verifier.verify({ principal, call, ...(prove ? { prove } : {}) });
            } catch (err) {
                return { effect: 'deny', reason: `the mandate verifier failed: ${err instanceof Error ? err.message : String(err)}` };
            }
            if (!verdict || typeof verdict !== 'object' || verdict.ok !== true || !verdict.mandate) {
                const why = verdict && typeof verdict === 'object' && 'reason' in verdict ? String(verdict.reason) : 'no answer';
                return { effect: 'deny', reason: `no valid mandate: ${why}` };
            }
            const notHers = identityBindingProblem(verdict.mandate, principal);
            if (notHers) return { effect: 'deny', reason: `no valid mandate: ${notHers}` };
            if (options.requireHolderBinding && verdict.mandate.holderBinding !== 'proven') {
                return { effect: 'deny', reason: 'no valid mandate: the credential is not tied to the key of the agent (a bearer credential) and this deployment requires proof of possession' };
            }
            const m = verdict.mandate;
            const outside = (why: string, settle?: SettleHook): PolicyDecision => options.outOfScope === 'deny'
                ? { effect: 'deny', reason: `outside the mandate: ${why}` }
                : {
                    effect: 'ask', reason: `outside the mandate: ${why}`, accepts: who?.accepts ? [...who.accepts] : ['human'],
                    exceeds: auditMandate(m),
                    ...(who?.approverRoles ? { approverRoles: [...who.approverRoles] } : {}),
                    ...(who?.ttlSeconds !== undefined ? { ttlSeconds: who.ttlSeconds } : {}),
                    ...(settle ? { settle } : {}),
                };
            const totals = totalsOf(m);
            const covered = coverage(m, principal, call, options);
            // A call beyond the mandate that a person approves still counts against its totals once it ran (SPEC-0047 D10).
            const beyond = totals && options.usage && !call.preview ? countBeyond(options, options.usage, m, call, totals) : undefined;
            if (!covered.ok) return outside(covered.reason, beyond);
            if (!totals) return { effect: 'allow', reason: `covered by mandate ${m.id}`, mandate: auditMandate(m) };

            // Totals (SPEC-0047): kept by a store that every process using the mandate shares, for a mandate bound to one agent.
            const capped = totals.measures.map(x => x.name).concat(totals.uses ? ['uses'] : []).join('", "');
            if (!options.usage) return outside(`the mandate caps "${capped}" in total and this policy keeps no usage`);
            if (m.agent === undefined && m.agentIdentity === undefined) {
                return outside('the mandate has totals and is not bound to an agent (agent or agentIdentity): two deployments could spend them twice');
            }
            // Only a decision (a listing, a check): nothing will run, so nothing is set aside.
            if (call.preview) return { effect: 'allow', reason: `covered by mandate ${m.id}`, mandate: auditMandate(m) };
            const usage = options.usage;
            let reserved;
            try {
                reserved = await usage.reserve(requestFor(m, call, totals, covered.measured, options.now));
            } catch (err) {
                return { effect: 'deny', reason: `the usage of mandate ${m.id} could not be checked: ${err instanceof Error ? err.message : String(err)}` };
            }
            if (!reserved.ok) return outside(overReason(reserved), beyond);
            const token = reserved.token;
            return {
                effect: 'allow', reason: `covered by mandate ${m.id}`, mandate: { ...auditMandate(m), usage: reserved.usage },
                settle: outcome => usage.settle(token, outcome === 'not_started' ? 'released' : 'counted'),
            };
        },
    };
}

type Totals = { measures: Array<{ name: string; total: number; window?: { seconds: number } }>; uses?: { total: number; window?: { seconds: number } } };

/** The totals of a mandate, or nothing when it has none (or its caps cannot be read: then `mandateCovers` says why). */
function totalsOf(m: Mandate): Totals | undefined {
    const caps = mandateMeasures(m);
    if (!caps.ok) return undefined;
    const measures = caps.measures.filter((x): x is MandateMeasure & { total: number } => x.total !== undefined)
        .map(x => ({ name: x.name, total: x.total, ...(x.window ? { window: x.window } : {}) }));
    if (measures.length === 0 && !caps.uses) return undefined;
    return { measures, ...(caps.uses ? { uses: caps.uses } : {}) };
}

function requestFor(m: Mandate, call: ToolCall, totals: Totals, measured: Record<string, number>, now?: () => Date): UsageReservationRequest {
    return {
        mandateId: m.id,
        // The key the tool gets (SPEC-0047 D8): a retry of the same call is the same reservation, two calls are two.
        key: call.idempotencyKey ?? randomUUID(),
        amounts: totals.measures.map(t => ({ name: t.name, value: measured[t.name] ?? 0, total: t.total, ...(t.window ? { windowSeconds: t.window.seconds } : {}) })),
        ...(totals.uses ? { uses: { total: totals.uses.total, ...(totals.uses.window ? { windowSeconds: totals.uses.window.seconds } : {}) } } : {}),
        ...(now ? { at: now() } : {}),
    };
}

function overReason(r: Extract<Awaited<ReturnType<UsageStore['reserve']>>, { ok: false }>): string {
    if (r.over.uses) return `the mandate allows ${r.usage.uses?.total} uses in total, ${r.usage.uses?.used} used`;
    const m = r.usage.measures.find(x => x.name === r.over.measure);
    return `the mandate allows ${m?.total} ${r.over.measure} in total, ${m?.used} used, this call needs ${r.over.needs}`;
}

/**
 * The settle of an `ask` for a call outside the mandate: if a person approved it and it ran, it is counted against the totals, whether it fits or
 * not (D10). What the call does not say (a measure it cannot be read for) is counted as 0; the use is always counted.
 */
function countBeyond(options: MandatePolicyOptions, usage: UsageStore, m: Mandate, call: ToolCall, totals: Totals): SettleHook {
    return async outcome => {
        if (outcome === 'not_started') return;
        const measured: Record<string, number> = {};
        for (const t of totals.measures) {
            const measurer = measurerOf(t.name, options);
            if (!measurer || measurer === 'conflict') continue;
            try { const got = measurer(call.args); if (got && Number.isFinite(got.value) && got.value >= 0) measured[t.name] = got.value; } catch { /* counted as 0 */ }
        }
        const r = await usage.reserve({ ...requestFor(m, call, totals, measured, options.now), beyond: true });
        if (r.ok) await usage.settle(r.token, 'counted');
    };
}

function isStringList(v: unknown): v is string[] {
    return Array.isArray(v) && v.every(x => typeof x === 'string');
}
