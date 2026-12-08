import { CODING_AGENTS } from '../agents/profiles';
import { CODING_OWN_STATE_TOOLS } from '../sandbox';

/** SPEC-0019 F7: no coding agent is offered `memory_learn_pattern`, nor told to use it; the tool no longer exists. */
describe('coding agents after the procedural memory', () => {
    it('no agent lists memory_learn_pattern, and its prompt does not mention it', () => {
        for (const agent of CODING_AGENTS) {
            expect(agent.allowedTools).not.toContain('memory_learn_pattern');
            expect(agent.systemPrompt).not.toContain('memory_learn_pattern');
        }
    });

    it('the sandbox own-state tools do not list it either', () => {
        expect(CODING_OWN_STATE_TOOLS).not.toContain('memory_learn_pattern');
    });
});
