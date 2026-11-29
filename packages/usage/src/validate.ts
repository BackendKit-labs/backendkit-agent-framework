import type { UsageReservationRequest } from '@backendkit-labs/agent-core';

/**
 * The same checks the stores of core run (`MemoryUsageStore`, `FileUsageStore`): what a store cannot read it refuses, before it reserves
 * anything. The conformance battery of core holds both copies to the same cases.
 */
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function validateRequest(r: UsageReservationRequest): void {
    if (!r || typeof r !== 'object') throw new Error('usage: a reservation request has to be an object');
    if (typeof r.mandateId !== 'string' || r.mandateId.length === 0) throw new Error('usage: mandateId has to be a non-empty string');
    if (typeof r.key !== 'string' || r.key.length === 0) throw new Error('usage: key has to be a non-empty string');
    if (!Array.isArray(r.amounts)) throw new Error('usage: amounts has to be a list');
    const seen = new Set<string>();
    for (const a of r.amounts) {
        if (!a || typeof a.name !== 'string' || !NAME.test(a.name)) throw new Error(`usage: invalid measure name ${JSON.stringify(a?.name)}`);
        if (seen.has(a.name)) throw new Error(`usage: the measure "${a.name}" appears twice`);
        seen.add(a.name);
        if (!isNumber(a.value)) throw new Error(`usage: the value of "${a.name}" is not a number of 0 or more`);
        if (!isNumber(a.total)) throw new Error(`usage: the total of "${a.name}" is not a number of 0 or more`);
        if (a.windowSeconds !== undefined && !(isNumber(a.windowSeconds) && a.windowSeconds > 0)) throw new Error(`usage: the window of "${a.name}" is not a positive number of seconds`);
    }
    if (r.uses !== undefined) {
        if (!r.uses || !isNumber(r.uses.total)) throw new Error('usage: the total of uses is not a number of 0 or more');
        if (r.uses.windowSeconds !== undefined && !(isNumber(r.uses.windowSeconds) && r.uses.windowSeconds > 0)) throw new Error('usage: the window of uses is not a positive number of seconds');
    }
    if (r.at !== undefined && !(r.at instanceof Date && Number.isFinite(r.at.getTime()))) throw new Error('usage: at has to be a valid Date');
}

export function validateOutcome(how: unknown): asserts how is 'counted' | 'released' {
    if (how !== 'counted' && how !== 'released') throw new Error(`usage: a reservation is settled as counted or released, not ${String(how)}`);
}

export function validateBy(by: { id: string; reason: string }): void {
    if (!by || typeof by.id !== 'string' || !by.id || typeof by.reason !== 'string' || !by.reason) throw new Error('usage: release needs who releases it and why');
}
