import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHeic, getHeicInfo } from '../../src/inspect';
import { isLivp, heicFromLivp } from '../../src/livp';
import { HeicConverterError } from '../../src/errors';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '../fixtures');
const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));

// The committed synthetic .livp fixtures (test/fixtures/make-livp-fixtures.mjs
// is the provenance): stored + deflate variants of example.heic, and a
// heic+mov pair whose MOV carries the QuickTime ContentIdentifier key. The
// UUID is pinned by the generator — a regeneration with a different value
// fails these tests, which is the point. The fixtures are committed binaries
// like the .heic fixtures, so there is no skip guard: a missing fixture fails
// the suite loudly instead of skipping green.
const CONTENT_IDENTIFIER = 'E3B1C6F2-4A5D-11EE-9C49-001CF3A2B1C3';

// Plain Uint8Arrays (the walker's output) have no Buffer.equals; compare
// byte-wise with a length guard.
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

describe('committed .livp fixtures — isLivp / heicFromLivp', () => {
    const still = readFixture('example.heic');

    it('reports every committed fixture as a Live Photo archive', async () => {
      expect(await isLivp(readFixture('livp-stored.livp'))).toBe(true);
      expect(await isLivp(readFixture('livp-deflate.livp'))).toBe(true);
      expect(await isLivp(readFixture('livp-contentid.livp'))).toBe(true);
    });

    it('round-trips the stored still byte-for-byte', async () => {
      const parts = await heicFromLivp(readFixture('livp-stored.livp'));
      expect(bytesEqual(parts.heic, still)).toBe(true);
      expect(parts.mov).toBeNull();
      expect(parts.contentIdentifier).toBeUndefined();
    });

    it('round-trips the deflate still byte-for-byte', async () => {
      const parts = await heicFromLivp(readFixture('livp-deflate.livp'));
      expect(bytesEqual(parts.heic, still)).toBe(true);
      expect(parts.mov).toBeNull();
    });

    it('pairs the still with the video and reads the ContentIdentifier', async () => {
      const parts = await heicFromLivp(readFixture('livp-contentid.livp'));
      expect(bytesEqual(parts.heic, still)).toBe(true);
      expect(parts.mov).not.toBeNull();
      expect(parts.contentIdentifier).toBe(CONTENT_IDENTIFIER);
    });

    it('extracted stills are real HEIC containers with the fixture dimensions', async () => {
      const parts = await heicFromLivp(readFixture('livp-deflate.livp'));
      expect(await isHeic(parts.heic)).toBe(true);
      const peeked = await getHeicInfo(parts.heic);
      const direct = await getHeicInfo(still);
      expect(peeked).not.toBeNull();
      expect(peeked?.width).toBe(direct?.width);
      expect(peeked?.height).toBe(direct?.height);
      expect(peeked?.exif).toEqual(direct?.exif);
    });

    it('accepts Blob input (the resolveInputBytes path)', async () => {
      const blob = new Blob([readFixture('livp-stored.livp').buffer as ArrayBuffer]);
      const parts = await heicFromLivp(blob);
      expect(bytesEqual(parts.heic, still)).toBe(true);
      expect(await isLivp(blob)).toBe(true);
    });
});

describe('corrupt deflate payload', () => {
  it('maps a stream error to invalid_livp, not a raw exception', async () => {
    // Method 8 with garbage "compressed" bytes: DecompressionStream errors
    // mid-read; the walker must surface that as a malformed-container error.
    const { buildZip } = await import('./helpers/livp-zip');
    const garbage = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const zip = buildZip([{ name: 'image.heic', data: garbage, method: 8 }]);
    const error = await heicFromLivp(zip).catch((e) => e);
    expect(error).toBeInstanceOf(HeicConverterError);
    expect((error as HeicConverterError).code).toBe('invalid_livp');
    expect((error as Error).message).toContain('could not be decompressed');
    expect((error as HeicConverterError).cause).toBeDefined();
  });
});
