import { adaptProviderToLLMClient, type Episode, type LLMProvider } from '@backendkit-labs/agent-core';

/**
 * Summarizes old episodes into one paragraph with the LLM. Without a provider, or when the LLM fails or answers
 * nothing, the episodes come back joined as they are: summarizing must never lose them.
 */
export async function summarizeEpisodes(provider: LLMProvider | undefined, episodes: Episode[]): Promise<string> {
    const joined = episodes.map(e => e.content).join(' | ');
    if (!provider) return joined;
    const list = episodes.map((e, i) =>
        `${i + 1}. ${e.content}${e.tags.length ? ` [${e.tags.join(', ')}]` : ''}`
    ).join('\n');
    const prompt =
        `Summarize these agent experiences into ONE concise paragraph (max 120 words). ` +
        `Preserve key facts, patterns, and outcomes:\n\n${list}`;
    try {
        // The adapter also takes the text from onDone when the provider streams nothing (onChunk is optional).
        const { content } = await adaptProviderToLLMClient(provider).chat([{ role: 'user', content: prompt }]);
        return content?.trim() || joined;
    } catch {
        return joined;
    }
}
