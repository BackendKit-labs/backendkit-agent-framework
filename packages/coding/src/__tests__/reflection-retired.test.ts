import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as core from '@backendkit-labs/agent-core';
import { getProjectDir } from '@backendkit-labs/agent-core';
import { Orchestrator } from '../pipeline';
import { fileInstructionSource } from '../cli/file-sources';

/**
 * SPEC-0019 F7: reflection is retired. What it left on disk is no longer read: the rules it promoted on its own to
 * `~/.{appName}/manifest.yaml` (nobody approved them) and its lessons memo `audits/lecciones-aprendidas.md`. Lessons and
 * approved rules come from the learning module only.
 */
jest.mock('@backendkit-labs/agent-core', () => ({
    ...jest.requireActual('@backendkit-labs/agent-core'),
    createBaseEngine: jest.fn(() => ({})),
}));
jest.mock('../cli/bootstrap/GlobalSeed', () => ({ runGlobalSeed: jest.fn(async () => undefined) }));

import { createCodingEngine } from '../index';

describe('what reflection left on disk is not read', () => {
    let home: string;
    let project: string;
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-noreflect-home-'));
        project = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-noreflect-proj-'));
        process.env.USERPROFILE = home; process.env.HOME = home;
        fs.mkdirSync(path.join(home, '.noreflect'), { recursive: true });
        fs.writeFileSync(path.join(home, '.noreflect', 'manifest.yaml'),
            'policyRules:\n  - if: { domain: billing }\n    then: { requireAgents: [security], note: AUTO-PROMOTED-RULE }\n');
        const audits = path.join(getProjectDir('noreflect', project), 'audits');
        fs.mkdirSync(audits, { recursive: true });
        fs.writeFileSync(path.join(audits, 'lecciones-aprendidas.md'), '# Lecciones\n- LESSON-FROM-REFLECTION\n');
    });
    afterEach(() => {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(project, { recursive: true, force: true });
    });

    it('the orchestrator does not apply the rules reflection promoted to manifest.yaml', async () => {
        const orchestrator = new Orchestrator({ appName: 'noreflect', projectRoot: project });
        const rules = await (orchestrator as any).loadManifestPolicyRules();
        expect(JSON.stringify(rules)).not.toContain('AUTO-PROMOTED-RULE');
    });

    it('the coding engine does not put the lessons memo in the project context', () => {
        createCodingEngine({ providers: { ollama: {} } as never, defaultProvider: 'ollama', workingDir: project, appName: 'noreflect', requireAgentIdentity: false });
        const call = (core.createBaseEngine as jest.Mock).mock.calls.at(-1)![0];
        expect(String(call.projectContext ?? '')).not.toContain('LESSON-FROM-REFLECTION');
    });

    it('the terminal app instruction source does not load it either', async () => {
        const layers = await fileInstructionSource({ appName: 'noreflect', cwd: project }).load({ cwd: project } as never);
        expect(JSON.stringify(layers)).not.toContain('LESSON-FROM-REFLECTION');
    });

    it('createCodingEngine has no reflection option', () => {
        type Orch = Exclude<Parameters<typeof createCodingEngine>[0]['orchestration'], boolean | undefined>;
        // @ts-expect-error the option is gone: TypeScript must reject it (ts-jest fails the suite if it is accepted)
        const options: Orch = { reflection: true };
        expect(options).toBeDefined();
        expect('ReflectionEngine' in core).toBe(false);
    });
});
