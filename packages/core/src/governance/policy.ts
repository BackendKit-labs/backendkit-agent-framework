import type { ApproverKind, AuditMandate, PolicyDecision, Principal, SettleHook, ToolCall, ToolPolicy } from './types';

/**
 * The rule the engine applies when no `policy` is configured but there is someone to ask (an `approver` or an
 * `approvals` store) — SPEC-0014 §4, decided by facts the tool declares, never by its name:
 *
 * - `readOnly` → allow.
 * - `ownState` (writes only the agent's own state, SPEC-0049) → allow. A memory shared by several users can compose a policy that asks.
 * - `destructive` → ask, and only a person may approve (`accepts: ['human']`). Never covered by "approve all".
 * - anything else → ask. A tool that declares nothing asks: forgetting a fact asks too much, never too little.
 */
export const defaultToolPolicy: ToolPolicy = {
    decide(_principal: Principal, call: ToolCall): PolicyDecision {
        if (call.tool.readOnly) return { effect: 'allow', reason: 'read-only tool' };
        if (call.tool.ownState && !call.tool.destructive) return { effect: 'allow', reason: 'writes only the agent\'s own state' };
        if (call.tool.destructive) {
            return { effect: 'ask', reason: `"${call.tool.name}" is destructive`, accepts: ['human'] };
        }
        return { effect: 'ask', reason: `"${call.tool.name}" is not declared read-only` };
    },
};

/**
 * Whether the tool's `alwaysAsk` flags a call, judged on the arguments as the model sent them. A check that cannot be made counts as
 * flagged (ADR-0010): arguments that are not JSON, a value that is not an object, or a check that throws.
 */
export function flaggedByAlwaysAsk(tool: Pick<ToolCall['tool'], 'alwaysAsk'>, rawArgs: string): boolean {
    if (!tool.alwaysAsk) return false;
    try {
        const args = JSON.parse(rawArgs) as unknown;
        return typeof args !== 'object' || args === null || tool.alwaysAsk(args as Record<string, unknown>) !== false;
    } catch {
        return true;
    }
}

/**
 * The default rule when a sandbox policy decides approval and the engine has no `policy`, `approver` or `approvals` of its own
 * (SPEC-0050 §3 a): the sandbox alone says which tools ask (the engine adds its `ask`), so a file edit under `auto-edit` runs
 * unasked. What is irreversible still asks a person, whatever the sandbox says; `alwaysAsk` is enforced by `declaredAskPolicy`.
 * A tool the sandbox has no answer for (`undefined`) is judged by its facts, as `defaultToolPolicy` does: no answer never lets it through.
 */
export function sandboxDeferringPolicy(
    approvalFor: (who: { agentId: string; sessionId: string }, tool: ToolCall['tool']) => 'none' | 'ask' | undefined,
): ToolPolicy {
    return {
        decide(principal: Principal, call: ToolCall): PolicyDecision {
            if (call.tool.destructive) return { effect: 'ask', reason: `"${call.tool.name}" is destructive`, accepts: ['human'] };
            if (approvalFor({ agentId: principal.agentId, sessionId: principal.sessionId }, call.tool) === undefined) {
                return defaultToolPolicy.decide(principal, call) as PolicyDecision;
            }
            return { effect: 'allow', reason: 'the sandbox policy decides approval' };
        },
    };
}

/**
 * Enforces what a tool declares with `alwaysAsk`: a call it flags asks a person, whatever "approve all" says.
 * The engine composes it into the policy path, so opting into `policy`/`approver` never loses a tool's own check.
 */
export const declaredAskPolicy: ToolPolicy = {
    decide(_principal: Principal, call: ToolCall): PolicyDecision {
        const ask = call.tool.alwaysAsk;
        if (!ask || typeof call.args !== 'object' || call.args === null) return { effect: 'allow' };
        let flagged: boolean;
        // A check that cannot be made asks (ADR-0010): an alwaysAsk that throws asks a person, it does not deny the call nor skip the question.
        try { flagged = ask(call.args as Record<string, unknown>) !== false; } catch { flagged = true; }
        return flagged
            ? { effect: 'ask', reason: `"${call.tool.name}" is flagged by the tool as needing a person`, accepts: ['human'] }
            : { effect: 'allow' };
    },
};

/** Kinds accepted by both sets; `undefined` means any. An empty result means nobody can approve. */
function intersectAccepts(a: ApproverKind[] | undefined, b: ApproverKind[] | undefined): ApproverKind[] | undefined {
    if (!a) return b;
    if (!b) return a;
    return a.filter(k => b.includes(k));
}

/**
 * Combines decisions of several policies: any `deny` wins; otherwise any `ask` asks (reasons joined, the accepted
 * approver kinds intersected, so the strictest requirement holds); otherwise `allow`. For `allow`, the most
 * restrictive mode wins (`dry_run` over `sandboxed` over `run`). No decisions at all means allow.
 *
 * The `settle` of EVERY decision, the losing ones too, is joined into the result (SPEC-0047 D7): a mandate that reserved part of its total
 * when another policy denies the call still has its reservation released.
 */
export function combineDecisions(decisions: PolicyDecision[]): PolicyDecision {
    const combined = combineEffects(decisions);
    const settles = decisions.map(d => d.settle).filter((s): s is SettleHook => typeof s === 'function');
    const { settle: _own, ...rest } = combined;
    if (settles.length === 0) return rest as PolicyDecision;
    return { ...rest, settle: joinSettles(settles) } as PolicyDecision;
}

/** Every hook runs, whatever the others do; the first failure is thrown after all of them ran. */
function joinSettles(settles: SettleHook[]): SettleHook {
    if (settles.length === 1) return settles[0];
    return async outcome => {
        let first: unknown;
        for (const s of settles) { try { await s(outcome); } catch (err) { first ??= err; } }
        if (first !== undefined) throw first;
    };
}

function combineEffects(decisions: PolicyDecision[]): PolicyDecision {
    const deny = decisions.find(d => d.effect === 'deny');
    if (deny) return deny;

    const asks = decisions.filter((d): d is Extract<PolicyDecision, { effect: 'ask' }> => d.effect === 'ask');
    if (asks.length > 0) {
        let accepts: ApproverKind[] | undefined;
        let constrained = false;
        for (const a of asks) {
            if (a.accepts) { accepts = constrained ? intersectAccepts(accepts, a.accepts) : a.accepts; constrained = true; }
        }
        const approver = asks.find(a => a.approver)?.approver;
        // Roles: whoever approves must hold what EVERY ask asks for, so the strictest holds (the intersection). If no role
        // is left, nobody can approve and the call is denied (fail-closed).
        let roles: string[] | undefined;
        for (const a of asks) {
            const asked = a.approverRoles;
            if (asked && asked.length > 0) roles = roles ? roles.filter(r => asked.includes(r)) : [...asked];
        }
        const exceeds = asks.find(a => a.exceeds)?.exceeds;
        // The mode a policy that allows asked for holds once a person approves: a simulation stays a simulation.
        const askRank = { run: 0, sandboxed: 1, dry_run: 2 } as const;
        let askMode: 'run' | 'sandboxed' | 'dry_run' = 'run';
        for (const d of decisions) if (d.effect === 'allow' && d.mode && askRank[d.mode] > askRank[askMode]) askMode = d.mode;
        for (const a of asks) if (a.mode && askRank[a.mode] > askRank[askMode]) askMode = a.mode;
        const ttls = asks.map(a => a.ttlSeconds).filter((n): n is number => typeof n === 'number');
        const ttlSeconds = ttls.length > 0 ? Math.min(...ttls) : undefined;
        const reason = asks.map(a => a.reason).join('; ');
        if (accepts && accepts.length === 0) {
            return { effect: 'deny', reason: `${reason}; the policies accept no kind of approver in common` };
        }
        if (roles && roles.length === 0) {
            return { effect: 'deny', reason: `${reason}; the policies ask for approver roles that no one can hold at once` };
        }
        return {
            effect: 'ask',
            reason,
            ...(approver ? { approver } : {}),
            ...(constrained ? { accepts } : {}),
            ...(roles ? { approverRoles: roles } : {}),
            ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
            ...(exceeds ? { exceeds } : {}),
            ...(askMode !== 'run' ? { mode: askMode } : {}),
        };
    }

    const rank = { run: 0, sandboxed: 1, dry_run: 2 } as const;
    let mode: 'run' | 'sandboxed' | 'dry_run' = 'run';
    let mandate: AuditMandate | undefined;
    const reasons: string[] = [];
    for (const d of decisions) {
        if (d.effect !== 'allow') continue;
        if (d.mandate && !mandate) mandate = d.mandate;
        if (d.mode && rank[d.mode] > rank[mode]) mode = d.mode;
        if (d.reason) reasons.push(d.reason);
    }
    return { effect: 'allow', ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(mode !== 'run' ? { mode } : {}), ...(mandate ? { mandate } : {}) };
}

/**
 * Rule 3 of SPEC-0014 §6.2 on a decision taken with the approving agent as principal: the agent could do the call
 * itself if it is allowed, or if it would only need an approval an agent may give. A deny, or an ask reserved for
 * other kinds (e.g. people only), means it cannot approve it either.
 */
export function agentCouldPerform(asAgent: PolicyDecision): boolean {
    if (asAgent.effect === 'allow') return true;
    if (asAgent.effect === 'deny') return false;
    return !asAgent.accepts || asAgent.accepts.includes('agent');
}

/**
 * Asks every policy and combines the answers. A policy that throws denies (fail-closed): a decision that cannot
 * be made is not a permission.
 */
export async function evaluatePolicies(policies: ToolPolicy[], principal: Principal, call: ToolCall): Promise<PolicyDecision> {
    const decisions: PolicyDecision[] = [];
    for (const p of policies) {
        try {
            decisions.push(await p.decide(principal, call));
        } catch (err) {
            decisions.push({ effect: 'deny', reason: `policy failed: ${err instanceof Error ? err.message : String(err)}` });
        }
    }
    return combineDecisions(decisions);
}
