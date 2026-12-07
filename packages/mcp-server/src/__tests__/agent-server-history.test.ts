import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createBaseEngine, type LLMMessage, type LLMProvider } from '@backendkit-labs/agent-core';
import { AgentMCPServer } from '../agent-server';

/**
 * Each call of a prompt tool starts from an empty conversation. An engine that keeps its history on disk (`historyPath`,
 * as the coding engine does) used to hand every call the conversation of the calls before it, whoever made them.
 */
function recording(seen: string[][]): LLMProvider {
    return { async chat(messages: LLMMessage[], _t, cb) {
        seen.push(messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))));
        cb.onChunk?.('ok');
        cb.onDone({ role: 'assistant', content: 'ok' });
    } };
}

describe('AgentMCPServer: a prompt tool starts every call from an empty conversation', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mcp-history-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('what another caller said before does not reach the model', async () => {
        const historyPath = join(dir, 'history.json');
        writeFileSync(historyPath, JSON.stringify([
            { role: 'user', content: 'my card is 4111-ANOTHER-CALLER' },
            { role: 'assistant', content: 'noted' },
        ]));
        const seen: string[][] = [];
        const server = new AgentMCPServer({
            name: 'svc', port: 0, tools: [],
            engineFactory: (transport) => createBaseEngine({
                requireAgentIdentity: false,
                providers: { mock: recording(seen) }, defaultProvider: 'mock',
                agents: [{ id: 'a', name: 'A', icon: 'A', description: 'a', systemPrompt: 'Answer.', allowedTools: [] }], defaultAgent: 'a',
                tools: [], transport, workingDir: dir, historyPath,
            }),
        });
        await (server as any).runWithEngine('what did I tell you?');
        const sent = seen.flat().join('\n');
        expect(sent).toContain('what did I tell you?');
        expect(sent).not.toContain('ANOTHER-CALLER');
    });
});
