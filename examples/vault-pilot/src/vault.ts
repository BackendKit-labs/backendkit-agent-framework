/**
 * The sample vault ships in `vault/`. Agents can write into a vault (`write_knowledge`), so every run works on a
 * throwaway copy in the temp folder and the sample stays as it is.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ToolPolicy } from '@backendkit-labs/agent-core';

export const SAMPLE_VAULT = resolve(__dirname, '..', 'vault');

export interface Workspace {
  /** The copy of the vault the agents see. */
  vaultPath: string;
  /** Where the search indexes are kept. */
  indexDir: string;
  /** Where per-session memory is kept. */
  sessionsDir: string;
}

export function makeWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'vault-pilot-'));
  const vaultPath = join(root, 'vault');
  cpSync(SAMPLE_VAULT, vaultPath, { recursive: true });
  return { vaultPath, indexDir: join(root, 'index'), sessionsDir: join(root, 'sessions') };
}

/**
 * What the department agents may do with nobody to ask: search (read-only tools) and write notes with `write_knowledge`,
 * which here lands in the throwaway copy that `makeWorkspace` made. Anything else is denied. Since agent-core 0.51 an
 * engine with no policy and no approver refuses every tool that is not `readOnly`, `write_knowledge` included.
 */
export const vaultPilotPolicy: ToolPolicy = {
  decide: (_principal, call) => call.tool.readOnly || call.tool.name === 'write_knowledge'
    ? { effect: 'allow' }
    : { effect: 'deny', reason: `vault-pilot does not run "${call.tool.name}"` },
};
