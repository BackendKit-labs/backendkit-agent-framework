import type {
    ApprovalOutcome, ApprovalRequest, ApprovalStore, Approver, ApproverDirectory, ApproverRef, Identity, Principal, SettleHook, ToolPolicy,
} from '../governance/types';
import { checkApproval } from '../governance/approval';
import { createHash } from 'node:crypto';
import type { FlowStep } from './types';

/** The call a `tool` step is about to make, with its arguments resolved (SPEC-0046). */
export interface StepCall { name: string; args: Record<string, unknown> }

function canonical(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v !== null && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
    return JSON.stringify(v) ?? 'null';
}

/** What the approval binds to: the same call gives the same digest, whatever the order of the keys. */
export function callDigest(call: StepCall): string {
    return createHash('sha256').update(canonical({ name: call.name, args: call.args })).digest('hex');
}

/**
 * What the approval of an agent step binds to: the prompt it will run (payload resolved), the outputs it receives and, when it
 * is reviewed after running, its output. A resume whose payload changes the prompt asks again (audit B-05).
 */
export function stepDigest(content: { prompt: string; previous: Record<string, string>; output?: string }): string {
    return createHash('sha256').update(canonical(content)).digest('hex');
}

/**
 * Approval of a flow step through the `ApprovalStore` of SPEC-0014 (SPEC-0023 F5). A step needs approval when its gate says
 * `approval: human`, or when the `policy` decides `ask` for the pseudo tool `flow.step:<stepId>` (which is how a learned rule
 * can put a step behind a person). The request is stored with a deterministic id, so resuming the run finds the answer.
 */
export interface FlowApprovals {
    store: ApprovalStore;
    /** Who the flow acts for. The agent is the step's agent and the session is the run. */
    identity?: Identity;
    chain?: string[];
    /** Decides per step; `ask` stops it for approval, `deny` fails it. No policy: only `gate.approval: human` asks. */
    policy?: ToolPolicy;
    /** Answers in process (a CLI, a connected UI). Without one the run stops with `awaiting_approval` until someone resolves the store. */
    approver?: Approver;
    /**
     * `before` (default): the person approves the ACTION and the step runs after. `after`: the step runs, its output is shown to
     * the approver (it is in the request) and the steps that follow wait for the decision; a rejection fails the step.
     */
    when?: 'before' | 'after';
    /** Can this agent approver do the step itself? Default: no (SPEC-0014 §6.2 rule 3). */
    canAgentAct?: (by: ApproverRef, step: FlowStep) => Promise<boolean>;
    /**
     * Who the approvers are and what roles they hold. A policy that asks for the step with `approverRoles` is decided only by someone who holds one,
     * and with no directory it cannot be decided at all (SPEC-0041). It is checked when the decision is made here AND when a decision made elsewhere
     * (a supervisor, the handler of another process) is used to go on.
     */
    approverDirectory?: ApproverDirectory;
    /** Four eyes: whoever the flow acts for (`identity.userId`) does not approve a step either. Without `identity.userId` the step is denied: nobody can be told apart. */
    forbidSelfApproval?: boolean;
}

/**
 * What the approval of a step decided. `settle` is what the policy set aside for the step (SPEC-0047 D7): whoever runs the step settles it once,
 * with the step's outcome when it ran and `not_started` when it did not.
 */
export type StepApproval =
    | { kind: 'proceed'; settle?: SettleHook }
    | { kind: 'rejected'; reason: string; settle?: SettleHook }
    | { kind: 'denied'; reason: string; settle?: SettleHook }
    | { kind: 'pending'; approvalId: string; settle?: SettleHook };

export function stepApprovalId(runId: string, stepId: string): string {
    return `${runId}-${stepId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128);
}

export async function decideStepApproval(
    a: FlowApprovals, flow: string, runId: string, step: FlowStep, previous: Record<string, string>, output?: string, call?: StepCall, redact?: (text: string) => string, prompt?: string,
    /** The idempotency key the step will run with (`runId:stepId:attempt`), so a policy that reserves usage keys it the same way (SPEC-0047 D8). */
    idempotencyKey?: string,
): Promise<StepApproval> {
    const held: { settle?: SettleHook } = {};
    try {
        const verdict = await decide(a, flow, runId, step, previous, output, call, redact, prompt, idempotencyKey, held);
        return held.settle ? { ...verdict, settle: held.settle } : verdict;
    } catch (err) {
        // Failed after a policy set something aside: it never started, so give it back before failing.
        await Promise.resolve(held.settle?.('not_started')).catch(() => undefined);
        throw err;
    }
}

async function decide(
    a: FlowApprovals, flow: string, runId: string, step: FlowStep, previous: Record<string, string>, output: string | undefined, call: StepCall | undefined,
    redact: ((text: string) => string) | undefined, prompt: string | undefined, idempotencyKey: string | undefined, held: { settle?: SettleHook },
): Promise<StepApproval> {
    const principal: Principal = { agentId: step.agent, sessionId: runId, chain: a.chain ?? [], ...(a.identity ?? {}) };
    const human = step.gate?.approval === 'human';

    let reason = human ? `step "${step.id}" of flow "${flow}" requires human approval` : '';
    let approver: string | undefined;
    let approverRoles: string[] | undefined;
    let accepts: ApprovalRequest['accepts'] = human ? ['human'] : undefined;
    if (a.policy) {
        const d = await a.policy.decide(principal, {
            tool: { name: `flow.step:${step.id}`, description: `step "${step.id}" of flow "${flow}"`, parameters: { type: 'object', properties: {} }, execute: async () => '' },
            // For a tool step the policy sees the arguments of the call, so that a limit of amount can measure them.
            args: call ? { ...call.args } : { input: previous, ...(output !== undefined ? { output } : {}) },
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
        held.settle = d.settle;
        if (d.effect === 'deny') return { kind: 'denied', reason: d.reason };
        if (d.effect === 'ask') {
            reason = d.reason;
            approver = d.approver;
            approverRoles = d.approverRoles;
            // Who may approve only narrows (ADR-0010): a step that needs a person keeps needing one whatever the policy accepts,
            // and a policy that accepts no person for it leaves no one who can approve, so it is denied.
            if (d.accepts) {
                if (!human) accepts = d.accepts;
                else if (!d.accepts.includes('human')) return { kind: 'denied', reason: `step "${step.id}" requires a human approver and the policy accepts only ${d.accepts.join(', ')}` };
            }
        } else if (!human) {
            return { kind: 'proceed' };
        }
    } else if (!human) {
        return { kind: 'proceed' };
    }

    const deps = {
        canAgentAct: async (by: ApproverRef) => a.canAgentAct?.(by, step) ?? false,
        ...(a.approverDirectory ? { approverDirectory: a.approverDirectory } : {}),
        ...(a.forbidSelfApproval ? { forbidSelfApproval: true, requireRequester: true } : {}),
    };
    const id = stepApprovalId(runId, step.id);
    // A tool step binds to its call; an agent step to what it is about (prompt, input, output). The prompt comes resolved
    // from the run: the payload is not stored, so a resume with another payload would otherwise reuse an approval given for a different action.
    const digest = call ? callDigest(call) : prompt !== undefined ? stepDigest({ prompt, previous, ...(output !== undefined ? { output } : {}) }) : undefined;
    const digestField = call ? 'callDigest' : 'contentDigest';
    let stored = await a.store.get(id);
    // The answer is for the call that was shown: a resume with another payload does not use it (a changed call is a different action).
    if (stored && digest !== undefined && (stored.subject as Record<string, unknown>)[digestField] !== digest) {
        return { kind: 'denied', reason: call
            ? `the call of step "${step.id}" is not the one that was approved (its arguments changed since the request)`
            : `step "${step.id}" is not the one that was approved (its prompt, input or output changed since the request)` };
    }
    if (!stored) {
        const req: ApprovalRequest = {
            id, principal, subject: {
                kind: 'workflow_step', workflow: flow, step: step.id, input: output !== undefined ? { previous, output } : previous,
                ...(call && digest ? { tool: shownCall(call, redact), callDigest: digest } : {}),
                ...(!call && digest ? { contentDigest: digest } : {}),
            },
            reason, ...(approver ? { approver } : {}), ...(accepts ? { accepts } : {}), ...(approverRoles ? { approverRoles } : {}), createdAt: new Date().toISOString(),
        };
        await a.store.put(req);
        stored = await a.store.get(id);
    }
    if (stored && stored.status === 'pending' && a.approver) {
        const outcome: ApprovalOutcome = await a.approver.request(stored);
        const checked = await checkApproval(outcome, { ...stored, ...(approverRoles ? { approverRoles } : {}) }, deps);
        stored = await a.store.resolve(id, 'problem' in checked
            ? { decision: 'reject', by: outcome.by ?? { kind: 'service', id: 'engine' }, reason: checked.problem, at: new Date().toISOString() }
            : outcome);
    }
    if (!stored || stored.status === 'pending') return { kind: 'pending', approvalId: id };
    if (stored.status === 'rejected') return { kind: 'rejected', reason: stored.outcome?.reason ?? 'rejected' };
    // Approved, or executed on a previous attempt. A decision made elsewhere (a supervisor, another process) is checked again here, against the
    // roles of the policy of now and the directory of now: the step does not go on because someone said yes, but because that someone could.
    if (stored.outcome) {
        const checked = await checkApproval(stored.outcome, { ...stored, ...(approverRoles ? { approverRoles } : {}) }, deps);
        if ('problem' in checked) return { kind: 'denied', reason: `invalid approval: ${checked.problem}` };
    }
    return { kind: 'proceed' };
}

/** What the approver is shown: the call, with the text of its arguments through `redact` (the digest is of the real call). */
function shownCall(call: StepCall, redact?: (text: string) => string): StepCall {
    if (!redact) return call;
    try { return { name: call.name, args: JSON.parse(redact(JSON.stringify(call.args))) as Record<string, unknown> }; } catch { return { name: call.name, args: {} }; }
}
