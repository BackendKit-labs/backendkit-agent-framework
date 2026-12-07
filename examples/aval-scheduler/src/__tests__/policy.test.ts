import type { ToolCall, ToolDefinition } from '@backendkit-labs/agent-core';
import { schedulerPolicy } from '../agent';
import { buildProfile } from '../profile';

const call = (name: string): ToolCall => ({ tool: { name } as ToolDefinition, args: {} });
const principal = { userId: 'tesoreria' } as never;

describe('schedulerPolicy — qué puede ejecutar el agente sin preguntar', () => {
    const policy = schedulerPolicy(buildProfile('k').allowedTools ?? []);

    it('permite las tools de su perfil, pay incluida', async () => {
        for (const name of ['pay', 'check_payment', 'mcp__payments-source__record_payment_outcome']) {
            expect((await policy.decide(principal, call(name))).effect).toBe('allow');
        }
    });

    it('deniega cualquier otra, con un motivo', async () => {
        const d = await policy.decide(principal, call('run_command'));
        expect(d).toEqual({ effect: 'deny', reason: expect.stringContaining('run_command') });
    });
});
