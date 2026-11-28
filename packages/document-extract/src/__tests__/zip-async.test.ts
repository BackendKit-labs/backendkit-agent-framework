/** Audit 2026-11-26, B-22: checking a ZIP inflates it off the event loop. */
import { zipSync } from 'fflate';
import { listZip } from '../zip';

describe('listZip does not hold the event loop (B-22)', () => {
    it('other work runs while an archive is being inflated', async () => {
        const zip = zipSync({ 'big.txt': new Uint8Array(20 * 1024 * 1024) });   // 20 MB of zeros, a few KB compressed
        let ticked = false;
        setImmediate(() => { ticked = true; });
        const listing = await listZip(zip, 10, 100 * 1024 * 1024);
        expect(listing.uncompressedBytes).toBe(20 * 1024 * 1024);
        expect(ticked).toBe(true);
    });

    it('the output cap still stops a bomb', async () => {
        const zip = zipSync({ 'big.txt': new Uint8Array(20 * 1024 * 1024) });
        await expect(listZip(zip, 10, 1024 * 1024)).rejects.toThrow(/ARCHIVE_TOO_LARGE|expands to more/);
    });
});
