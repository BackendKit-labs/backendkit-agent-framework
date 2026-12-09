import { writeFileSync, readFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { atomicWriteSync, withFileLockSync } from '@backendkit-labs/agent-core';

// ── Types ─────────────────────────────────────────────────────────────────────

export type LearningType = 'tool_quirk' | 'skill' | 'project' | 'user' | 'session';
export type LearningScope = 'global' | 'project';
export type LLMFn = (prompt: string) => Promise<string>;

interface Classification {
    type:         LearningType;
    target_agent: string;
    skill_name:   string;
    scope:        LearningScope;
}

export interface RouterCtx {
    projectDir: string;   // ~/.coding-assistant/projects/{key}/
    homeDir:    string;   // ~/.coding-assistant/
    llm:        LLMFn;
    /** Emit a compacting event to show progress bar in display */
    emit?: (phase: 'start' | 'done' | 'fail', label: string) => void;
}

export interface RouteResult {
    type:    LearningType;
    target:  string;
    skipped: boolean;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const KNOWN_AGENTS   = ['data','backend','frontend','infrastructure','qa-engineer','security','architecture','general'];
const MAX_NOTES_BYTES = 1_500;
const MAX_CTX_BYTES   = 4_000;
const MAX_USER_BYTES  = 2_000;

// ── Helpers ───────────────────────────────────────────────────────────────────

function safeRead(path: string): string {
    try { return readFileSync(path, 'utf-8').trim(); } catch { return ''; }
}

/**
 * Appends under the file's lock (re-read, append, write), so another process's note in between is kept. The LLM
 * calls (classify, dedup, compact) stay outside the lock. Returns the file as written.
 */
function appendLocked(path: string, sep: string, entry: string): string {
    mkdirSync(dirname(path), { recursive: true });
    return withFileLockSync(path, () => {
        const existing = safeRead(path);
        const updated = existing ? `${existing}${sep}${entry}` : entry;
        atomicWriteSync(path, updated);
        return updated;
    });
}

/**
 * Over the cap: compacts with the LLM outside the lock, then writes the result only if the file still starts with what
 * was compacted, keeping whatever was appended meanwhile. If someone rewrote it, compaction is skipped: the file stays
 * over the cap until the next note, but nothing is lost.
 */
async function compactIfOver(path: string, written: string, maxBytes: number, label: string, ctx: RouterCtx): Promise<void> {
    if (Buffer.byteLength(written, 'utf-8') <= maxBytes) return;
    const compacted = await compact(written, maxBytes, label, ctx);
    withFileLockSync(path, () => {
        const now = safeRead(path);
        if (now.startsWith(written)) atomicWriteSync(path, compacted + now.slice(written.length));
    });
}

/** Calls the LLM so that one that throws before returning a promise rejects like any other failure. */
const callLLM = (llm: LLMFn, prompt: string): Promise<string> => Promise.resolve().then(() => llm(prompt));

function parseJSON<T>(raw: string, fallback: T): T {
    try {
        const json = raw.match(/\{[\s\S]*\}/)?.[0] ?? raw;
        return JSON.parse(json) as T;
    } catch { return fallback; }
}

// ── LLM helpers ───────────────────────────────────────────────────────────────

async function classify(content: string, llm: LLMFn): Promise<Classification> {
    const prompt = `Classify this learning and respond as JSON only (no markdown).

Categories:
- tool_quirk : specific behavior or limitation of a tool/library/framework
- skill      : reusable step-by-step process worth packaging as a reusable skill
- project    : architectural decision or project-specific fact
- user       : user preference or working style
- session    : ephemeral task info, not worth persisting

Fields required:
- type         : one of the categories
- target_agent : which agent owns this — one of: ${KNOWN_AGENTS.join(', ')}
- skill_name   : if type=skill, suggest a kebab-case name (else empty string "")
- scope        : "global" if applies to all projects | "project" if specific to this one

Learning: "${content.slice(0, 500)}"

JSON only:`;

    const raw = await callLLM(llm, prompt).catch(() => '{}');
    return parseJSON<Classification>(raw, {
        type: 'tool_quirk', target_agent: 'general', skill_name: '', scope: 'global',
    });
}

async function isDuplicate(content: string, existing: string, llm: LLMFn): Promise<boolean> {
    if (!existing.trim()) return false;
    const prompt = `Does the new learning add any information not already present in the existing notes?
Existing (excerpt): "${existing.slice(0, 600)}"
New: "${content.slice(0, 300)}"
JSON only: {"is_duplicate": true or false}`;

    const raw = await callLLM(llm, prompt).catch(() => '{"is_duplicate":false}');
    return parseJSON<{ is_duplicate: boolean }>(raw, { is_duplicate: false }).is_duplicate;
}

async function compact(content: string, maxBytes: number, label: string, ctx: RouterCtx): Promise<string> {
    ctx.emit?.('start', label);
    const prompt = `Compact these notes to under ${Math.floor(maxBytes / 2)} bytes. Keep all distinct facts. Remove redundancy. Output only the compacted text, no preamble:\n\n${content}`;
    const result = await callLLM(ctx.llm, prompt).catch(() => content);
    ctx.emit?.('done', label);
    return result.trim();
}

async function generateSkillMd(content: string, agent: string, name: string, llm: LLMFn): Promise<string> {
    const prompt = `Generate a skill file in .md format with YAML frontmatter. Output the raw file content only, no extra explanation.

Format:
---
name: ${name}
version: 1.0.0
description: <one concise line>
triggers:
  - <keyword1>
  - <keyword2>
agents:
  - ${agent}
---

<Step-by-step instructions derived from this learning, written in markdown>

Learning: "${content.slice(0, 500)}"`;

    const raw = await callLLM(llm, prompt).catch(() => '');
    const cleaned = raw.replace(/^```(?:md|markdown)?\n?/im, '').replace(/```\s*$/m, '').trim();
    return cleaned ||
        `---\nname: ${name}\nversion: 1.0.0\ndescription: ${content.slice(0, 80)}\ntriggers: []\nagents:\n  - ${agent}\n---\n\n${content}\n`;
}

// ── Main router ───────────────────────────────────────────────────────────────

/** A skill name the model proposed, as a plain file name: letters, digits, "-" and "_"; anything else becomes "-". */
export function skillFileName(proposed: unknown): string {
    const slug = typeof proposed === 'string' ? proposed.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) : '';
    return slug || `skill-${Date.now()}`;
}

export async function routeLearning(content: string, ctx: RouterCtx): Promise<RouteResult> {
    const cls = await classify(content, ctx.llm);
    const agent = KNOWN_AGENTS.includes(cls.target_agent) ? cls.target_agent : 'general';

    // session learnings are ephemeral — discard
    if (cls.type === 'session') {
        return { type: 'session', target: 'discarded (ephemeral)', skipped: true };
    }

    if (cls.type === 'tool_quirk') {
        const dir  = cls.scope === 'global'
            ? join(ctx.homeDir, 'agent-notes')
            : join(ctx.projectDir, 'agent-notes');
        const path = join(dir, `${agent}.md`);
        const existing = safeRead(path);

        if (await isDuplicate(content, existing, ctx.llm)) {
            return { type: 'tool_quirk', target: `agent-notes/${agent}.md`, skipped: true };
        }

        const written = appendLocked(path, '\n', `- ${content}`);
        await compactIfOver(path, written, MAX_NOTES_BYTES, `Compacting ${agent} notes`, ctx);
        return { type: 'tool_quirk', target: `agent-notes/${agent}.md`, skipped: false };
    }

    if (cls.type === 'skill') {
        // The model chose this name, and it becomes a file name: keep it a plain name, never a path ("../x").
        const name = skillFileName(cls.skill_name);
        const dir  = cls.scope === 'global'
            ? join(ctx.homeDir, 'skills', 'global')
            : join(ctx.projectDir, 'skills');
        const filePath = join(dir, `${name}.md`);

        if (safeRead(filePath)) {
            return { type: 'skill', target: `skills/${name}.md`, skipped: true };
        }

        ctx.emit?.('start', `Generating skill "${name}"`);
        const md = await generateSkillMd(content, agent, name, ctx.llm);
        ctx.emit?.('done', `Generating skill "${name}"`);
        // Created exclusively: a skill of the same name another process wrote meanwhile is kept.
        mkdirSync(dir, { recursive: true });
        try { writeFileSync(filePath, md, { encoding: 'utf-8', flag: 'wx' }); }
        catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
            return { type: 'skill', target: `skills/${name}.md`, skipped: true };
        }
        return { type: 'skill', target: `skills/${name}.md`, skipped: false };
    }

    if (cls.type === 'project') {
        const path = join(ctx.projectDir, 'memory', 'contexto-proyecto.md');
        const existing = safeRead(path);

        if (await isDuplicate(content, existing, ctx.llm)) {
            return { type: 'project', target: 'contexto-proyecto.md', skipped: true };
        }

        const written = appendLocked(path, '\n\n', content);
        await compactIfOver(path, written, MAX_CTX_BYTES, 'Compacting project context', ctx);
        return { type: 'project', target: 'contexto-proyecto.md', skipped: false };
    }

    if (cls.type === 'user') {
        const path = join(ctx.homeDir, 'USER.md');
        const existing = safeRead(path);

        if (await isDuplicate(content, existing, ctx.llm)) {
            return { type: 'user', target: 'USER.md', skipped: true };
        }

        const written = appendLocked(path, '\n', `- ${content}`);
        await compactIfOver(path, written, MAX_USER_BYTES, 'Compacting user profile', ctx);
        return { type: 'user', target: 'USER.md', skipped: false };
    }

    return { type: 'session', target: 'unclassified/discarded', skipped: true };
}
