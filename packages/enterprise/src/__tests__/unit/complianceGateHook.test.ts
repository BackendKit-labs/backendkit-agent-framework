import { runFlow, parseFlow, MemoryAuditSink } from '@backendkit-labs/agent-core';
import type { StepExecutor } from '@backendkit-labs/agent-core';
import { complianceGate } from '../../flow/complianceGateHook';
import type { GateRecord } from '../../flow/ComplianceGate';

// The compliance gate of a flow is the `gate` of core's `runFlow` (the FlowRunner of this package is gone).

const GATE_FLOW = parseFlow(`
flow: con-gate
trigger: { type: manual }
steps:
  - id: ejecutar
    agent: rrhh
    prompt: "Ejecuta la tarea"
    gate:
      criteria:
        - "Resultado documentado"
        - "Sin errores en Odoo"
      evaluator: auditor
      evidence: required
  - id: siguiente
    agent: onboarding
    after: [ejecutar]
    prompt: "Paso siguiente"
`);

const executor: StepExecutor = { run: async () => ({ content: 'output del paso' }) };

describe('complianceGate: the gate of runFlow', () => {
    it('evaluates the step after it runs, with the step, its output and who executed it; the run completes when it passes', async () => {
        const calls: Array<{ stepId: string; output: string; executor: string; runId: string }> = [];
        const result = await runFlow(GATE_FLOW, {
            executor,
            runId: 'r-1',
            gate: complianceGate({
                onGateRequired: async (gate, step, output) => {
                    const rec = gate.getRecord();
                    calls.push({ stepId: step.id, output, executor: rec.executor, runId: rec.runId });
                    gate.evaluateCriterion(0, 'auditor', true, 'ref-1');
                    gate.evaluateCriterion(1, 'auditor', true, 'ref-2');
                },
            }),
        });
        expect(calls).toEqual([{ stepId: 'ejecutar', output: 'output del paso', executor: 'rrhh', runId: 'r-1' }]);
        expect(result.status).toBe('completed');
        const events = result.transitions.filter(t => t.stepId === 'ejecutar').map(t => t.event);
        expect(events).toContain('gate_evaluation_started');
        expect(events).toContain('gate_passed');
    });

    it('fails the step, and skips what waits for it, when the verdict is not passed', async () => {
        const pending = await runFlow(GATE_FLOW, {
            executor,
            gate: complianceGate({ onGateRequired: async gate => { gate.evaluateCriterion(0, 'auditor', true, 'ev'); } }),
        });
        expect(pending.steps['ejecutar'].status).toBe('failed');
        expect(pending.steps['siguiente'].status).toBe('skipped');
        expect(pending.transitions.some(t => t.stepId === 'ejecutar' && t.event === 'gate_failed')).toBe(true);

        const rejected = await runFlow(GATE_FLOW, {
            executor,
            gate: complianceGate({ onGateRequired: async gate => { gate.reject('auditor', 'output incompleto'); } }),
        });
        expect(rejected.steps['ejecutar'].status).toBe('failed');
    });

    it('fails closed when the gate has criteria no person reviews and the flow names no evaluator', async () => {
        const flow = parseFlow(`
flow: sin-evaluador
trigger: { type: manual }
steps:
  - id: a
    agent: rrhh
    prompt: x
    gate:
      criteria: ["Resultado documentado"]
`);
        const result = await runFlow(flow, {
            executor,
            gate: complianceGate({ onGateRequired: async () => { throw new Error('must not be reached'); } }),
        });
        expect(result.status).toBe('failed');
        expect(result.transitions.some(t => t.stepId === 'a' && t.event === 'gate_failed')).toBe(true);
    });

    it('a step a person approves weighs its criteria with no evaluator: the person is the evaluation', async () => {
        const flow = parseFlow(`
flow: revisado-por-persona
trigger: { type: manual }
steps:
  - id: a
    agent: rrhh
    prompt: x
    gate:
      approval: human
      criteria: ["Revisado por RRHH"]
`);
        let evaluated = false;
        const result = await runFlow(flow, {
            executor,
            approve: async () => true,
            gate: complianceGate({ onGateRequired: async () => { evaluated = true; } }),
        });
        expect(result.status).toBe('completed');
        expect(evaluated).toBe(false);
    });

    it('refuses to be built without onGateRequired (a call from JavaScript), instead of failing every step with a TypeError', () => {
        expect(() => complianceGate({} as never)).toThrow(/onGateRequired/);
    });

    it('records every outcome for learning, pass and fail, and writes each gate event to the audit sink', async () => {
        const records: GateRecord[] = [];
        const audit = new MemoryAuditSink();
        await runFlow(GATE_FLOW, {
            executor,
            gate: complianceGate({
                audit,
                learning: { recordGateOutcome: async r => { records.push(r); } },
                onGateRequired: async gate => { gate.reject('auditor', 'no'); },
            }),
        });
        await runFlow(GATE_FLOW, {
            executor,
            gate: complianceGate({
                learning: { recordGateOutcome: async r => { records.push(r); } },
                onGateRequired: async gate => {
                    gate.evaluateCriterion(0, 'auditor', true, 'ev');
                    gate.evaluateCriterion(1, 'auditor', true, 'ev');
                },
            }),
        });
        expect(records.map(r => r.verdict)).toEqual(['failed', 'passed']);
        expect(audit.events.length).toBeGreaterThan(0);
    });

    it('a learning recorder that fails does not change the verdict', async () => {
        const result = await runFlow(GATE_FLOW, {
            executor,
            gate: complianceGate({
                learning: { recordGateOutcome: async () => { throw new Error('down'); } },
                onGateRequired: async gate => {
                    gate.evaluateCriterion(0, 'auditor', true, 'ev');
                    gate.evaluateCriterion(1, 'auditor', true, 'ev');
                },
            }),
        });
        expect(result.status).toBe('completed');
    });
});
