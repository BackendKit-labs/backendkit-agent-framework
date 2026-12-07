import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createCodingEngine } from '../index';
import { Orchestrator } from '../pipeline';

/**
 * `disablePersistence: true` is what a served engine is told to use (Agents as services), so it must leave nothing on disk:
 * not the home folder (`~/.{appName}`: seeded agents and skills, project memory, learning), not the project (`AGENT.md`,
 * `.{appName}/agents`). It used to seed the home folder and the project on every engine built.
 */
function filesUnder(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .map((e) => path.relative(dir, path.join(e.parentPath ?? (e as unknown as { path: string }).path, e.name)));
}

describe('createCodingEngine with disablePersistence writes nothing to disk', () => {
    let home: string;
    let project: string;
    const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-nopersist-home-'));
        project = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-nopersist-project-'));
        process.env.USERPROFILE = home;
        process.env.HOME = home;
    });
    afterEach(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(project, { recursive: true, force: true });
    });

    it.each([
        ['without orchestration', false],
        ['with orchestration (learning on)', true],
    ])('%s: neither the home folder nor the project gets a file', async (_name, orchestration) => {
        const engine = createCodingEngine({
            providers: { ollama: {} } as never, defaultProvider: 'ollama',
            workingDir: project, appName: 'nopersist', trustedProject: true,
            disablePersistence: true, orchestration, requireAgentIdentity: false,
        });
        expect(engine).toBeDefined();
        // The seed ran fire-and-forget: give it time to land if it still runs.
        await new Promise((r) => setTimeout(r, 300));
        expect(filesUnder(home)).toEqual([]);
        expect(filesUnder(project)).toEqual([]);
    });

    it('with orchestration, the audit of a run (a gate with a finding, the sprint closed) is not written either', async () => {
        const connect = jest.spyOn(Orchestrator.prototype, 'connectLearning');
        createCodingEngine({
            providers: { ollama: {} } as never, defaultProvider: 'ollama',
            workingDir: project, appName: 'nopersist', disablePersistence: true, orchestration: true, requireAgentIdentity: false,
        });
        const orchestrator = connect.mock.contexts.at(-1) as Orchestrator;
        connect.mockRestore();
        const reporter = orchestrator.getAuditReporter();
        const finding = { id: 'f1', hallazgo: 'unsafe eval', severidad: 'high', dimension: 'security', agenteResponsable: 'security' };
        await reporter.recordGate('security', 'security', 'NO-GO', [finding as never]);
        await reporter.recordGate('lint', 'general', 'GO', [], undefined, undefined, true);
        await reporter.generateLessonsMemo();
        await reporter.generateDailySilentGatesReport();
        await reporter.completeSprint({ name: 'run' } as never);
        expect(filesUnder(home)).toEqual([]);
        expect(filesUnder(project)).toEqual([]);
    });

    it('marking a finding resolved does not rewrite a report already on disk', async () => {
        const connect = jest.spyOn(Orchestrator.prototype, 'connectLearning');
        createCodingEngine({
            providers: { ollama: {} } as never, defaultProvider: 'ollama',
            workingDir: project, appName: 'nopersist', disablePersistence: true, orchestration: true, requireAgentIdentity: false,
        });
        const reporter = (connect.mock.contexts.at(-1) as Orchestrator).getAuditReporter();
        connect.mockRestore();
        const audits = reporter.getAuditsDir();
        fs.mkdirSync(audits, { recursive: true });
        const report = path.join(audits, 'gate-security-v1.0.1.md');
        fs.writeFileSync(report, '| f1 | unsafe eval |');
        await reporter.recordGate('security', 'security', 'NO-GO', [{ id: 'f1', hallazgo: 'unsafe eval in a.ts', evidencia: 'a.ts', severidad: 'high' } as never]);
        expect(await reporter.markFindingResolved('f1', 'abc123')).toBe(true);
        await reporter.markFindingsResolvedByFiles('def456', ['a.ts']);
        expect(fs.readFileSync(report, 'utf-8')).toBe('| f1 | unsafe eval |');
    });

    it('the agents a person put in the home folder still load (reading configuration is not persisting)', () => {
        const agents = path.join(home, '.nopersist', 'agents');
        fs.mkdirSync(agents, { recursive: true });
        fs.writeFileSync(path.join(agents, 'mine.json'), JSON.stringify({
            id: 'mine', name: 'Mine', icon: 'M', description: 'my agent', allowedTools: [],
        }));
        fs.writeFileSync(path.join(agents, 'mine.md'), 'You are mine.');
        const engine = createCodingEngine({
            providers: { ollama: {} } as never, defaultProvider: 'ollama',
            workingDir: project, appName: 'nopersist', disablePersistence: true, requireAgentIdentity: false,
        });
        expect(() => engine.switchAgent('mine')).not.toThrow();
    });
});
