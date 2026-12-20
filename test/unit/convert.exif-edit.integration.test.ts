import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertHeic, LibheifDecoder } from '../../src/index';
import { EXIF_TAGS } from '../../src/render/exif';
import {
  EXIF_MARKER,
  asciiText,
  entriesOf,
  entryOf,
  getU16,
  getU32,
  putU16,
  rationalOf,
} from './helpers/exif-block';
import { CANVAS_JPEG } from './helpers/exif-fixtures';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const UDR_FIXTURE = path.resolve(__dirname, '../fixtures/iphone17-pro-max-udr.heic');
const ORIENTED_FIXTURE = path.resolve(__dirname, '../fixtures/exif-orientation-6.heic');

const hasArtifacts =
  existsSync(WASM_PATH) && existsSync(UDR_FIXTURE) && existsSync(ORIENTED_FIXTURE);
const isCI = typeof process !== 'undefined' && !!process.env.CI;

// The same real-WASM guard shape as integration.test.ts: skip only when built
// artifacts are missing outside CI; CI must fail hard on a missing artifact.
if (!hasArtifacts) {
  if (isCI) {
    console.error(
      '[convert.exif-edit.integration] dist/heic-decoder.wasm or fixtures are missing in CI — this suite will FAIL.'
    );
  } else {
    console.warn(
      '[convert.exif-edit.integration] SKIPPED (missing dist/heic-decoder.wasm or fixtures) — run `npm run build` first.'
    );
  }
}

const indexOfSequence = (bytes: Uint8Array, needle: readonly number[]): number => {
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
};

/** Extracts the `Exif\0\0`+TIFF APP1 payload injected into JPEG output. */
const extractApp1Exif = (jpeg: Uint8Array): Uint8Array => {
  expect(jpeg[0]).toBe(0xff);
  expect(jpeg[1]).toBe(0xd8);
  let pos = 2;
  while (pos + 4 <= jpeg.length) {
    expect(jpeg[pos]).toBe(0xff);
    const marker = jpeg[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const length = (jpeg[pos + 2] << 8) | jpeg[pos + 3];
    const payloadStart = pos + 4;
    const payloadEnd = pos + 2 + length;
    if (marker === 0xe1) {
      const payload = jpeg.subarray(payloadStart, payloadEnd);
      if (indexOfSequence(payload, Array.from(EXIF_MARKER)) === 0) {
        return payload;
      }
    }
    pos = payloadEnd;
  }
  throw new Error('no APP1 Exif segment found in output');
};

/**
 * Finds the source fixture's embedded Exif item by validating the full TIFF
 * header (the UDR file contains an incidental `Exif\0\0` byte sequence inside
 * its own metadata, so a marker-only scan would find the wrong region).
 */
const sourceTiff = (file: Uint8Array): Uint8Array => {
  for (let i = 0; i + EXIF_MARKER.length + 8 <= file.length; i++) {
    if (!EXIF_MARKER.every((byte, j) => file[i + j] === byte)) continue;
    const at = i + EXIF_MARKER.length;
    const le = file[at] === 0x49 && file[at + 1] === 0x49;
    const be = file[at] === 0x4d && file[at + 1] === 0x4d;
    if (!le && !be) continue;
    if (getU16(file, at + 2, le) !== 42) continue;
    if (getU32(file, at + 4, le) !== 8) continue;
    return file.subarray(at);
  }
  throw new Error('fixture carries no Exif TIFF header');
};

const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const mockCanvasEnvironment = () => {
  const ctx = {
    putImageData: vi.fn(),
    createImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
    drawImage: vi.fn(),
    setTransform: vi.fn(),
  };
  return {
    document: {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: vi.fn().mockReturnValue(ctx),
        toBlob: vi.fn(
          (callback: (blob: Blob | null) => void, type?: string) => {
            const copy = CANVAS_JPEG.slice();
            callback(new Blob([copy.buffer as ArrayBuffer], { type: type ?? 'image/jpeg' }));
          }
        ),
      })),
    } as unknown as typeof document,
    ImageData: class MockImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    } as unknown as typeof ImageData,
  };
};

describe.skipIf(!hasArtifacts && !isCI)(
  'convertHeic EXIF editing — real WASM + fixture integration',
  () => {
    let wasmBinary: ArrayBuffer;
    let originalDocument: typeof document;
    let originalOffscreenCanvas: typeof OffscreenCanvas;
    let originalImageData: typeof ImageData;

    beforeAll(() => {
      wasmBinary = readFileSync(WASM_PATH).buffer;
    });

    beforeEach(() => {
      originalDocument = global.document;
      originalOffscreenCanvas = global.OffscreenCanvas;
      originalImageData = global.ImageData;
      const mock = mockCanvasEnvironment();
      global.document = mock.document;
      global.OffscreenCanvas = undefined as unknown as typeof OffscreenCanvas;
      global.ImageData = mock.ImageData;
    });

    afterEach(() => {
      global.document = originalDocument;
      global.OffscreenCanvas = originalOffscreenCanvas;
      global.ImageData = originalImageData;
    });

    it(
      'rewrites set tags on the EXIF-rich fixture and injects them into JPEG APP1',
      async () => {
        const input = new Uint8Array(readFileSync(UDR_FIXTURE));
        const inputHash = sha256(input);
        const decoder = new LibheifDecoder({ wasmBinary });
        try {
          const blob = await convertHeic(input, {
            to: 'jpeg',
            preserveExif: true,
            exif: {
              set: {
                make: 'Acme',
                model: 'Acme 9 Pro',
                exposureTime: '1/125',
                fNumber: 2.8,
                iso: 400,
                focalLength: 35,
                dateTimeOriginal: '2026:01:02 03:04:05',
                lensModel: 'Acme 24-70mm f/2.8',
              },
            },
            decoder,
          });
          expect(blob).toBeInstanceOf(Blob);
          expect(blob.type).toBe('image/jpeg');

          const block = extractApp1Exif(new Uint8Array(await blob.arrayBuffer()));
          const tiff = block.subarray(EXIF_MARKER.length);
          const le = block[EXIF_MARKER.length] === 0x49;
          expect(le).toBe(false); // the real fixture is big-endian "MM"
          const ifd0 = getU32(tiff, 4, le);
          const exif = entryOf(tiff, le, ifd0, EXIF_TAGS.exifIfd).offset;

          expect(asciiText(tiff, entryOf(tiff, le, ifd0, EXIF_TAGS.make))).toBe('Acme');
          expect(asciiText(tiff, entryOf(tiff, le, ifd0, EXIF_TAGS.model))).toBe('Acme 9 Pro');
          expect(
            rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.exposureTime))
          ).toEqual([1, 125]);
          expect(
            rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.fNumber))
          ).toEqual([28000, 10000]);
          expect(
            rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.focalLength))
          ).toEqual([350000, 10000]);
          const iso = entryOf(tiff, le, exif, EXIF_TAGS.isoSpeedRatings);
          expect(iso.type).toBe(3);
          expect(iso.count).toBe(1);
          expect(getU16(tiff, iso.fieldAt, le)).toBe(400);
          const dateTime = entryOf(tiff, le, exif, EXIF_TAGS.dateTimeOriginal);
          expect(dateTime.count).toBe(20);
          expect(asciiText(tiff, dateTime)).toBe('2026:01:02 03:04:05');
          expect(asciiText(tiff, entryOf(tiff, le, exif, EXIF_TAGS.lensModel))).toBe(
            'Acme 24-70mm f/2.8'
          );
          // The input buffer was not modified by conversion or editing.
          expect(sha256(input)).toBe(inputHash);
        } finally {
          decoder.free();
        }
        // A full metadata pass over 24.5 MP, matching integration.test.ts.
      },
      20_000
    );

    it(
      'strips GPS from the EXIF-rich fixture before injection (pointer, IFD table, and external data zeroed)',
      async () => {
        const input = new Uint8Array(readFileSync(UDR_FIXTURE));
        const original = sourceTiff(input);
        const le = original[0] === 0x49;
        const ifd0 = getU32(original, 4, le);
        const gpsPointer = entryOf(original, le, ifd0, EXIF_TAGS.gpsIfd);
        const gpsOffset = gpsPointer.offset;
        const gpsEntries = entriesOf(original, le, gpsOffset);
        expect(gpsEntries.length).toBeGreaterThan(0);

        const decoder = new LibheifDecoder({ wasmBinary });
        try {
          const blob = await convertHeic(input, {
            to: 'jpeg',
            preserveExif: true,
            exif: { strip: ['gps'] },
            decoder,
          });
          const block = extractApp1Exif(new Uint8Array(await blob.arrayBuffer()));
          const tiff = block.subarray(EXIF_MARKER.length);

          // Build the expected stripped TIFF from the original item payload
          // (the item is stored contiguously in the fixture): GPS pointer value
          // field, GPS IFD table (count + entries + next pointer), and every
          // external GPS data region become zero.
          const expected = original.slice(0, tiff.length);
          expected.fill(0, gpsPointer.fieldAt, gpsPointer.fieldAt + 4);
          expected.fill(0, gpsOffset, gpsOffset + 2 + gpsEntries.length * 12 + 4);
          for (const entry of gpsEntries) {
            // GPS coordinates are RATIONAL triplets stored externally (24 bytes).
            if (entry.type === 5 && entry.count === 3) {
              expected.fill(0, entry.offset, entry.offset + 24);
            }
          }
          expect(Array.from(tiff)).toEqual(Array.from(expected));
          // Explicit spot checks on the sensitive bytes.
          expect(Array.from(tiff.subarray(gpsPointer.fieldAt, gpsPointer.fieldAt + 4))).toEqual([
            0, 0, 0, 0,
          ]);
          expect(getU16(tiff, gpsOffset, le)).toBe(0);
          const latitude = gpsEntries.find((entry) => entry.tag === 2)!;
          expect(
            Array.from(tiff.subarray(latitude.offset, latitude.offset + 24))
          ).toEqual(new Array(24).fill(0));
          // Non-GPS tags survive untouched.
          expect(asciiText(tiff, entryOf(tiff, le, ifd0, EXIF_TAGS.make))).toBe(
            asciiText(original, entryOf(original, le, ifd0, EXIF_TAGS.make))
          );
        } finally {
          decoder.free();
        }
      },
      20_000
    );

    it(
      'preserves parameters while stripping GPS for preserveExif "safe" (no exif option)',
      async () => {
        const input = new Uint8Array(readFileSync(UDR_FIXTURE));
        const original = sourceTiff(input);
        const le = original[0] === 0x49;
        const ifd0 = getU32(original, 4, le);
        const gpsPointer = entryOf(original, le, ifd0, EXIF_TAGS.gpsIfd);
        const gpsOffset = gpsPointer.offset;
        const gpsEntries = entriesOf(original, le, gpsOffset);
        const exifIfdOffset = entryOf(original, le, ifd0, EXIF_TAGS.exifIfd).offset;

        const decoder = new LibheifDecoder({ wasmBinary });
        try {
          const blob = await convertHeic(input, {
            to: 'jpeg',
            preserveExif: 'safe',
            decoder,
          });
          const block = extractApp1Exif(new Uint8Array(await blob.arrayBuffer()));
          const tiff = block.subarray(EXIF_MARKER.length);

          // Same byte-level contract as the explicit `strip: ['gps']` run: the
          // pointer value, the GPS IFD table, and every external GPS data
          // region zero out; the rest of the block is untouched.
          const expected = original.slice(0, tiff.length);
          expected.fill(0, gpsPointer.fieldAt, gpsPointer.fieldAt + 4);
          expected.fill(0, gpsOffset, gpsOffset + 2 + gpsEntries.length * 12 + 4);
          for (const entry of gpsEntries) {
            if (entry.type === 5 && entry.count === 3) {
              expected.fill(0, entry.offset, entry.offset + 24);
            }
          }
          expect(Array.from(tiff)).toEqual(Array.from(expected));

          // Parameters survive the strip — 'safe' removes identifiers, it
          // does not blank the block. The Exif sub-IFD offset is fixed-size
          // editing territory, so source and output share it.
          expect(
            rationalOf(tiff, le, entryOf(tiff, le, exifIfdOffset, EXIF_TAGS.fNumber))
          ).toEqual(
            rationalOf(original, le, entryOf(original, le, exifIfdOffset, EXIF_TAGS.fNumber))
          );
          const iso = entryOf(tiff, le, exifIfdOffset, EXIF_TAGS.isoSpeedRatings);
          expect(getU16(tiff, iso.fieldAt, le)).toBe(
            getU16(
              original,
              entryOf(original, le, exifIfdOffset, EXIF_TAGS.isoSpeedRatings).fieldAt,
              le
            )
          );
          expect(asciiText(tiff, entryOf(tiff, le, exifIfdOffset, EXIF_TAGS.dateTimeOriginal))).toBe(
            asciiText(original, entryOf(original, le, exifIfdOffset, EXIF_TAGS.dateTimeOriginal))
          );
          expect(asciiText(tiff, entryOf(tiff, le, exifIfdOffset, EXIF_TAGS.lensModel))).toBe(
            asciiText(original, entryOf(original, le, exifIfdOffset, EXIF_TAGS.lensModel))
          );
        } finally {
          decoder.free();
        }
      },
      20_000
    );

    it('skips inapplicable edits on the orientation-only fixture while still normalizing orientation to 1', async () => {
      const input = new Uint8Array(readFileSync(ORIENTED_FIXTURE));
      const original = sourceTiff(input);
      const le = original[0] === 0x49;
      const ifd0 = getU32(original, 4, le);
      const sourceEntries = entriesOf(original, le, ifd0);
      expect(sourceEntries.map((entry) => entry.tag)).toEqual([EXIF_TAGS.orientation]);
      expect(getU16(original, sourceEntries[0].fieldAt, le)).toBe(6);

      const decoder = new LibheifDecoder({ wasmBinary });
      try {
        const blob = await convertHeic(input, {
          to: 'jpeg',
          preserveExif: true,
          exif: {
            set: { make: 'Acme', fNumber: 2.8, iso: 400, lensModel: 'Should not appear' },
            strip: ['gps', 'serial'],
          },
          decoder,
        });
        const block = extractApp1Exif(new Uint8Array(await blob.arrayBuffer()));
        const tiff = block.subarray(EXIF_MARKER.length);
        const editedLe = tiff[0] === 0x49;
        const editedIfd0 = getU32(tiff, 4, editedLe);
        const editedEntries = entriesOf(tiff, editedLe, editedIfd0);

        // No tags were created or removed; the orientation tag was normalized
        // to 1 (the pixel rotation was applied by the render stage).
        expect(editedEntries).toHaveLength(1);
        expect(editedEntries[0].tag).toBe(EXIF_TAGS.orientation);
        expect(editedEntries[0].type).toBe(3);
        expect(getU16(tiff, editedEntries[0].fieldAt, editedLe)).toBe(1);
        // Only the orientation value field differs from the source TIFF; all
        // requested set/strip edits were skipped silently.
        const expected = original.slice(0, tiff.length);
        putU16(expected, sourceEntries[0].fieldAt, 1, le);
        expect(Array.from(tiff)).toEqual(Array.from(expected));
      } finally {
        decoder.free();
      }
    }, 20_000);

    it('rejects exif with a non-EXIF target format before touching the real decoder', async () => {
      const decoder = new LibheifDecoder({ wasmBinary });
      const initSpy = vi.spyOn(decoder, 'initialize');
      try {
        const error = await convertHeic(new Uint8Array([1]), {
          to: 'webp',
          preserveExif: true,
          exif: { set: { make: 'Acme' } },
          decoder,
        }).catch((e) => e);
        expect(error).toMatchObject({ code: 'invalid_format' });
        expect((error as Error).message).toContain('webp');
        expect(initSpy).not.toHaveBeenCalled();
      } finally {
        initSpy.mockRestore();
        decoder.free();
      }
    });
  }
);
