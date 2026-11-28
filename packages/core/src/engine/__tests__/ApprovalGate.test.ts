import { ApprovalGate } from '../ApprovalGate';
import type { ToolApprovalDecision } from '../../types';

describe('ApprovalGate — decided by the facts a tool declares', () => {
    const transport = { emit: jest.fn() };
    const writer = { readOnly: false as const };
    const reader = { readOnly: true as const };
    const undeclared = {};
    const installer = {
        readOnly: false as const,
        alwaysAsk: (args: Record<string, unknown>) => typeof args.command === 'string' && args.command.startsWith('install'),
    };
    const call = (name: string, args: unknown = {}) => ({ name, args: JSON.stringify(args) });

    function gate(decisions: ToolApprovalDecision[]) {
        const onToolApproval = jest.fn(async () => decisions.shift() ?? 'approve');
        return { gate: new ApprovalGate({ onToolApproval, transport: transport as never }), onToolApproval };
    }

    it('asks for every tool that does not declare readOnly: true, one that declares nothing included (ADR-0009)', async () => {
        const { gate: g, onToolApproval } = gate([]);
        await g.check(call('write'), 'a', undefined, writer);
        expect(onToolApproval).toHaveBeenCalledTimes(1);
        await g.check(call('read'), 'a', undefined, reader);
        expect(onToolApproval).toHaveBeenCalledTimes(1);      // a read never asks
        await g.check(call('other'), 'a', undefined, undeclared);
        await g.check(call('write_file'), 'a');               // a tool with no facts at all asks too
        expect(onToolApproval).toHaveBeenCalledTimes(3);
    });

    it('after "approve all", ordinary tool calls stop asking', async () => {
        const { gate: g, onToolApproval } = gate(['approve_all']);
        expect(await g.check(call('write'), 'a', undefined, writer)).toBe('run');
        expect(await g.check(call('write'), 'a', undefined, writer)).toBe('run');
        expect(onToolApproval).toHaveBeenCalledTimes(1);
    });

    it('a call the tool flags with alwaysAsk is asked even after "approve all"', async () => {
        const { gate: g, onToolApproval } = gate(['approve_all', 'approve']);
        await g.check(call('write'), 'a', undefined, writer); // approve all
        expect(await g.check(call('sh', { command: 'install foo' }), 'a', undefined, installer)).toBe('run');
        expect(onToolApproval).toHaveBeenCalledTimes(2);
    });

    it('a rejected alwaysAsk call is rejected even after "approve all"', async () => {
        const { gate: g } = gate(['approve_all', 'reject']);
        await g.check(call('write'), 'a', undefined, writer);
        expect(await g.check(call('sh', { command: 'install evil' }), 'a', undefined, installer)).toBe('rejected');
    });

    it('does not ask about an unflagged call after "approve all"', async () => {
        const { gate: g, onToolApproval } = gate(['approve_all']);
        await g.check(call('write'), 'a', undefined, writer);
        expect(await g.check(call('sh', { command: 'test' }), 'a', undefined, installer)).toBe('run');
        expect(onToolApproval).toHaveBeenCalledTimes(1);
    });

    it('a tool that declares nothing asks, and "approve all" covers it (ADR-0009)', async () => {
        const { gate: g, onToolApproval } = gate(['approve_all']);
        expect(await g.check(call('send_invoice', { amount: 10 }), 'a', undefined, undeclared)).toBe('run');
        expect(await g.check(call('send_invoice', { amount: 20 }), 'a', undefined, undeclared)).toBe('run');
        expect(onToolApproval).toHaveBeenCalledTimes(1);
    });

    it('a destructive tool asks every time: "approve all" never covers it (ADR-0009)', async () => {
        const { gate: g, onToolApproval } = gate(['approve_all', 'reject']);
        const pay = { destructive: true as const };
        expect(await g.check(call('pay', { amount: 1 }), 'a', undefined, pay)).toBe('run');
        expect(await g.check(call('pay', { amount: 2 }), 'a', undefined, pay)).toBe('rejected');
        expect(onToolApproval).toHaveBeenCalledTimes(2);
    });
});
