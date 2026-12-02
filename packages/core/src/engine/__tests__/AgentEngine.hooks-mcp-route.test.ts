import { join } from 'node:path';
import { AgentEngine } from '../AgentEngine';
import { MCPClientManager } from '../../mcp/MCPClientManager';
import type { EngineHooks } from '../../governance/hooks';
import type { LLMMessage, LLMProvider } from '../../types';
import { buildRegistries, createMockTransport, testAgent } from '../../__tests__/helpers';

/**
 * A turn that matches an MCP route (a keyword that sends it straight to an MCP tool, or to the agent that wraps an MCP server)
 * is still a turn: the hooks of the turn run on it as on any other. Before, the route returned before the hooks' context
 * existed, so beforeRun, systemPrompt, afterTurn and afterRun were skipped, and with them the lessons of `learning` and the
 * sections of `instructionSources`, which reach the prompt through a hook.
 *
 * The MCP server is a real process over stdio (fixtures/echo-mcp-server.cjs), not a fake of the SDK.
 */

const SERVER = join(__dirname, 'fixtures', 'echo-mcp-server.cjs');

function recordingProvider(answer: string) {
    const seen: LLMMessage[][] = [];
    const provider: LLMProvider = {
        async chat(messages, _tools, cb) {
            seen.push(messages);
            cb.onChunk?.(answer);
            cb.onDone({ role: 'assistant', content: answer });
        },
    };
    return { provider, seen };
}

function recordingHook() {
    const calls: string[] = [];
    const hook: EngineHooks = {
        name: 'house',
        beforeRun: (ctx) => { calls.push(`beforeRun:${ctx.input}`); ctx.state.set('seen', true); },
        systemPrompt: (ctx, profile) => { calls.push(`systemPrompt:${profile.id}:${ctx.state.get('seen') === true}`); return 'HOUSE RULE: never promise a date.'; },
        beforeTool: (_ctx, call) => { calls.push(`beforeTool:${call.tool.name}`); },
        afterTool: (_ctx, call, result) => { calls.push(`afterTool:${call.tool.name}:${result.success}`); },
        afterTurn: (_ctx, turn) => { calls.push(`afterTurn:${turn.profile.id}`); },
        afterRun: (_ctx, result) => { calls.push(`afterRun:${result.text}`); },
    };
    return { hook, calls };
}

async function build(mode: 'agent' | 'tools') {
    const { provider, seen } = recordingProvider('the echo agent answered');
    const { agents, tools, providers } = buildRegistries(provider, testAgent);
    const mcpManager = new MCPClientManager([
        mode === 'agent'
            ? { name: 'echo', command: process.execPath, args: [SERVER], mode: 'agent', triggers: ['ask echo'] }
            : { name: 'echo', command: process.execPath, args: [SERVER], toolTriggers: { 'ping echo': 'echo' } },
    ]);
    const { hook, calls } = recordingHook();
    const { transport, events } = createMockTransport();
    const engine = new AgentEngine({
        requireAgentIdentity: false, allowUngovernedTools: true,
        model: { provider: 'mock', id: 'mock' }, agents, tools, providers,
        defaultProvider: 'mock', transport, defaultAgentId: 'test-agent',
        mcpManager, hooks: [hook],
    });
    return { engine, seen, calls, events, mcpManager };
}

describe('AgentEngine — the hooks of a turn run on a turn that matches an MCP route', () => {
    it('a route to the MCP agent: beforeRun, systemPrompt (in the prompt the model gets), afterTurn and afterRun', async () => {
        const { engine, seen, calls, mcpManager } = await build('agent');
        try {
            const result = await engine.run('ask echo about the weather');

            expect(seen).toHaveLength(1);
            const system = seen[0].find(m => m.role === 'system')?.content ?? '';
            expect(system).toContain('HOUSE RULE: never promise a date.');
            expect(calls).toEqual([
                'beforeRun:ask echo about the weather',
                'systemPrompt:echo:true',
                'afterTurn:echo',
                'afterRun:the echo agent answered',
            ]);
            expect(result.text).toBe('the echo agent answered');
        } finally {
            await mcpManager.disconnect();
        }
    }, 30_000);

    it('a route straight to an MCP tool: beforeRun, the tool hooks and afterRun; no model is called', async () => {
        const { engine, seen, calls, mcpManager } = await build('tools');
        try {
            const result = await engine.run('ping echo now');

            expect(seen).toHaveLength(0);
            expect(result.toolCalls.map(c => `${c.name}:${c.success}`)).toEqual(['mcp__echo__echo:true']);
            expect(calls[0]).toBe('beforeRun:ping echo now');
            expect(calls).toContain('beforeTool:mcp__echo__echo');
            expect(calls).toContain('afterTool:mcp__echo__echo:true');
            expect(calls[calls.length - 1]).toMatch(/^afterRun:echo\(ping echo now\) from pid \d+$/);
            expect(calls.filter(c => c.startsWith('beforeRun') || c.startsWith('afterRun'))).toHaveLength(2);
        } finally {
            await mcpManager.disconnect();
        }
    }, 30_000);
});
