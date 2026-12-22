import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWrite } from '../shared/utils/atomic-write';
import { withFileLock } from '../shared/utils/file-lock';
import type { ApprovedRule, LessonStore, RuleStore, TaughtLesson } from './types';

export class MemoryRuleStore implements RuleStore {
    private readonly items = new Map<string, ApprovedRule>();

    async add(rule: ApprovedRule): Promise<void> { this.items.set(rule.id, rule); }
    async list(): Promise<ApprovedRule[]> { return [...this.items.values()]; }
    async remove(id: string): Promise<boolean> { return this.items.delete(id); }
}

/**
 * Approved rules in one JSON file, written atomically. A change (read, edit, write back) holds the file's lock, in the
 * process and across processes: two approvals at the same time both stay (audit D-03). A file that cannot be parsed
 * makes `list` throw, on purpose: read as empty, the next `add` would write over every approved rule.
 */
export class FileRuleStore implements RuleStore {
    constructor(private readonly path: string) {}

    /**
     * The parsed file, kept while its mtime and size stay the same. The learning policy reads the rules on every tool call:
     * parsing the file each time was the cost (audit B-15). A change by another process changes the mtime and is seen.
     */
    private cache?: { mtimeMs: number; size: number; rules: ApprovedRule[] };

    async add(rule: ApprovedRule): Promise<void> {
        await withFileLock(this.path, async () => {
            const all = (await this.readFresh()).filter(r => r.id !== rule.id);
            await this.write([...all, rule]);
        });
    }

    async list(): Promise<ApprovedRule[]> {
        let st: { mtimeMs: number; size: number };
        try { st = await fs.stat(this.path); }
        catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') { this.cache = undefined; return []; }
            throw err;
        }
        if (this.cache && this.cache.mtimeMs === st.mtimeMs && this.cache.size === st.size) return structuredClone(this.cache.rules);
        const rules = await this.readFresh();
        this.cache = { mtimeMs: st.mtimeMs, size: st.size, rules };
        return structuredClone(rules);
    }

    /** The file as it is now, never the cache: what a change under the lock builds on. */
    private async readFresh(): Promise<ApprovedRule[]> {
        try {
            const parsed = JSON.parse((await fs.readFile(this.path, 'utf8')).replace(/^\uFEFF/, ''));
            return Array.isArray(parsed) ? parsed as ApprovedRule[] : [];
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw err;
        }
    }

    async remove(id: string): Promise<boolean> {
        return withFileLock(this.path, async () => {
            const all = await this.readFresh();
            const rest = all.filter(r => r.id !== id);
            if (rest.length === all.length) return false;
            await this.write(rest);
            return true;
        });
    }

    private async write(rules: ApprovedRule[]): Promise<void> {
        await fs.mkdir(dirname(this.path), { recursive: true });
        await atomicWrite(this.path, JSON.stringify(rules, null, 2));
        this.cache = undefined;
    }
}

export class MemoryLessonStore implements LessonStore {
    private readonly items = new Map<string, TaughtLesson>();

    async add(lesson: TaughtLesson): Promise<void> { this.items.set(lesson.id, lesson); }
    async list(): Promise<TaughtLesson[]> { return [...this.items.values()]; }
    async remove(id: string): Promise<boolean> { return this.items.delete(id); }
}

/** Taught lessons in one JSON file, written atomically, changed under the file's lock (see FileRuleStore). */
export class FileLessonStore implements LessonStore {
    constructor(private readonly path: string) {}

    async add(lesson: TaughtLesson): Promise<void> {
        await withFileLock(this.path, async () => {
            const all = (await this.list()).filter(l => l.id !== lesson.id);
            await this.write([...all, lesson]);
        });
    }

    async list(): Promise<TaughtLesson[]> {
        try {
            const parsed = JSON.parse((await fs.readFile(this.path, 'utf8')).replace(/^\uFEFF/, ''));
            return Array.isArray(parsed) ? parsed as TaughtLesson[] : [];
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw err;
        }
    }

    async remove(id: string): Promise<boolean> {
        return withFileLock(this.path, async () => {
            const all = await this.list();
            const rest = all.filter(l => l.id !== id);
            if (rest.length === all.length) return false;
            await this.write(rest);
            return true;
        });
    }

    private async write(lessons: TaughtLesson[]): Promise<void> {
        await fs.mkdir(dirname(this.path), { recursive: true });
        await atomicWrite(this.path, JSON.stringify(lessons, null, 2));
    }
}
