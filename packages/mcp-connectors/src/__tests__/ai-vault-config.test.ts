/** Audit 2026-11-26, C-15: no personal default for the vault, and numbers that do not parse are refused. */
import { readAiVaultConfig } from '../ai-vault/tools.js';

describe('ai-vault configuration', () => {
    it('needs AI_VAULT_PATH: there is no default', () => {
        expect(() => readAiVaultConfig({})).toThrow(/AI_VAULT_PATH is required/);
        expect(() => readAiVaultConfig({ AI_VAULT_PATH: '  ' })).toThrow(/AI_VAULT_PATH is required/);
    });

    it('refuses a top-k or a min score that is not a valid number, instead of searching with NaN', () => {
        expect(() => readAiVaultConfig({ AI_VAULT_PATH: '/v', AI_TOP_K: 'five' })).toThrow(/AI_TOP_K/);
        expect(() => readAiVaultConfig({ AI_VAULT_PATH: '/v', AI_TOP_K: '0' })).toThrow(/AI_TOP_K/);
        expect(() => readAiVaultConfig({ AI_VAULT_PATH: '/v', AI_MIN_SCORE: '2' })).toThrow(/AI_MIN_SCORE/);
    });

    it('takes the defaults for the rest', () => {
        expect(readAiVaultConfig({ AI_VAULT_PATH: '/v' })).toMatchObject({ vaultPath: '/v', topK: 5, minScore: 0.2 });
    });
});
