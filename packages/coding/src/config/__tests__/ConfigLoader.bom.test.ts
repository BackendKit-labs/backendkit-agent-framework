import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

// The real os, except homedir: the test never touches the real home.
let home = '';
jest.mock('os', () => ({ ...jest.requireActual('os'), homedir: () => home }));
import * as os from 'os';
import { ConfigLoader } from '../ConfigLoader';

// Windows PowerShell 5 (`Set-Content -Encoding utf8`, `Out-File`) and older Notepad save UTF-8 with a BOM: the file is the same JSON.
describe('ConfigLoader: config.json saved with a UTF-8 BOM', () => {
    beforeEach(() => { home = mkdtempSync(join(os.tmpdir(), 'bk-cfg-')); });
    afterEach(() => { jest.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

    const save = (text: string) => {
        mkdirSync(join(home, '.bk-agent'), { recursive: true });
        writeFileSync(join(home, '.bk-agent', 'config.json'), text, 'utf-8');
    };
    const config = { defaultProvider: 'ollama', providers: { ollama: { apiKey: 'k-file', model: 'm1' } } };

    it('reads the provider and its key, as without the BOM', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        save('\uFEFF' + JSON.stringify(config));
        const loader = new ConfigLoader();
        expect(loader.configPath.startsWith(home)).toBe(true);
        const loaded = loader.load();
        expect(loaded.defaultProvider).toBe('ollama');
        expect(loaded.providers?.ollama).toMatchObject({ apiKey: 'k-file', model: 'm1' });
        expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/Could not parse/));
    });

    it('a file that is not JSON is still reported, BOM or not', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        save('\uFEFF{broken');
        new ConfigLoader().load();
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not parse/));
    });
});
