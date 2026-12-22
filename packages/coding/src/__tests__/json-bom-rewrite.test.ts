import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SlashCommandRegistry } from '@backendkit-labs/agent-core';
import { isProjectTrusted, trustProject, untrustProject, trustFilePath } from '../cli/trust/workspace-trust';
import { registerBuiltinCommands } from '../cli/commands/builtin';
import { SkillManager } from '../cli/skills/manager';
import { PersistentMemory } from '../store/PersistentMemory';

// Files the framework reads and then rewrites. Saved with a UTF-8 BOM (PowerShell 5 `Set-Content -Encoding utf8`, older
// Notepad), they must read as the same JSON: read as empty, the next write would throw away what the user had.
const BOM = '\uFEFF';
const APP = 'bom-rw-test';
let root: string;
let fw: string;
const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bomrw-'));
    // getFrameworkDir reads these: nothing touches the real home.
    process.env.USERPROFILE = join(root, 'home');
    process.env.HOME = join(root, 'home');
    fw = join(root, 'home', `.${APP}`);
});
afterEach(() => {
    jest.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
});
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf-8').replace(/^\uFEFF/, ''));
const project = (name: string) => { const p = join(root, name); mkdirSync(p, { recursive: true }); return p; };

describe('trusted-projects.json saved with a BOM', () => {
    it('the listed project is trusted, and trusting or untrusting another keeps it', () => {
        const a = project('a');
        const b = project('b');
        put(trustFilePath(APP), BOM + JSON.stringify({ version: 1, projects: [a] }));
        expect(isProjectTrusted(APP, a, {})).toMatchObject({ trusted: true, reason: 'listed' });
        trustProject(APP, b);
        expect(isProjectTrusted(APP, a, {}).trusted).toBe(true);
        expect(isProjectTrusted(APP, b, {}).trusted).toBe(true);
        expect(untrustProject(APP, b)).toBe(true);
        expect(isProjectTrusted(APP, a, {}).trusted).toBe(true);
    });

    it('a BOM before something that is not JSON still trusts nobody', () => {
        const a = project('a');
        put(trustFilePath(APP), BOM + `{ projects: [${JSON.stringify(a)}] `);
        expect(isProjectTrusted(APP, a, {})).toMatchObject({ trusted: false, reason: 'untrusted' });
    });
});

describe('/plugin over a config.json saved with a BOM', () => {
    const run = async (input: string) => {
        const registry = new SlashCommandRegistry();
        registerBuiltinCommands(registry);
        const out: string[] = [];
        await registry.dispatch(input, { emit: t => out.push(t), appName: APP, workingDir: root });
        return out.join('\n');
    };
    const config = () => ({
        defaultProvider: 'ollama', providers: { ollama: { apiKey: 'k-file' } },
        mcpServers: [{ name: 'docker', command: 'node', args: ['d.js'] }, { name: 'k8s', command: 'node', args: ['k.js'] }],
    });

    it('list shows the active plugins', async () => {
        put(join(fw, 'config.json'), BOM + JSON.stringify(config()));
        const text = await run('/plugin list');
        expect(text).toContain('docker');
        expect(text).toContain('k8s');
        expect(text).not.toContain('No hay plugins activos');
    });

    it('remove takes out that plugin and keeps the rest of the config', async () => {
        put(join(fw, 'config.json'), BOM + JSON.stringify(config()));
        expect(await run('/plugin remove docker')).toContain('removido');
        const after = readJson(join(fw, 'config.json'));
        expect(after.defaultProvider).toBe('ollama');
        expect(after.providers).toEqual({ ollama: { apiKey: 'k-file' } });
        expect(after.mcpServers.map((s: { name: string }) => s.name)).toEqual(['k8s']);
    });
});

describe('skills/sources.json saved with a BOM', () => {
    it('list shows the installed packs, and uninstalling one keeps the others', async () => {
        const sources = join(fw, 'skills', 'sources.json');
        put(sources, BOM + JSON.stringify([
            { pack: 'packA', source: 'local:/a', installedAt: '2026-01-01' },
            { pack: 'packB', source: 'local:/b', installedAt: '2026-01-01' },
        ]));
        const sm = new SkillManager(APP);
        expect((await sm.list()).map(p => p.pack)).toEqual(['packA', 'packB']);
        await sm.uninstall('packB');
        expect(readJson(sources).map((s: { pack: string }) => s.pack)).toEqual(['packA']);
    });
});

describe('memory.json saved with a BOM', () => {
    it('its keys are read, and setting another keeps them', () => {
        const dir = join(root, 'mem');
        put(join(dir, 'memory.json'), BOM + JSON.stringify({ a: '1' }));
        const mem = new PersistentMemory(dir);
        expect(mem.get('a')).toBe('1');
        mem.set('b', '2');
        expect(readJson(join(dir, 'memory.json'))).toEqual({ a: '1', b: '2' });
    });
});

describe('.audit-report-version.json saved with a BOM', () => {
    it('the version is read, and saving keeps counting from it', async () => {
        const { AuditReportVersionManager } = await import('../pipeline/orchestration/audit/audit-report-version-manager');
        const docs = join(root, 'docs');
        put(join(docs, '.audit-report-version.json'), BOM + JSON.stringify({ major: 2, minor: 3, patch: 4, lastUpdated: '2026-01-01', reportCount: 9 }));
        const vm = new AuditReportVersionManager(docs);
        await vm.load();
        expect(vm.getVersionString()).toContain('2.3.4');
        await vm.save();
        expect(readJson(join(docs, '.audit-report-version.json'))).toMatchObject({ major: 2, minor: 3, patch: 4, reportCount: 9 });
    });
});

describe('agents/<id>.json saved with a BOM, at the next seed', () => {
    it('the prompt the user customized in <id>.md is kept, not replaced by the built-in one', async () => {
        const { runGlobalSeed } = await import('../cli/bootstrap/GlobalSeed');
        const agent = { id: 'helper', name: 'helper', icon: 'h', description: 'd', systemPrompt: 'FACTORY PROMPT', allowedTools: ['read_file'] };
        await runGlobalSeed(APP, root, { agents: [agent] });
        const dir = join(fw, 'agents');
        writeFileSync(join(dir, 'helper.md'), 'MY CUSTOM PROMPT');
        writeFileSync(join(dir, 'helper.json'), BOM + readFileSync(join(dir, 'helper.json'), 'utf-8')); // re-saved from PowerShell 5
        await runGlobalSeed(APP, root, { agents: [agent] });
        expect(readFileSync(join(dir, 'helper.md'), 'utf-8')).toBe('MY CUSTOM PROMPT');
    });
});
