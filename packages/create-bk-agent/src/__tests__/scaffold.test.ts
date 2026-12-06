import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GENERATED_DEP_RANGES, scaffold } from '../scaffold';
import { validateProjectName } from '../prompts';
import type { ArchitectureId, DeployMode, ProviderId, UserChoices } from '../prompts';

const PACKAGES = path.resolve(__dirname, '../../..');
const TEMPLATES = path.join(PACKAGES, 'templates');

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-scaffold-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const choices = (over: Partial<UserChoices> = {}): UserChoices => ({
    projectName: 'my-agent', architecture: 'minimal', skillPacks: [], deployMode: undefined, provider: 'anthropic', ...over,
});
const gen = (over: Partial<UserChoices> = {}) => {
    const dir = path.join(root, over.projectName ?? 'my-agent');
    scaffold(choices(over), dir);
    return dir;
};
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf-8'));
const read = (p: string) => fs.readFileSync(p, 'utf-8');

describe('scaffold', () => {
    it.each(['minimal', 'single', 'multi-agent', 'coding', 'autonomous', 'enterprise'] as ArchitectureId[])(
        '%s: produces a project with the chosen package name and a src dir', (architecture) => {
            const dir = gen({ architecture, deployMode: 'repl', vaultPath: '/vault' });
            expect(readJson(path.join(dir, 'package.json')).name).toBe('my-agent');
            expect(fs.existsSync(path.join(dir, 'src'))).toBe(true);
        });

    // agent-core 0.51 refuses a tool that may change something when nobody can be asked. These two templates give their
    // agents such tools (write_file/edit_file/run_command; write_knowledge), so the engine they build must say who decides.
    it('coding: the generated agent asks in the terminal before a tool that may change something', () => {
        const src = read(path.join(gen({ architecture: 'coding' }), 'src', 'index.ts'));
        expect(src).toMatch(/createCodingEngine\(\{[\s\S]*onToolApproval:[\s\S]*\}\);/);
    });

    it('enterprise: the generated engine has a policy that lets write_knowledge through', () => {
        const src = read(path.join(gen({ architecture: 'enterprise', deployMode: 'repl', vaultPath: '/vault' }), 'src', 'engine.ts'));
        expect(src).toMatch(/new AgentEngine\(\{[\s\S]*\n\s+policy,\s*\n[\s\S]*\}\);/);
        expect(src).toMatch(/const allowed = new Set\(\['write_knowledge'/);
        // The rest asks, so an approver given to the engine decides; a `deny` would win over any approver.
        expect(src).toMatch(/: \{ effect: 'ask', reason:/);
        expect(src).not.toMatch(/effect: 'deny'/);
    });

    it('refuses to overwrite an existing directory', () => {
        const dir = path.join(root, 'taken');
        fs.mkdirSync(dir);
        expect(() => scaffold(choices({ projectName: 'taken' }), dir)).toThrow(/already exists/);
    });

    it('a server deploy mode for a terminal-only template is refused, not ignored (audit B-27)', () => {
        expect(() => gen({ architecture: 'coding', deployMode: 'mcp-http' })).toThrow(/has no "mcp-http" mode/);
        expect(() => gen({ architecture: 'coding', deployMode: 'repl', projectName: 'ok-coding' })).not.toThrow();
    });

    it('fails clearly for an unknown architecture', () => {
        expect(() => gen({ architecture: 'nope' as ArchitectureId })).toThrow(/Base template not found: nope/);
    });

    describe('.env', () => {
        it.each<[ProviderId, string, string | null]>([
            ['anthropic', 'ANTHROPIC_API_KEY=', null],
            ['openai',    'OPENAI_API_KEY=',    'https://api.openai.com/v1'],
            ['deepseek',  'LLM_API_KEY=',       'https://api.deepseek.com/v1'],
            ['ollama',    'OLLAMA_BASE_URL=',   null],
        ])('%s writes its key var and the right base URL', (provider, keyVar, baseUrl) => {
            const dir = gen({ provider });
            const env = read(path.join(dir, '.env'));
            expect(env).toContain(keyVar);
            expect(env).toContain(`LLM_PROVIDER=${provider}`);
            if (baseUrl) expect(env).toContain(`LLM_BASE_URL=${baseUrl}`);
            else expect(env).not.toContain('LLM_BASE_URL');
        });

        it('enterprise injects the vault path', () => {
            const dir = gen({ architecture: 'enterprise', deployMode: 'repl', vaultPath: '/my/vault' });
            expect(read(path.join(dir, '.env'))).toMatch(/^VAULT_PATH=\/my\/vault$/m);
        });
    });

    describe('deploy modes (layered architectures)', () => {
        const pkg = (deployMode: DeployMode) => readJson(path.join(gen({ architecture: 'single', deployMode }), 'package.json'));

        it('mcp-http / mcp-stdio / hybrid depend on mcp-server at the current range', () => {
            for (const mode of ['mcp-http', 'mcp-stdio', 'hybrid'] as DeployMode[]) {
                fs.rmSync(path.join(root, 'my-agent'), { recursive: true, force: true });
                expect(pkg(mode).dependencies['@backendkit-labs/mcp-server']).toBe(GENERATED_DEP_RANGES['@backendkit-labs/mcp-server']);
            }
        });

        it('library drops dev/start/server scripts; repl drops server', () => {
            const lib = pkg('library');
            for (const s of ['dev', 'start', 'server']) expect(lib.scripts?.[s]).toBeUndefined();
            fs.rmSync(path.join(root, 'my-agent'), { recursive: true, force: true });
            expect(pkg('repl').scripts?.server).toBeUndefined();
        });

        it('enterprise + web brings the server its scripts run, and agent-web (audit B-25)', () => {
            const dir = gen({ architecture: 'enterprise', deployMode: 'web', vaultPath: '/vault' });
            const p = readJson(path.join(dir, 'package.json'));
            expect(p.scripts.dev).toBe('ts-node src/server.ts');
            expect(fs.existsSync(path.join(dir, 'src', 'server.ts'))).toBe(true);
            expect(read(path.join(dir, 'src', 'server.ts'))).toContain("from './engine'");
            expect(p.dependencies['@backendkit-labs/agent-web']).toBe(GENERATED_DEP_RANGES['@backendkit-labs/agent-web']);
        });
    });

    it('skill packs append a marked comment block to engine.ts', () => {
        const dir = gen({ architecture: 'single', deployMode: 'repl', skillPacks: ['node', 'docker'] });
        const engine = path.join(dir, 'src', 'engine.ts');
        expect(fs.existsSync(engine)).toBe(true);
        const text = read(engine);
        expect(text).toContain('Skill pack: node');
        expect(text).toContain('Skill pack: docker');
    });

});

describe('validateProjectName', () => {
    it.each(['my-agent', 'agent_1', 'a.b', 'x'])('accepts %p', (n) => {
        expect(validateProjectName(n)).toBe(true);
    });
    it.each([
        [''], [' '], ['My Agent'], ['UPPER'], ['../escape'], ['a/b'], ['a\\b'], ['.hidden'], ['-lead'],
        ['node_modules'], ['x'.repeat(215)], ['trailing '],
    ])('rejects %p', (n) => {
        expect(validateProjectName(n)).not.toBe(true);
    });
});

/** Caret range check, npm semantics: in 0.x ^0.a.b only covers 0.a.*. */
function caretSatisfied(range: string, version: string): boolean {
    const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
    const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
    if (!m || !v) return false;
    const [rM, rm, rp] = m.slice(1).map(Number);
    const [vM, vm, vp] = v.slice(1).map(Number);
    if (vM !== rM) return false;
    if (rM === 0) return vm === rm && vp >= rp;
    return vm > rm || (vm === rm && vp >= rp);
}

describe('generated projects depend on the framework versions in this repo', () => {
    const workspace: Record<string, string> = {};
    for (const d of fs.readdirSync(PACKAGES)) {
        const f = path.join(PACKAGES, d, 'package.json');
        if (fs.existsSync(f)) { const p = readJson(f); if (p.name) workspace[p.name] = p.version; }
    }

    const templatePackageJsons: string[] = [];
    (function walk(d: string) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            if (e.name === 'node_modules') continue;
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p); else if (e.name === 'package.json') templatePackageJsons.push(p);
        }
    })(TEMPLATES);

    it('finds the templates', () => { expect(templatePackageJsons.length).toBeGreaterThan(5); });

    it.each(templatePackageJsons.map(f => [path.relative(TEMPLATES, f), f]))('%s ranges include the workspace version', (_rel, file) => {
        const pkg = readJson(file as string);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies } as Record<string, string>;
        const stale = Object.entries(deps)
            .filter(([name]) => name.startsWith('@backendkit-labs/') && workspace[name])
            .filter(([name, range]) => !caretSatisfied(range, workspace[name]))
            .map(([name, range]) => `${name}@${range} (workspace ${workspace[name]})`);
        expect(stale).toEqual([]);
    });

    it('ranges injected by scaffold.ts include the workspace version', () => {
        for (const [name, range] of Object.entries(GENERATED_DEP_RANGES)) {
            expect(caretSatisfied(range, workspace[name])).toBe(true);
        }
    });
});
