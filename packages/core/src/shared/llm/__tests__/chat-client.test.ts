import { adaptProviderToLLMClient } from '../chat-client';
import type { LLMProvider } from '../../../types';

const provider = (how: 'chunks' | 'done-only' | 'nothing' | 'error'): LLMProvider => ({
    async chat(_m, _t, cb) {
        if (how === 'error') { cb.onError(new Error('boom')); return; }
        if (how === 'chunks') { cb.onChunk?.('hel'); cb.onChunk?.('lo'); }
        cb.onDone({ role: 'assistant', content: how === 'nothing' ? null : 'hello' });
    },
});

describe('adaptProviderToLLMClient', () => {
    it('joins what the provider streams', async () => {
        expect(await adaptProviderToLLMClient(provider('chunks')).chat([{ role: 'user', content: 'hi' }])).toEqual({ content: 'hello' });
    });

    it('takes the text from onDone when the provider streams nothing (onChunk is optional)', async () => {
        expect(await adaptProviderToLLMClient(provider('done-only')).chat([{ role: 'user', content: 'hi' }])).toEqual({ content: 'hello' });
    });

    it('no text at all is null', async () => {
        expect(await adaptProviderToLLMClient(provider('nothing')).chat([{ role: 'user', content: 'hi' }])).toEqual({ content: null });
    });

    it('a provider error is thrown', async () => {
        await expect(adaptProviderToLLMClient(provider('error')).chat([{ role: 'user', content: 'hi' }])).rejects.toThrow('boom');
    });
});
