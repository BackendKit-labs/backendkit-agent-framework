import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoader } from '../agents/AgentLoader';
import { loadAgentsFromDir } from '../cli/agent-discovery/AgentPackageLoader';
import { loadFrameworkConfig } from '../cli/bootstrap/config';
import { loadWorkspaces } from '../cli/workspace';

// Windows PowerShell 5 (`Set-Content -Encoding utf8`, `Out-File`) and older Notepad save UTF-8 with a BOM: the file is the same JSON.
const BOM = '\uFEFF';
const APP = 'bom-test';
let root: string;
const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bom-'));
    // getFrameworkDir reads these: nothing touches the real home.
    process.env.USERPROFILE = join(root, 'home');
    process.env.HOME = join(root, 'home');
});
afterEach(() => {
    jest.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(root, { recursive: true, force: true });
});
const put = (dir: string, file: string, text: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, file), text); };
const agent = (id: string) => JSON.stringify({ id, name: id, icon: 'a', description: 'd', systemPrompt: 'p', allowedTools: ['read_file'] });

describe('user-written JSON saved with a UTF-8 BOM reads as without it', () => {
    it('an agent profile in agents/*.json is loaded, not skipped', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const cwd = join(root, 'repo');
        put(join(cwd, `.${APP}`, 'agents'), 'reviewer.json', BOM + agent('reviewer'));
        expect(AgentLoader.load({ appName: APP, cwd, trusted: true, builtins: [] }).map(a => a.id)).toEqual(['reviewer']);
    });

    it('an agent file found by discovery is loaded, not lost', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const dir = join(root, 'agents');
        put(dir, 'helper.json', BOM + agent('helper'));
        expect(loadAgentsFromDir(dir, 'global').map(a => a.id)).toEqual(['helper']);
    });

    it('the framework config.json keeps its values instead of falling back to the defaults', async () => {
        put(join(root, 'home', `.${APP}`), 'config.json', BOM + JSON.stringify({ defaultProvider: 'deepseek', maxIterations: 7 }));
        expect(await loadFrameworkConfig(APP)).toMatchObject({ defaultProvider: 'deepseek', maxIterations: 7 });
    });

    it('workspaces.json keeps its workspaces (a command that loads and saves would otherwise wipe them)', async () => {
        const ws = { api: { projects: [{ name: 'svc', cwd: '/repo/svc' }], active: 'svc' } };
        put(join(root, 'home', `.${APP}`), 'workspaces.json', BOM + JSON.stringify(ws));
        expect(await loadWorkspaces(APP)).toEqual(ws);
    });
});
