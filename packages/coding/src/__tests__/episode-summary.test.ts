import type { Episode, LLMProvider } from '@backendkit-labs/agent-core';
import { summarizeEpisodes } from '../episode-summary';

const episodes = [
    { content: 'fixed the build', tags: ['ci'] },
    { content: 'added a test', tags: [] },
] as unknown as Episode[];

const provider = (how: 'chunks' | 'done-only' | 'nothing' | 'error'): LLMProvider => ({
    async chat(_m, _t, cb) {
        if (how === 'error') { cb.onError(new Error('boom')); return; }
        if (how === 'chunks') cb.onChunk?.(' the summary ');
        cb.onDone({ role: 'assistant', content: how === 'nothing' ? null : ' the summary ' });
    },
});

describe('summarizeEpisodes', () => {
    it('uses what the provider streams', async () => {
        expect(await summarizeEpisodes(provider('chunks'), episodes)).toBe('the summary');
    });

    it('uses the text of onDone when the provider streams nothing', async () => {
        expect(await summarizeEpisodes(provider('done-only'), episodes)).toBe('the summary');
    });

    it('keeps the episodes when there is no provider, no text, or an error', async () => {
        const joined = 'fixed the build | added a test';
        expect(await summarizeEpisodes(undefined, episodes)).toBe(joined);
        expect(await summarizeEpisodes(provider('nothing'), episodes)).toBe(joined);
        expect(await summarizeEpisodes(provider('error'), episodes)).toBe(joined);
    });
});
