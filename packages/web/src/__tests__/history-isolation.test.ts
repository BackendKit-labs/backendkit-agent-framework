import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { WebSocket } from 'ws';
import { createBaseEngine, type LLMMessage, type LLMProvider, type Transport } from '@backendkit-labs/agent-core';
import { TriggerBus } from '../trigger/TriggerBus';
import { SessionManager } from '../session/SessionManager';

/**
 * A fired trigger and a new session start from an empty conversation. An engine that keeps its history on disk
 * (`historyPath`, as the coding engine does) used to hand each of them the conversation of the ones before, whoever
 * started them.
 */
function recording(seen: string[]): LLMProvider {
    return { async chat(messages: LLMMessage[], _t, cb) {
        seen.push(...messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))));
        cb.onChunk?.('ok');
        cb.onDone({ role: 'assistant', content: 'ok' });
    } };
}

describe('a trigger or a new session does not get the conversation of earlier ones', () => {
    let dir: string;
    let historyPath: string;
    const seen: string[] = [];
    const engine = (transport: Transport) => createBaseEngine({
        requireAgentIdentity: false,
        providers: { mock: recording(seen) }, defaultProvider: 'mock',
        agents: [{ id: 'a', name: 'A', icon: 'A', description: 'a', systemPrompt: 'Answer.', allowedTools: [] }], defaultAgent: 'a',
        tools: [], transport, workingDir: dir, historyPath,
    });

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'web-history-'));
        historyPath = join(dir, 'history.json');
        writeFileSync(historyPath, JSON.stringify([
            { role: 'user', content: 'my card is 4111-ANOTHER-CALLER' },
            { role: 'assistant', content: 'noted' },
        ]));
        seen.length = 0;
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('a fired trigger', async () => {
        const bus = new TriggerBus((_id, transport) => engine(transport));
        await (bus as any).fire({ name: 'nightly', buildPrompt: () => 'check the queue' });
        expect(seen.join('\n')).toContain('check the queue');
        expect(seen.join('\n')).not.toContain('ANOTHER-CALLER');
    });

    it('a new session', async () => {
        const socket = { on: () => undefined, send: () => undefined, close: () => undefined, readyState: 1 } as unknown as WebSocket;
        const sessions = new SessionManager({ engineFactory: (_id: string, transport: Transport) => engine(transport) });
        const session = sessions.create(socket);
        await session.engine.run('hello');
        expect(seen.join('\n')).toContain('hello');
        expect(seen.join('\n')).not.toContain('ANOTHER-CALLER');
    });
});
