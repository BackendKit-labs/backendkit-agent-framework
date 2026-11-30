/**
 * The compliance gate of a flow, as the `gate` of core's `runFlow`: after a step with gate `criteria` runs, a `ComplianceGate` is
 * built for it (the executor is the step's agent, the evaluator must be another), `onGateRequired` evaluates it, and the step fails
 * unless the verdict is `passed`.
 *
 *     await runFlow(def, { executor, gate: complianceGate({ onGateRequired, audit, reflection }) });
 */

import type { AuditSink, FlowStep, GateContext } from '@backendkit-labs/agent-core';
import { ComplianceGate, ComplianceGateError } from './ComplianceGate';
import type { GateRecord } from './ComplianceGate';

/** Something that learns from the outcome of each gate: `EnterpriseLearning`. */
export interface GateOutcomeRecorder {
    recordGateOutcome(record: GateRecord): Promise<unknown>;
}

export interface ComplianceGateHookOptions {
    /**
     * Evaluates the gate of a step that ran: call `gate.evaluateCriterion()` for each criterion, or `gate.reject()`. When it returns,
     * any verdict other than `passed` fails the step (a gate left pending fails too).
     */
    onGateRequired: (gate: ComplianceGate, step: FlowStep, stepOutput: string) => Promise<void>;
    /** Receives every event of every gate: with a `HashChainAuditSink`, a record a third party can verify. */
    audit?: AuditSink;
    /** Every outcome, pass and fail, so recurring failures can become rules (`EnterpriseLearning`). Best effort: a failure here never blocks the flow. */
    reflection?: GateOutcomeRecorder;
}

export function complianceGate(opts: ComplianceGateHookOptions): (step: FlowStep, output: string, ctx: GateContext) => Promise<void> {
    if (typeof opts?.onGateRequired !== 'function') {
        throw new TypeError('complianceGate needs onGateRequired: the function that evaluates the criteria of a gate');
    }
    return async (step, output, ctx) => {
        const gate = step.gate;
        if (!gate?.criteria?.length) return;
        if (!gate.evaluator) {
            // A person who approves the step weighs the criteria; otherwise nobody would, and the gate would pass everything.
            if (gate.approval === 'human') return;
            ctx.record('gate_failed', 'gate cannot be evaluated: no evaluator in the flow');
            throw new ComplianceGateError(`gate for step "${step.id}" declares criteria but the flow names no evaluator: refusing to let the step through`);
        }
        ctx.record('gate_evaluation_started');
        const compliance = new ComplianceGate({
            stepId: step.id,
            flowId: ctx.flow,
            runId: ctx.runId,
            executor: step.agent,
            criteria: gate.criteria,
            evidenceMode: gate.evidence ?? 'optional',
            ...(opts.audit ? { audit: opts.audit } : {}),
        });
        await opts.onGateRequired(compliance, step, output);
        if (opts.reflection) {
            try { opts.reflection.recordGateOutcome(compliance.getRecord()).catch(() => undefined); } catch { /* best effort */ }
        }
        if (compliance.verdict !== 'passed') {
            ctx.record('gate_failed', `verdict: ${compliance.verdict}`);
            throw new ComplianceGateError(`gate for step "${step.id}" did not pass — verdict: ${compliance.verdict}`);
        }
        ctx.record('gate_passed');
    };
}
