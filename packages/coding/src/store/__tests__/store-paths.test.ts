/** The store tools declare ownState (SPEC-0049): a name they take must never turn into a path out of the store. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectStore } from '../ProjectStore';
import { routeLearning, skillFileName } from '../LearningRouter';
import { saveAuditTool } from '../../tools/save-audit';

describe('store names never become paths', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bk-paths-')); });
    afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

    it('saveAudit refuses an agent id with a path, and writes nothing', () => {
        const store = Object.create(ProjectStore.prototype) as ProjectStore;
        Object.assign(store, { projectDir: join(dir, 'proj'), homeDir: dir });
        expect(() => store.saveAudit('../../../ws/PWNED', 'x')).toThrow(/invalid agent id/);
        expect(() => store.saveAudit('..\\..\\ws\\PWNED', 'x')).toThrow(/invalid agent id/);
        expect(readdirSync(dir)).toEqual([]);
        mkdirSync(join(dir, 'proj', 'audits'), { recursive: true });
        store.saveAudit('qa-engineer', 'report');
        expect(readdirSync(join(dir, 'proj', 'audits'))).toHaveLength(1);
    });

    it('save_audit rejects an agent id with a path before it runs', async () => {
        await expect(saveAuditTool.execute({ agent_id: '../ws/PWNED', content: 'x' }, {} as never)).rejects.toThrow();
    });

    it('a skill name the model proposes is a plain file name', () => {
        expect(skillFileName('../../../ws/SKILLX')).toBe('ws-SKILLX');
        expect(skillFileName('..\\..\\x')).toBe('x');
        expect(skillFileName('deploy-to-prod')).toBe('deploy-to-prod');
        expect(skillFileName('../..')).toMatch(/^skill-\d+$/);
        expect(skillFileName(undefined)).toMatch(/^skill-\d+$/);
    });

    it('routeLearning writes a skill named with a path inside skills/, never outside', async () => {
        const projectDir = join(dir, 'home', 'projects', 'p');
        const llm = async (prompt: string) => prompt.startsWith('Classify')
            ? JSON.stringify({ type: 'skill', target_agent: 'general', skill_name: '../../../../ws/SKILLX', scope: 'project' })
            : '# A skill';
        const r = await routeLearning('how to deploy', { projectDir, homeDir: join(dir, 'home'), llm });
        expect(r.target).toBe('skills/ws-SKILLX.md');
        expect(existsSync(join(projectDir, 'skills', 'ws-SKILLX.md'))).toBe(true);
        expect(existsSync(join(dir, 'ws'))).toBe(false);
    });
});
