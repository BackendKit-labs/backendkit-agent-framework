import { readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteSync, withFileLockSync } from '@backendkit-labs/agent-core';
import type { SessionMemoryData } from '@backendkit-labs/agent-core';

/**
 * Key-value memory in `<projectDir>/memory.json`. Several processes can share the file: `set` re-reads it under the
 * file's lock before writing, so a key another process wrote is kept. Reads come from this process's copy, refreshed
 * on every `set` (a key written by another process shows up here after the next `set` or a new instance).
 */
export class PersistentMemory implements SessionMemoryData {
    private data: Record<string, string> = {};
    private readonly filePath: string;

    constructor(projectDir: string) {
        this.filePath = join(projectDir, 'memory.json');
        this.data = this.load();
    }

    get(key: string): string | undefined {
        return this.data[key];
    }

    set(key: string, value: string): void {
        withFileLockSync(this.filePath, () => {
            this.data = { ...this.load(), [key]: value };
            atomicWriteSync(this.filePath, JSON.stringify(this.data, null, 2));
        });
    }

    getAll(): Record<string, string> {
        return { ...this.data };
    }

    private load(): Record<string, string> {
        try { return JSON.parse(readFileSync(this.filePath, 'utf-8').replace(/^\uFEFF/, '')); } catch { return {}; } // first run: start empty
    }
}
