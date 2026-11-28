/** Audit 2026-11-26, D-13: a workspace whose projects share only the disk root has no common root (it becomes the working dir). */
import { detectCommonRoot } from '../index';

describe('detectCommonRoot (D-13)', () => {
    it('the deepest shared directory', () => {
        expect(detectCommonRoot(['/home/ana/work/api', '/home/ana/work/web'])).toBe('/home/ana/work');
        expect(detectCommonRoot(['C:\\dev\\a', 'C:\\dev\\b'])).toBe('C:/dev');
    });
    it('none when only the root of the filesystem is shared: two drives, or two top-level trees', () => {
        expect(detectCommonRoot(['C:\\dev\\a', 'D:\\work\\b'])).toBeUndefined();
        expect(detectCommonRoot(['C:\\a', 'C:\\b'])).toBeUndefined();
        expect(detectCommonRoot(['/home/a', '/srv/b'])).toBeUndefined();
        expect(detectCommonRoot([])).toBeUndefined();
    });
});
