import type { UsageReservationRequest } from '@backendkit-labs/agent-core';

/**
 * The same checks the stores of core run (`MemoryUsageStore`, `FileUsageStore`): what a store cannot read it refuses, before it reserves
 * anything. The conformance battery of core holds both copies to the same cases.
 */
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
/** An id the shared stores can index and keep as text: non-empty, at most 512 bytes in UTF-8, no NUL. */
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000') && Buffer.byteLength(v, 'utf8') <= 512;
const isNote = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\u0000');

/**
 * Measures are counted in millionths, as whole numbers, as in the stores of core (`toMillionths` there): every store adds exactly and
 * decides alike. A value finer than a millionth counts up, a total down. The largest is what a double holds exactly in millionths.
 */
export const MEASURE_SCALE = 1_000_000;
export const MAX_MEASURE = Math.floor(Number.MAX_SAFE_INTEGER / MEASURE_SCALE);

export function toMillionths(value: number, round: 'up' | 'down'): number {
    const x = value * MEASURE_SCALE;
    const near = Math.round(x);
    // The noise of one multiplication is a few ulps of x: wider would take a genuine fraction (500000.0000004) for noise.
    if (Math.abs(x - near) <= Math.max(1e-9, Math.abs(x) * 8 * Number.EPSILON)) return near;
    return round === 'up' ? Math.ceil(x) : Math.floor(x);
}

export function validateRequest(r: UsageReservationRequest): void {
    if (!r || typeof r !== 'object') throw new Error('usage: a reservation request has to be an object');
    if (!isId(r.mandateId)) throw new Error('usage: mandateId has to be a non-empty string of at most 512 bytes, without NUL');
    if (!isId(r.key)) throw new Error('usage: key has to be a non-empty string of at most 512 bytes, without NUL');
    if (!Array.isArray(r.amounts)) throw new Error('usage: amounts has to be a list');
    const seen = new Set<string>();
    for (const a of r.amounts) {
        if (!a || typeof a.name !== 'string' || !NAME.test(a.name)) throw new Error(`usage: invalid measure name ${JSON.stringify(a?.name)}`);
        if (seen.has(a.name)) throw new Error(`usage: the measure "${a.name}" appears twice`);
        seen.add(a.name);
        if (!isNumber(a.value)) throw new Error(`usage: the value of "${a.name}" is not a number of 0 or more`);
        if (!isNumber(a.total)) throw new Error(`usage: the total of "${a.name}" is not a number of 0 or more`);
        if (a.value > MAX_MEASURE || a.total > MAX_MEASURE) throw new Error(`usage: the value and total of "${a.name}" have to be at most ${MAX_MEASURE}, the largest counted exactly`);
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
    if (!by || !isNote(by.id) || !isNote(by.reason)) throw new Error('usage: release needs who releases it and why, without NUL');
}
