/**
 * @description AuditLearningBridge — the audit findings become experiences of the learning module (SPEC-0017 F6):
 * a repeated one proposes a rule that waits for a person. It replaces the Reflection Engine bridge (SPEC-0019 F7).
 */

import type { Learning } from '@backendkit-labs/agent-core';
import { recordAuditFindings } from '../../learning';
import { GateRecord } from './types';

export class AuditLearningBridge {
  private learning: Learning | null = null;

  connectLearning(learning: Learning): void {
    this.learning = learning;
  }

  disconnect(): void {
    this.learning = null;
  }

  get isConnected(): boolean {
    return this.learning !== null;
  }

  /** Records the findings of every gate that has some as experiences. */
  async reportFindings(gates: GateRecord[]): Promise<void> {
    if (!this.learning) return;
    for (const gate of gates) {
      if (gate.hallazgos.length > 0) await recordAuditFindings(this.learning, gate.hallazgos, gate.gate);
    }
  }
}
