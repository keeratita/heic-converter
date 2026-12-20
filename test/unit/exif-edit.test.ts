import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  EXIF_TAGS,
  resolveExifEdits,
  editExifBlock as editExifBlockFull,
} from '../../src/render/exif';

// Most tests in this file assert the resulting BLOCK; the wrapper keeps that
// shape. The strip-verification contract (`stripVerified` — the privacy
// fail-closed signal the pre-pass consumes) gets its own suite via
// `editExifBlockFull` below.
const editExifBlock = (
  block: Uint8Array,
  spec: Parameters<typeof editExifBlockFull>[1]
): Uint8Array => editExifBlockFull(block, spec).block;
import {
  ASCII,
  EXIF_MARKER,
  LONG,
  POINTER,
  RATIONAL,
  SHORT,
  asciiBytes,
  asciiText,
  buildExif,
  entriesOf,
  entryOf,
  getU16,
  getU32,
  putU16,
  putU32,
  rationalOf,
  type BuiltExif,
  type Endian,
  type EntrySpec,
  type TiffSpec,
} from './helpers/exif-block';

// Test-local TIFF builder + reader. Edits are verified with an independent
// reader rather than the production parser, so a symmetric misread cannot make
// the suite green.

const fullSpec = (endian: Endian = 'II'): TiffSpec => ({
  endian,
  ifd0: {
    entries: [
      ASCII(EXIF_TAGS.make, 'OldMake', 12),
      ASCII(EXIF_TAGS.model, 'OldModel', 14),
      POINTER(EXIF_TAGS.exifIfd, 'exif'),
      POINTER(EXIF_TAGS.gpsIfd, 'gps'),
    ],
  },
  exif: {
    entries: [
      RATIONAL(EXIF_TAGS.exposureTime, [[1, 60]]),
      RATIONAL(EXIF_TAGS.fNumber, [[28, 10]]),
      SHORT(EXIF_TAGS.isoSpeedRatings, 100),
      ASCII(EXIF_TAGS.dateTimeOriginal, '2020:01:01 00:00:00', 20),
      RATIONAL(EXIF_TAGS.focalLength, [[240, 10]]),
      ASCII(EXIF_TAGS.lensModel, 'Old lens', 20),
    ],
  },
  gps: {
    entries: [
      { tag: 0, type: 1, count: 4, bytes: new Uint8Array([2, 3, 0, 0]) },
      RATIONAL(2, [
        [37, 1],
        [46, 1],
        [1234, 100],
      ]),
      RATIONAL(4, [
        [122, 1],
        [25, 1],
        [5678, 100],
      ]),
    ],
  },
});

const skipResult = (block: Uint8Array, spec: Parameters<typeof editExifBlock>[1]): void => {
  const result = editExifBlock(block, spec);
  expect(result).toBe(block);
};

describe('EXIF_TAGS', () => {
  it('pins every tag number to the TIFF 6.0 / EXIF 2.3 constants', () => {
    expect(EXIF_TAGS).toEqual({
      make: 271,
      model: 272,
      orientation: 274,
      exifIfd: 34665,
      gpsIfd: 34853,
      exposureTime: 33434,
      fNumber: 33437,
      isoSpeedRatings: 34855,
      dateTimeOriginal: 36867,
      focalLength: 37386,
      imageUniqueId: 42016,
      cameraOwnerName: 42032,
      bodySerialNumber: 42033,
      lensModel: 42036,
      lensSerialNumber: 42037,
    });
  });

  it('matches the tag layout of the real iPhone fixture block', () => {
    const file = new Uint8Array(
      readFileSync(
        fileURLToPath(new URL('../fixtures/iphone17-pro-max-udr.heic', import.meta.url))
      )
    );
    let tiffAt = -1;
    for (let i = 0; i + EXIF_MARKER.length + 8 <= file.length; i++) {
      if (!EXIF_MARKER.every((byte, j) => file[i + j] === byte)) continue;
      const at = i + EXIF_MARKER.length;
      const le = file[at] === 0x49 && file[at + 1] === 0x49;
      const be = file[at] === 0x4d && file[at + 1] === 0x4d;
      if (!le && !be) continue;
      if (getU16(file, at + 2, le) !== 42) continue;
      tiffAt = at;
      break;
    }
    expect(tiffAt, 'fixture has a real Exif TIFF header').toBeGreaterThan(-1);
    const le = file[tiffAt] === 0x49;
    const ifd0 = getU32(file, tiffAt + 4, le);
    const tagsIn = (offset: number): number[] =>
      entriesOf(file.subarray(tiffAt), le, offset).map((entry) => entry.tag);
    const ifd0Tags = tagsIn(ifd0);
    for (const tag of [
      EXIF_TAGS.make,
      EXIF_TAGS.model,
      EXIF_TAGS.orientation,
      EXIF_TAGS.exifIfd,
      EXIF_TAGS.gpsIfd,
    ]) {
      expect(ifd0Tags).toContain(tag);
    }
    const exifPointer = entryOf(file.subarray(tiffAt), le, ifd0, EXIF_TAGS.exifIfd);
    const exifTags = tagsIn(exifPointer.offset);
    for (const tag of [
      EXIF_TAGS.exposureTime,
      EXIF_TAGS.fNumber,
      EXIF_TAGS.isoSpeedRatings,
      EXIF_TAGS.dateTimeOriginal,
      EXIF_TAGS.focalLength,
      EXIF_TAGS.lensModel,
    ]) {
      expect(exifTags).toContain(tag);
    }
    const gpsPointer = entryOf(file.subarray(tiffAt), le, ifd0, EXIF_TAGS.gpsIfd);
    expect(entriesOf(file.subarray(tiffAt), le, gpsPointer.offset).length).toBeGreaterThan(0);
  });
});

describe('resolveExifEdits', () => {
  it('returns an empty no-op spec when nothing is requested', () => {
    expect(resolveExifEdits({})).toEqual({ set: {}, strip: [] });
    expect(resolveExifEdits({ preserveExif: false, exif: {} })).toEqual({ set: {}, strip: [] });
  });

  it('passes set edits through and collects explicit strip targets', () => {
    const set = { fNumber: 2.8, iso: 400 };
    const spec = resolveExifEdits({
      preserveExif: true,
      exif: { set, strip: ['gps', 'serial'] },
    });
    expect(spec.set).toBe(set);
    expect(spec.strip).toEqual(['gps', 'serial']);
  });

  it('maps preserveExif "safe" to the gps + serial preset', () => {
    expect(resolveExifEdits({ preserveExif: 'safe' })).toEqual({
      set: {},
      strip: ['gps', 'serial'],
    });
  });

  it('unions the safe preset with explicit strip targets without duplicates', () => {
    expect(
      resolveExifEdits({ preserveExif: 'safe', exif: { strip: ['serial', 'gps'] } })
    ).toEqual({ set: {}, strip: ['gps', 'serial'] });
    expect(resolveExifEdits({ preserveExif: 'safe', exif: { strip: ['gps'] } })).toEqual({
      set: {},
      strip: ['gps', 'serial'],
    });
  });

  it('never mutates the input options', () => {
    const options = {
      preserveExif: 'safe' as const,
      exif: { set: { make: 'A' }, strip: ['serial' as const] },
    };
    const snapshot = JSON.stringify(options);
    resolveExifEdits(options);
    expect(JSON.stringify(options)).toBe(snapshot);
  });
});

describe('editExifBlock — set edits', () => {
  it.each<Endian>(['II', 'MM'])(
    'rewrites every editable tag in %s byte order without mutating the input',
    (endian) => {
      const built = buildExif(fullSpec(endian));
      const before = Array.from(built.block);
      const result = editExifBlock(built.block, {
        set: {
          make: 'NewMake',
          model: 'NewModel',
          exposureTime: '1/125',
          fNumber: 2.8,
          focalLength: 35,
          iso: 800,
          dateTimeOriginal: '2026:01:02 03:04:05',
          lensModel: 'New lens 35mm',
        },
      });
      expect(result).not.toBe(built.block);
      expect(Array.from(built.block)).toEqual(before); // input never mutated
      const tiff = result.subarray(6);
      const { le, offsets } = built;

      const checkAscii = (ifd: number, tag: number, expected: string, count: number): void => {
        const entry = entryOf(tiff, le, ifd, tag);
        expect(entry.type).toBe(2);
        expect(entry.count).toBe(count);
        expect(asciiText(tiff, entry)).toBe(expected);
        const bytes = asciiBytes(tiff, entry);
        for (let i = expected.length; i < count; i++) {
          expect(bytes[i]).toBe(0);
        }
      };
      checkAscii(offsets.ifd0, EXIF_TAGS.make, 'NewMake', 12);
      checkAscii(offsets.ifd0, EXIF_TAGS.model, 'NewModel', 14);
      const exifOffset = offsets.exif as number;
      checkAscii(exifOffset, EXIF_TAGS.dateTimeOriginal, '2026:01:02 03:04:05', 20);
      checkAscii(exifOffset, EXIF_TAGS.lensModel, 'New lens 35mm', 20);

      expect(
        rationalOf(tiff, le, entryOf(tiff, le, exifOffset, EXIF_TAGS.exposureTime))
      ).toEqual([1, 125]);
      expect(rationalOf(tiff, le, entryOf(tiff, le, exifOffset, EXIF_TAGS.fNumber))).toEqual([
        28000, 10000,
      ]);
      expect(rationalOf(tiff, le, entryOf(tiff, le, exifOffset, EXIF_TAGS.focalLength))).toEqual([
        350000, 10000,
      ]);
      const iso = entryOf(tiff, le, exifOffset, EXIF_TAGS.isoSpeedRatings);
      expect(iso.type).toBe(3);
      expect(iso.count).toBe(1);
      expect(getU16(tiff, iso.fieldAt, le)).toBe(800);
      expect(tiff[iso.fieldAt + 2]).toBe(0);
      expect(tiff[iso.fieldAt + 3]).toBe(0);
    }
  );

  it('writes a numeric exposureTime with 1e-4 rationalization', () => {
    const built = buildExif(fullSpec());
    const result = editExifBlock(built.block, { set: { exposureTime: 0.008 } });
    const tiff = result.subarray(6);
    expect(
      rationalOf(
        tiff,
        built.le,
        entryOf(tiff, built.le, built.offsets.exif as number, EXIF_TAGS.exposureTime)
      )
    ).toEqual([80, 10000]);
  });

  it('leaves unedited tags byte-for-byte intact', () => {
    const built = buildExif(fullSpec());
    const result = editExifBlock(built.block, { set: { make: 'OnlyMake' } });
    const tiff = result.subarray(6);
    const ifd0 = built.offsets.ifd0;
    const exif = built.offsets.exif as number;
    expect(asciiText(tiff, entryOf(tiff, built.le, ifd0, EXIF_TAGS.model))).toBe('OldModel');
    expect(asciiText(tiff, entryOf(tiff, built.le, exif, EXIF_TAGS.lensModel))).toBe('Old lens');
    expect(rationalOf(tiff, built.le, entryOf(tiff, built.le, exif, EXIF_TAGS.fNumber))).toEqual([
      28, 10,
    ]);
    expect(getU16(tiff, entryOf(tiff, built.le, exif, EXIF_TAGS.isoSpeedRatings).fieldAt, built.le)).toBe(100);
  });

  it('NUL-pads a shorter ASCII string to the declared count and keeps count unchanged', () => {
    const built = buildExif(fullSpec());
    const result = editExifBlock(built.block, { set: { make: 'Hi' } });
    const tiff = result.subarray(6);
    const make = entryOf(tiff, built.le, built.offsets.ifd0, EXIF_TAGS.make);
    expect(make.count).toBe(12);
    expect(Array.from(asciiBytes(tiff, make))).toEqual([
      ...Array.from('Hi', (c) => c.charCodeAt(0)),
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
  });

  it('accepts a string that fills count - 1 and clears a field with an empty string', () => {
    const built = buildExif(fullSpec());
    const filled = editExifBlock(built.block, { set: { make: '12345678901' } });
    const filledTiff = filled.subarray(6);
    const make = entryOf(filledTiff, built.le, built.offsets.ifd0, EXIF_TAGS.make);
    expect(asciiText(filledTiff, make)).toBe('12345678901');
    expect(asciiBytes(filledTiff, make)[11]).toBe(0);

    const cleared = editExifBlock(built.block, { set: { make: '' } });
    const clearedTiff = cleared.subarray(6);
    expect(
      Array.from(
        asciiBytes(clearedTiff, entryOf(clearedTiff, built.le, built.offsets.ifd0, EXIF_TAGS.make))
      )
    ).toEqual(new Array(12).fill(0));
  });

  it('edits an inline ASCII field (count <= 4) in the 4-byte value field', () => {
    const built = buildExif({
      ifd0: {
        entries: [
          ASCII(EXIF_TAGS.make, 'AB', 4),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
        ],
      },
      exif: {
        entries: [ASCII(EXIF_TAGS.lensModel, 'A', 3)],
      },
    });
    const exifOffset = built.offsets.exif as number;
    const result = editExifBlock(built.block, {
      set: { make: 'XYZ', lensModel: 'BC' },
    });
    const tiff = result.subarray(6);
    const make = entryOf(tiff, built.le, built.offsets.ifd0, EXIF_TAGS.make);
    expect(Array.from(asciiBytes(tiff, make))).toEqual([0x58, 0x59, 0x5a, 0]);
    const lens = entryOf(tiff, built.le, exifOffset, EXIF_TAGS.lensModel);
    expect(Array.from(asciiBytes(tiff, lens))).toEqual([0x42, 0x43, 0]);
  });

  it('skips an ASCII edit longer than count - 1', () => {
    const built = buildExif(fullSpec());
    skipResult(built.block, { set: { make: '123456789012' } });
    skipResult(built.block, { set: { lensModel: 'x'.repeat(20) } });
  });

  it('skips every edit when its tag is absent', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [] },
    });
    const absent = buildExif({ ifd0: { entries: [] } });
    for (const block of [built.block, absent.block]) {
      skipResult(block, {
        set: {
          make: 'X',
          model: 'X',
          exposureTime: '1/60',
          fNumber: 2.8,
          iso: 400,
          dateTimeOriginal: 'X',
          focalLength: 35,
          lensModel: 'X',
        },
      });
    }
  });

  it('skips every edit when there is no Exif sub-IFD', () => {
    const built = buildExif({ ifd0: { entries: [ASCII(EXIF_TAGS.make, 'OldMake', 12)] } });
    skipResult(built.block, {
      set: {
        exposureTime: '1/60',
        fNumber: 2.8,
        iso: 400,
        dateTimeOriginal: 'x',
        focalLength: 35,
        lensModel: 'x',
      },
    });
  });

  it('skips edits whose tag has the wrong TIFF type or count', () => {
    const built = buildExif({
      ifd0: {
        entries: [
          SHORT(EXIF_TAGS.make, 5),
          RATIONAL(EXIF_TAGS.model, [[1, 2]]),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
        ],
      },
      exif: {
        entries: [
          RATIONAL(EXIF_TAGS.fNumber, [
            [28, 10],
            [56, 10],
          ]),
          { tag: EXIF_TAGS.exposureTime, type: 4, count: 1, value: 60 },
          { tag: EXIF_TAGS.focalLength, type: 2, count: 8, bytes: ASCII(0, 'x', 8).bytes },
          SHORT(EXIF_TAGS.isoSpeedRatings, 100, 2),
          { tag: EXIF_TAGS.dateTimeOriginal, type: 4, count: 1, value: 1 },
          { tag: EXIF_TAGS.lensModel, type: 5, count: 1, rationals: [[1, 1]] },
        ],
      },
    });
    skipResult(built.block, {
      set: {
        make: 'X',
        model: 'X',
        exposureTime: '1/60',
        fNumber: 4,
        focalLength: 35,
        iso: 400,
        dateTimeOriginal: 'X',
        lensModel: 'X',
      },
    });
  });

  it('skips RATIONAL edits with out-of-range, header-overlapping, or table-overlapping offsets', () => {
    const cases: Array<{ label: string; offset: number }> = [
      { label: 'offset below header', offset: 2 },
      { label: 'offset at zero', offset: 0 },
      { label: 'offset overlapping IFD0 table', offset: 8 },
      { label: 'offset past the block', offset: 100000 },
      { label: 'offset wrapping the end', offset: 0xffffffff },
    ];
    for (const { label, offset } of cases) {
      const built = buildExif({
        ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
        exif: {
          entries: [{ tag: EXIF_TAGS.fNumber, type: 5, count: 1, offset }],
        },
      });
      const result = editExifBlock(built.block, { set: { fNumber: 2.8 } });
      expect(result, label).toBe(built.block);
    }
  });

  it('refuses an inline-shaped RATIONAL value field (offset must point at external 8 bytes)', () => {
    // A tiny value field can only ever be a bogus offset; the reader must not
    // reinterpret it as an inline rational.
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [{ tag: EXIF_TAGS.fNumber, type: 5, count: 1, raw: new Uint8Array([0x01, 0x02, 0x03, 0x04]) }],
      },
    });
    skipResult(built.block, { set: { fNumber: 2.8 } });
  });

  it('skips an external ASCII edit with an out-of-bounds or overlapping offset', () => {
    const base = fullSpec();
    const exifEntries = base.exif!.entries;
    const lens = exifEntries.find((entry) => entry.tag === EXIF_TAGS.lensModel) as EntrySpec;
    // Point lensModel at the make data's offset: overlaps another tag's data.
    const built = buildExif({
      ifd0: base.ifd0,
      exif: {
        ...base.exif!,
        entries: exifEntries.map((entry) =>
          entry === lens ? { ...entry, bytes: undefined, offset: 0 } : entry
        ),
      },
    });
    // Post-patch the lens offset to land inside the make payload.
    const lensEntry = entryOf(built.tiff, built.le, built.offsets.exif as number, EXIF_TAGS.lensModel);
    const makeEntry = entryOf(built.tiff, built.le, built.offsets.ifd0, EXIF_TAGS.make);
    putU32(built.tiff, lensEntry.fieldAt, makeEntry.offset, built.le);
    skipResult(built.block, { set: { lensModel: 'New' } });

    const oob = buildExif({
      ifd0: base.ifd0,
      exif: {
        ...base.exif!,
        entries: exifEntries.map((entry) =>
          entry === lens ? { ...entry, bytes: undefined, offset: 99999 } : entry
        ),
      },
    });
    skipResult(oob.block, { set: { lensModel: 'New' } });
  });

  it('uses the first matching duplicate tag only', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          RATIONAL(EXIF_TAGS.fNumber, [[28, 10]]),
          RATIONAL(EXIF_TAGS.fNumber, [[56, 10]]),
        ],
      },
    });
    const result = editExifBlock(built.block, { set: { fNumber: 4 } });
    const entries = entriesOf(result.subarray(6), built.le, built.offsets.exif as number).filter(
      (entry) => entry.tag === EXIF_TAGS.fNumber
    );
    expect(rationalOf(result.subarray(6), built.le, entries[0])).toEqual([40000, 10000]);
    expect(rationalOf(result.subarray(6), built.le, entries[1])).toEqual([56, 10]);
  });

  it('skips a RATIONAL tag whose safe region overlaps GPS external data', () => {
    const built = buildExif(fullSpec());
    const tiff = built.tiff;
    const gps = built.offsets.gps as number;
    const gpsData = entryOf(tiff, built.le, gps, 2).offset;
    const fNumberField = entryOf(
      tiff,
      built.le,
      built.offsets.exif as number,
      EXIF_TAGS.fNumber
    ).fieldAt;
    const original = Array.from(built.block);
    putU32(tiff, fNumberField, gpsData, built.le);
    const snapshot = Array.from(built.block);
    expect(snapshot).not.toEqual(original);
    skipResult(built.block, { set: { fNumber: 2.8 } });
  });

  it('skips malformed runtime values defensively even when validation is bypassed', () => {
    const built = buildExif(fullSpec());
    const invalidSpecs: Array<Record<string, unknown>> = [
      { fNumber: 0 },
      { fNumber: -1 },
      { fNumber: Number.NaN },
      { fNumber: Number.POSITIVE_INFINITY },
      { fNumber: 1e-9 },
      { fNumber: 1e6 },
      { focalLength: -2 },
      { exposureTime: 'abc' },
      { exposureTime: '1/0' },
      { exposureTime: '0/1' },
      { exposureTime: '4294967296/1' },
      { exposureTime: '1/4294967296' },
      { exposureTime: {} },
      { exposureTime: 1e-9 },
    ];
    for (const set of invalidSpecs) {
      skipResult(built.block, { set } as Parameters<typeof editExifBlock>[1]);
    }
  });

  it('skips runtime ISO values outside the writable range or wrong type', () => {
    const shortBlock = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [SHORT(EXIF_TAGS.isoSpeedRatings, 100)] },
    });
    for (const iso of [65536, 0, -1, 1.5, Number.NaN, 0x100000000, '400']) {
      skipResult(shortBlock.block, { set: { iso } } as Parameters<typeof editExifBlock>[1]);
    }
    const longBlock = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [LONG(EXIF_TAGS.isoSpeedRatings, 100)] },
    });
    const result = editExifBlock(longBlock.block, { set: { iso: 100000 } });
    const tiff = result.subarray(6);
    const iso = entryOf(tiff, longBlock.le, longBlock.offsets.exif as number, EXIF_TAGS.isoSpeedRatings);
    expect(getU32(tiff, iso.fieldAt, longBlock.le)).toBe(100000);
    // SHORT accepts the full 16-bit range; LONG accepts the full 32-bit range.
    const shortMax = editExifBlock(shortBlock.block, { set: { iso: 65535 } });
    expect(
      getU16(
        shortMax.subarray(6),
        entryOf(shortMax.subarray(6), shortBlock.le, shortBlock.offsets.exif as number, EXIF_TAGS.isoSpeedRatings).fieldAt,
        shortBlock.le
      )
    ).toBe(65535);
    const longMax = editExifBlock(longBlock.block, { set: { iso: 0xffffffff } });
    expect(
      getU32(
        longMax.subarray(6),
        entryOf(longMax.subarray(6), longBlock.le, longBlock.offsets.exif as number, EXIF_TAGS.isoSpeedRatings).fieldAt,
        longBlock.le
      )
    ).toBe(0xffffffff);
  });

  it('uses a SHORT-typed Exif pointer when present', () => {
    const spec = fullSpec();
    spec.ifd0 = {
      entries: [
        ...spec.ifd0.entries.filter((entry) => entry.tag !== EXIF_TAGS.exifIfd),
        POINTER(EXIF_TAGS.exifIfd, 'exif', 3, 1),
      ],
    };
    const built = buildExif(spec);
    const result = editExifBlock(built.block, { set: { fNumber: 4 } });
    const tiff = result.subarray(6);
    expect(
      rationalOf(tiff, built.le, entryOf(tiff, built.le, built.offsets.exif as number, EXIF_TAGS.fNumber))
    ).toEqual([40000, 10000]);
  });

  it('skips runtime non-ASCII or non-string ASCII edit values', () => {
    const built = buildExif(fullSpec());
    skipResult(built.block, { set: { make: 'caf\u00e9' } } as Parameters<typeof editExifBlock>[1]);
    skipResult(built.block, { set: { make: 42 } } as unknown as Parameters<typeof editExifBlock>[1]);
  });

  it('skips malformed Exif pointers, truncated tables, chains, and unknown TIFF types', () => {
    // Exif pointer wrong type/count -> unresolved pointer.
    for (const pointer of [
      { tag: EXIF_TAGS.exifIfd, type: 2, count: 1, value: 50 } as EntrySpec,
      { tag: EXIF_TAGS.exifIfd, type: 4, count: 2, value: 50 } as EntrySpec,
    ]) {
      const built = buildExif({ ifd0: { entries: [pointer] } });
      skipResult(built.block, { set: { fNumber: 2.8 } });
    }
    // Exif pointer to offset 0 -> no Exif sub-IFD, complete scan, edit skipped.
    skipResult(
      buildExif({ ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif', 4, 1)] } }).block,
      { set: { fNumber: 2.8 } }
    );
    // Exif pointer to an unparsable IFD offset.
    const badTarget = buildExif({
      ifd0: { entries: [{ tag: EXIF_TAGS.exifIfd, type: 4, count: 1, offset: 500 }] },
    });
    skipResult(badTarget.block, { set: { fNumber: 2.8 } });
    // IFD0 chain pointing past the buffer / looping back.
    const badNext = buildExif({ ifd0: { entries: [], next: 500 } });
    skipResult(badNext.block, { set: { make: 'X' } });
    const loopNext = buildExif({
      ifd0: { entries: [ASCII(EXIF_TAGS.make, 'Old', 8)], next: 8 },
    });
    skipResult(loopNext.block, { set: { make: 'X' } });
    // Exif chain loop.
    const exifLoopSpec = fullSpec();
    exifLoopSpec.exif = { ...exifLoopSpec.exif!, next: fullSpec().ifd0 ? 0 : 0 };
    const exifLoop = buildExif(exifLoopSpec);
    putU32(
      exifLoop.tiff,
      (exifLoop.offsets.exif as number) +
        2 +
        (exifLoopSpec.exif!.entries.length * 12),
      exifLoop.offsets.exif as number,
      exifLoop.le
    );
    skipResult(exifLoop.block, { set: { fNumber: 2.8 } });
    // Unknown TIFF type 0 and > 12 mark the scan incomplete.
    for (const type of [0, 13]) {
      const unknown = buildExif({ ifd0: { entries: [{ tag: 300, type, count: 1, value: 0 }, ASCII(EXIF_TAGS.make, 'Old', 8)] } });
      skipResult(unknown.block, { set: { make: 'New' } });
    }
  });

  it('walks a valid multi-IFD chain and unknown IFD1 data', () => {
    // IFD0 at 8 (one ASCII entry external: Make count 8), IFD1 placed after data.
    const base = buildExif({
      ifd0: { entries: [ASCII(EXIF_TAGS.make, 'Old', 8)], next: 0 },
    });
    const ifd1Offset = base.tiff.length;
    const tiff = new Uint8Array(ifd1Offset + 2 + 12 + 4);
    tiff.set(base.tiff, 0);
    putU32(tiff, 8 + 2 + 12, ifd1Offset, true);
    putU16(tiff, ifd1Offset, 1, true);
    putU16(tiff, ifd1Offset + 2, 0x0201, true); // JPEGInterchangeFormat
    putU16(tiff, ifd1Offset + 4, 4, true);
    putU32(tiff, ifd1Offset + 6, 1, true);
    putU32(tiff, ifd1Offset + 10, 0xffffffff, true);
    putU32(tiff, ifd1Offset + 14, 0, true);
    const block = new Uint8Array(6 + tiff.length);
    block.set(EXIF_MARKER, 0);
    block.set(tiff, 6);
    const result = editExifBlock(block, { set: { make: 'New' } });
    expect(result).not.toBe(block);
    const make = entryOf(result.subarray(6), true, 8, EXIF_TAGS.make);
    expect(asciiText(result.subarray(6), make)).toBe('New');
  });
});

describe('editExifBlock — GPS strip', () => {
  it('zeroes the GPS pointer, the GPS IFD chain, and external GPS data', () => {
    const built = buildExif(fullSpec());
    const before = Array.from(built.block);
    const gpsOffset = built.offsets.gps as number;
    const gpsEntries = entriesOf(built.tiff, built.le, gpsOffset);
    const latitude = entryOf(built.tiff, built.le, gpsOffset, 2);
    const longitude = entryOf(built.tiff, built.le, gpsOffset, 4);
    const ifd0 = built.offsets.ifd0;

    const result = editExifBlock(built.block, { strip: ['gps'] });
    expect(result).not.toBe(built.block);
    expect(Array.from(built.block)).toEqual(before);
    const tiff = result.subarray(6);
    const { le } = built;

    // GPS IFD table (count, entries, next pointer) is all zero.
    expect(Array.from(tiff.subarray(gpsOffset, gpsOffset + 2 + gpsEntries.length * 12 + 4))).toEqual(
      new Array(2 + gpsEntries.length * 12 + 4).fill(0)
    );
    // IFD0 still carries the GPSInfo entry, but its 4-byte value field is zero.
    const pointer = entryOf(tiff, le, ifd0, EXIF_TAGS.gpsIfd);
    expect(pointer.type).toBe(4);
    expect(pointer.count).toBe(1);
    expect(Array.from(tiff.subarray(pointer.fieldAt, pointer.fieldAt + 4))).toEqual([0, 0, 0, 0]);
    // External GPS data regions are zero.
    for (const entry of [latitude, longitude]) {
      expect(Array.from(tiff.subarray(entry.offset, entry.offset + 24))).toEqual(new Array(24).fill(0));
    }
    // Everything non-GPS stays intact.
    expect(asciiText(tiff, entryOf(tiff, le, ifd0, EXIF_TAGS.make))).toBe('OldMake');
    expect(asciiText(tiff, entryOf(tiff, le, ifd0, EXIF_TAGS.model))).toBe('OldModel');
    const exifOffset = built.offsets.exif as number;
    expect(
      rationalOf(tiff, le, entryOf(tiff, le, exifOffset, EXIF_TAGS.fNumber))
    ).toEqual([28, 10]);
    expect(asciiText(tiff, entryOf(tiff, le, exifOffset, EXIF_TAGS.lensModel))).toBe('Old lens');
  });

  it('zeroes a non-empty GPS next-IFD chain', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
      gps: { entries: [SHORT(1, 2)] },
      tail: new Uint8Array(6), // empty second GPS IFD: count 0 + next 0
    });
    const gpsOffset = built.offsets.gps as number;
    const second = built.tailOffset as number;
    putU32(built.tiff, gpsOffset + 2 + 1 * 12, second, built.le);
    const result = editExifBlock(built.block, { strip: ['gps'] });
    const tiff = result.subarray(6);
    expect(Array.from(tiff.subarray(gpsOffset, second + 6))).toEqual(
      new Array(second + 6 - gpsOffset).fill(0)
    );
  });

  it('handles a SHORT GPS pointer by zeroing its 4-byte value field', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps', 3, 1)] },
      gps: { entries: [SHORT(1, 2)] },
    });
    const result = editExifBlock(built.block, { strip: ['gps'] });
    expect(result).not.toBe(built.block);
    const tiff = result.subarray(6);
    const pointer = entryOf(tiff, built.le, built.offsets.ifd0, EXIF_TAGS.gpsIfd);
    expect(pointer.type).toBe(3);
    expect(Array.from(tiff.subarray(pointer.fieldAt, pointer.fieldAt + 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(tiff.subarray(built.offsets.gps as number, built.tiff.length))).toEqual(
      new Array(built.tiff.length - (built.offsets.gps as number)).fill(0)
    );
  });

  it('is a no-op when GPSInfo is absent, zero, or there is no GPS IFD', () => {
    const noGps = buildExif({ ifd0: { entries: [ASCII(EXIF_TAGS.make, 'Old', 8)] } });
    skipResult(noGps.block, { strip: ['gps'] });

    const zeroPointer = buildExif({ ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] } });
    // Pointer tag patched to 0 by omitting the gps IFD from the layout.
    skipResult(zeroPointer.block, { strip: ['gps'] });
  });

  it.each<[string, EntrySpec]>([
    ['wrong type', { tag: EXIF_TAGS.gpsIfd, type: 2, count: 1, value: 50 }],
    ['count != 1', { tag: EXIF_TAGS.gpsIfd, type: 4, count: 2, value: 50 }],
  ])('skips the strip when the GPS pointer is malformed (%s)', (_label, pointer) => {
    const built = buildExif({ ifd0: { entries: [pointer] } });
    skipResult(built.block, { strip: ['gps'] });
  });

  it('skips the strip when the GPS IFD is unparsable or its chain loops', () => {
    const pointer = (offset: number): EntrySpec => ({
      tag: EXIF_TAGS.gpsIfd,
      type: 4,
      count: 1,
      offset,
    });
    const badIfd = buildExif({ ifd0: { entries: [pointer(500)] } });
    skipResult(badIfd.block, { strip: ['gps'] });

    const loop = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
      gps: { entries: [] },
    });
    const gpsOffset = loop.offsets.gps as number;
    putU32(loop.tiff, gpsOffset + 2, gpsOffset, loop.le);
    skipResult(loop.block, { strip: ['gps'] });
  });

  it('skips the whole strip when a GPS external region leaves the block or overlaps other data', () => {
    const cases: Array<{ label: string; makeEntry: (gps: number, data: number) => EntrySpec }> = [
      {
        label: 'offset below header',
        makeEntry: () => ({ tag: 2, type: 5, count: 1, offset: 4 }),
      },
      {
        label: 'offset past block',
        makeEntry: () => ({ tag: 2, type: 5, count: 1, offset: 0xfffffff0 }),
      },
      {
        label: 'overlaps IFD0 table',
        makeEntry: () => ({ tag: 2, type: 5, count: 1, offset: 8 }),
      },
    ];
    for (const { label, makeEntry } of cases) {
      const built = buildExif({
        ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
        gps: { entries: [makeEntry(0, 0)] },
      });
      const result = editExifBlock(built.block, { strip: ['gps'] });
      expect(result, label).toBe(built.block);
    }

    // GPS external region overlapping a non-GPS tag's data.
    const overlapData = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps'), ASCII(EXIF_TAGS.make, 'OldMake', 12)] },
      gps: { entries: [{ tag: 2, type: 5, count: 1, offset: 0 }] },
    });
    const makeEntry = entryOf(overlapData.tiff, overlapData.le, overlapData.offsets.ifd0, EXIF_TAGS.make);
    const gpsEntry = entryOf(overlapData.tiff, overlapData.le, overlapData.offsets.gps as number, 2);
    putU32(overlapData.tiff, gpsEntry.fieldAt, makeEntry.offset, overlapData.le);
    expect(editExifBlock(overlapData.block, { strip: ['gps'] })).toBe(overlapData.block);

    // GPS IFD table overlapping non-GPS data.
    const overlapTable = buildExif({
      ifd0: {
        entries: [
          POINTER(EXIF_TAGS.gpsIfd, 'gps'),
          { tag: EXIF_TAGS.make, type: 2, count: 20, offset: 0 },
        ],
      },
      gps: { entries: [SHORT(1, 2)] },
    });
    const fakeMake = entryOf(overlapTable.tiff, overlapTable.le, overlapTable.offsets.ifd0, EXIF_TAGS.make);
    putU32(overlapTable.tiff, fakeMake.fieldAt, overlapTable.offsets.gps as number, overlapTable.le);
    expect(editExifBlock(overlapTable.block, { strip: ['gps'] })).toBe(overlapTable.block);

    // GPS IFD table overlapping the IFD0 table (pointer aimed at IFD0).
    const tableOverlap = buildExif({
      ifd0: { entries: [{ tag: EXIF_TAGS.gpsIfd, type: 4, count: 1, offset: 8 }] },
    });
    expect(editExifBlock(tableOverlap.block, { strip: ['gps'] })).toBe(tableOverlap.block);
  });

  it('leaves other requested edits applied when the GPS strip is skipped for overlap', () => {
    const built = buildExif({
      ifd0: {
        entries: [
          POINTER(EXIF_TAGS.gpsIfd, 'gps'),
          ASCII(EXIF_TAGS.make, 'OldMake', 12),
        ],
      },
      gps: { entries: [{ tag: 2, type: 5, count: 1, offset: 8 }] },
    });
    const result = editExifBlock(built.block, { set: { make: 'Kept' }, strip: ['gps'] });
    expect(result).not.toBe(built.block);
    const tiff = result.subarray(6);
    expect(asciiText(tiff, entryOf(tiff, built.le, built.offsets.ifd0, EXIF_TAGS.make))).toBe('Kept');
    // GPS pointer is untouched because the strip was skipped.
    const pointer = entryOf(tiff, built.le, built.offsets.ifd0, EXIF_TAGS.gpsIfd);
    expect(pointer.offset).toBe(built.offsets.gps);
  });

  it('strips serial identifiers from a LINKED Exif sub-IFD (chain coverage)', () => {
    // The serial strip covers the whole linked Exif chain — identifier tags
    // in a linked IFD must not evade the privacy claim (the GPS strip already
    // walks its chain). Two-pass build: the tail offset is a function of the
    // tables+data sizes only, so pass 1 measures it and pass 2 links it.
    const pass1 = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'FIRST', 4)], next: 0 },
      tail: new Uint8Array(18),
    });
    const secondIfdOffset = pass1.tailOffset as number;

    // The linked IFD: count 1, one inline ASCII BodySerialNumber, next 0.
    const secondIfd = new Uint8Array(18);
    putU16(secondIfd, 0, 1, true); // entry count
    putU16(secondIfd, 2, EXIF_TAGS.bodySerialNumber, true);
    putU16(secondIfd, 4, 2, true); // ASCII
    putU32(secondIfd, 6, 4, true); // count 4 -> inline value field
    secondIfd.set(Uint8Array.from('SER1', (c) => c.charCodeAt(0)), 10);

    const linked = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'FIRST', 4)], next: secondIfdOffset },
      tail: secondIfd,
    });

    const edited = editExifBlock(linked.block, { strip: ['serial'] });
    expect(edited).not.toBe(linked.block);
    const tiff = edited.subarray(EXIF_MARKER.length);
    const le = linked.le;
    const firstSerial = entryOf(tiff, le, linked.offsets.exif as number, EXIF_TAGS.bodySerialNumber);
    expect(Array.from(asciiBytes(tiff, firstSerial))).toEqual([0, 0, 0, 0]);
    const secondSerial = entryOf(tiff, le, secondIfdOffset, EXIF_TAGS.bodySerialNumber);
    expect(Array.from(asciiBytes(tiff, secondSerial))).toEqual([0, 0, 0, 0]);
    // The entry and its count survive — readers see an empty string.
    expect(secondSerial.count).toBe(4);
    expect(secondSerial.type).toBe(2);
  });

  it('strips GPS data made only of inline entries', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
      gps: { entries: [SHORT(1, 2), { tag: 0, type: 1, count: 4, bytes: new Uint8Array([2, 3, 0, 0]) }] },
    });
    const result = editExifBlock(built.block, { strip: ['gps'] });
    expect(result).not.toBe(built.block);
    const gpsOffset = built.offsets.gps as number;
    expect(
      Array.from(result.subarray(6).subarray(gpsOffset, gpsOffset + 2 + 2 * 12 + 4))
    ).toEqual(new Array(2 + 2 * 12 + 4).fill(0));
  });
});

describe('editExifBlock — serial strip', () => {
  const buildSerialBlock = (endian: Endian = 'II'): BuiltExif =>
    buildExif({
      endian,
      ifd0: {
        entries: [
          ASCII(EXIF_TAGS.make, 'CameraMake', 12),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
        ],
      },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.cameraOwnerName, 'Owner-1', 8),
          ASCII(EXIF_TAGS.bodySerialNumber, 'ABC', 4),
          ASCII(EXIF_TAGS.lensSerialNumber, 'LENS-123456', 12),
          ASCII(EXIF_TAGS.imageUniqueId, '0123456789abcdef0123456789abcdef', 33),
          ASCII(EXIF_TAGS.lensModel, 'Keep lens', 16),
        ],
      },
    });

  it.each<Endian>(['II', 'MM'])(
    'zeroes inline and external standard identifier payloads in %s order',
    (endian) => {
      const built = buildSerialBlock(endian);
      const before = Array.from(built.block);
      const exifOffset = built.offsets.exif as number;
      const tiff = built.tiff;
      const external = entryOf(tiff, built.le, exifOffset, EXIF_TAGS.cameraOwnerName);
      const inline = entryOf(tiff, built.le, exifOffset, EXIF_TAGS.bodySerialNumber);
      const lensSerial = entryOf(tiff, built.le, exifOffset, EXIF_TAGS.lensSerialNumber);
      const unique = entryOf(tiff, built.le, exifOffset, EXIF_TAGS.imageUniqueId);
      expect(inline.count).toBe(4);

      const result = editExifBlock(built.block, { strip: ['serial'] });
      expect(result).not.toBe(built.block);
      expect(Array.from(built.block)).toEqual(before);
      const edited = result.subarray(6);

      for (const entry of [external, inline, lensSerial, unique]) {
        const kept = entryOf(edited, built.le, exifOffset, entry.tag);
        expect(kept.type).toBe(2);
        expect(kept.count).toBe(entry.count);
        expect(kept.fieldAt).toBe(entry.fieldAt);
      }
      for (const entry of [external, lensSerial, unique]) {
        expect(Array.from(edited.subarray(entry.offset, entry.offset + entry.count))).toEqual(
          new Array(entry.count).fill(0)
        );
      }
      // Inline value field is zeroed entirely.
      expect(Array.from(edited.subarray(inline.fieldAt, inline.fieldAt + 4))).toEqual([0, 0, 0, 0]);
      // Non-identifier tags survive.
      expect(asciiText(edited, entryOf(edited, built.le, built.offsets.ifd0, EXIF_TAGS.make))).toBe(
        'CameraMake'
      );
      expect(asciiText(edited, entryOf(edited, built.le, exifOffset, EXIF_TAGS.lensModel))).toBe(
        'Keep lens'
      );
    }
  );

  it('zeroes every duplicate identifier entry', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-A', 10),
          ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-B', 10),
        ],
      },
    });
    const exifOffset = built.offsets.exif as number;
    const entries = entriesOf(built.tiff, built.le, exifOffset);
    expect(entries).toHaveLength(2);
    const result = editExifBlock(built.block, { strip: ['serial'] });
    const edited = result.subarray(6);
    for (const entry of entries) {
      expect(Array.from(edited.subarray(entry.offset, entry.offset + entry.count))).toEqual(
        new Array(entry.count).fill(0)
      );
    }
  });

  it('is a no-op when identifier tags are absent or the Exif sub-IFD is missing', () => {
    const noSerial = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [ASCII(EXIF_TAGS.lensModel, 'Lens', 8)] },
    });
    skipResult(noSerial.block, { strip: ['serial'] });

    const noExif = buildExif({ ifd0: { entries: [ASCII(EXIF_TAGS.make, 'Old', 8)] } });
    skipResult(noExif.block, { strip: ['serial'] });
  });

  it('skips non-ASCII payloads and wrong-type identifier entries without touching valid ones', () => {
    const builder = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.bodySerialNumber, 'SER-1', 8),
          { tag: EXIF_TAGS.lensSerialNumber, type: 2, count: 8, bytes: new Uint8Array([0xff, 0xfe, 0, 0, 0, 0, 0, 0]) },
          { tag: EXIF_TAGS.cameraOwnerName, type: 4, count: 1, value: 7 },
        ],
      },
    });
    const exifOffset = builder.offsets.exif as number;
    const result = editExifBlock(builder.block, { strip: ['serial'] });
    const edited = result.subarray(6);
    const body = entryOf(edited, builder.le, exifOffset, EXIF_TAGS.bodySerialNumber);
    expect(Array.from(edited.subarray(body.offset, body.offset + body.count))).toEqual(new Array(8).fill(0));
    const lens = entryOf(edited, builder.le, exifOffset, EXIF_TAGS.lensSerialNumber);
    expect(Array.from(edited.subarray(lens.offset, lens.offset + lens.count))).toEqual([
      0xff, 0xfe, 0, 0, 0, 0, 0, 0,
    ]);
    // Inline non-ASCII payload is skipped too.
    const inline = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [{ tag: EXIF_TAGS.bodySerialNumber, type: 2, count: 4, bytes: new Uint8Array([0x41, 0x80, 0, 0]) }],
      },
    });
    skipResult(inline.block, { strip: ['serial'] });
  });

  it('skips an identifier whose external offset overlaps another tag without touching that tag', () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.lensModel, 'Keep lens', 16),
          ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL', 8),
          ASCII(EXIF_TAGS.cameraOwnerName, 'Owner', 8),
        ],
      },
    });
    const exifOffset = built.offsets.exif as number;
    const lens = entryOf(built.tiff, built.le, exifOffset, EXIF_TAGS.lensModel);
    const body = entryOf(built.tiff, built.le, exifOffset, EXIF_TAGS.bodySerialNumber);
    putU32(built.tiff, body.fieldAt, lens.offset, built.le);
    const owner = entryOf(built.tiff, built.le, exifOffset, EXIF_TAGS.cameraOwnerName);
    const result = editExifBlock(built.block, { strip: ['serial'] });
    const edited = result.subarray(6);
    // Owner still gets zeroed, lens stays intact, overlapping body tag is skipped.
    expect(Array.from(edited.subarray(owner.offset, owner.offset + owner.count))).toEqual(
      new Array(owner.count).fill(0)
    );
    expect(asciiText(edited, entryOf(edited, built.le, exifOffset, EXIF_TAGS.lensModel))).toBe(
      'Keep lens'
    );
    // The skipped tag still reads through to the payload it pointed at, untouched.
    expect(asciiText(edited, entryOf(edited, built.le, exifOffset, EXIF_TAGS.bodySerialNumber))).toBe(
      'Keep len'
    );
  });

  it('composes with set edits and GPS stripping', () => {
    const built = buildExif({
      ifd0: {
        entries: [
          ASCII(EXIF_TAGS.make, 'OldMake', 12),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
          POINTER(EXIF_TAGS.gpsIfd, 'gps'),
        ],
      },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL', 8),
          ASCII(EXIF_TAGS.lensModel, 'Old lens', 16),
        ],
      },
      gps: { entries: [SHORT(1, 2)] },
    });
    const exifOffset = built.offsets.exif as number;
    const body = entryOf(built.tiff, built.le, exifOffset, EXIF_TAGS.bodySerialNumber);
    const result = editExifBlock(built.block, {
      set: { make: 'NewMake', lensModel: 'New lens' },
      strip: ['gps', 'serial'],
    });
    const edited = result.subarray(6);
    expect(asciiText(edited, entryOf(edited, built.le, built.offsets.ifd0, EXIF_TAGS.make))).toBe('NewMake');
    expect(asciiText(edited, entryOf(edited, built.le, exifOffset, EXIF_TAGS.lensModel))).toBe('New lens');
    expect(Array.from(edited.subarray(body.offset, body.offset + body.count))).toEqual(new Array(8).fill(0));
    expect(entryOf(edited, built.le, built.offsets.ifd0, EXIF_TAGS.gpsIfd).offset).toBe(0);
  });
});

describe('editExifBlock — malformed input and no-op contracts', () => {
  it('returns the input reference for empty spec or non-EXIF blocks', () => {
    const built = buildExif(fullSpec());
    expect(editExifBlock(built.block, {})).toBe(built.block);
    expect(editExifBlock(built.block, { set: {}, strip: [] })).toBe(built.block);
    for (const bad of [
      new Uint8Array(0),
      new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0]),
      new Uint8Array([...EXIF_MARKER, 0, 0, 0, 0, 0, 0, 0, 0]),
      new Uint8Array([...EXIF_MARKER, ...new Uint8Array([0x49, 0x49, 43, 0, 8, 0, 0, 0, 0, 0, 0, 0])]),
    ]) {
      expect(editExifBlock(bad, { set: { make: 'X' } })).toBe(bad);
    }
  });

  it('returns the input reference when the TIFF header points at unparsable IFD0 locations', () => {
    const cases: Array<(tiff: Uint8Array, le: boolean) => void> = [
      (tiff, le) => putU32(tiff, 4, 0, le), // offset below 8
      (tiff, le) => putU32(tiff, 4, 2, le), // offset below 8
      (tiff, le) => putU32(tiff, 4, 0xffffff, le), // past the block
      (tiff, le) => putU32(tiff, 4, tiff.length - 1, le), // count field truncated
      (tiff, le) => {
        // entry count claim overflows the block
        putU16(tiff, 8, 0xffff, le);
      },
    ];
    for (const mutate of cases) {
      const built = buildExif(fullSpec());
      mutate(built.tiff, built.le);
      skipResult(built.block, { set: { make: 'X' } });
    }
  });

  it('returns the input reference when the scan throws unexpectedly', () => {
    const hostile = Object.defineProperty({}, 'length', {
      get() {
        throw new Error('boom');
      },
    }) as unknown as Uint8Array;
    expect(editExifBlock(hostile, { set: { make: 'X' } })).toBe(hostile);
  });
});

describe('editExifBlock — strip verification (fail-closed contract)', () => {
  // A strip request that cannot be fully applied must be REPORTED as
  // unverified: the convertHeic pre-pass withholds injection rather than
  // shipping unstripped metadata (no metadata beats unstripped metadata).

  it('reports verified for an empty spec and for set-only specs', () => {
    const built = buildExif(fullSpec());
    const empty = editExifBlockFull(built.block, {});
    expect(empty.stripVerified).toBe(true);
    expect(empty.block).toBe(built.block);

    // Set-only on a block whose GPS pointer is hostile: no strip requested,
    // so the verification signal stays vacuously true.
    const hostileGps = buildExif({
      ifd0: {
        entries: [
          ASCII(EXIF_TAGS.make, 'OldMake', 12),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
          { tag: EXIF_TAGS.gpsIfd, type: 4, count: 1, offset: 4 },
        ],
      },
      exif: { entries: [ASCII(EXIF_TAGS.lensModel, 'Lens', 8)] },
    });
    const setOnly = editExifBlockFull(hostileGps.block, { set: { make: 'NewMake' } });
    expect(setOnly.stripVerified).toBe(true);
  });

  it('reports verified when the strips ran cleanly', () => {
    const built = buildExif({
      ifd0: {
        entries: [POINTER(EXIF_TAGS.exifIfd, 'exif'), POINTER(EXIF_TAGS.gpsIfd, 'gps')],
      },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12)] },
      gps: { entries: [SHORT(1, 2)] },
    });
    const result = editExifBlockFull(built.block, { strip: ['gps', 'serial'] });
    expect(result.stripVerified).toBe(true);
    expect(result.block).not.toBe(built.block); // both strips applied
  });

  it('reports verified when GPS is absent (verifiably nothing to strip)', () => {
    const noGps = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12)] },
    });
    const result = editExifBlockFull(noGps.block, { strip: ['gps', 'serial'] });
    expect(result.stripVerified).toBe(true);
    expect(result.block).not.toBe(noGps.block); // the serial strip applied
  });

  it('reports UNVERIFIED when one requested strip verifies and the other refuses', () => {
    // The conjunction is load-bearing: each requested strip's verdict must
    // survive the other. GPS verifiably absent (nothing to strip) + serial
    // refused must report false — a refactor that let one verdict overwrite
    // the other (`stripVerified = gps.verified`) would report true and ship
    // the unstripped block on the refusing side.
    const serialRefused = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [SHORT(EXIF_TAGS.bodySerialNumber, 7)] },
    });
    expect(
      editExifBlockFull(serialRefused.block, { strip: ['gps', 'serial'] }).stripVerified
    ).toBe(false);

    // Mirror direction: clean serial + refused GPS (external region below
    // the header) with both strips requested — catches the inverse refactor.
    const gpsRefused = buildExif({
      ifd0: {
        entries: [POINTER(EXIF_TAGS.exifIfd, 'exif'), POINTER(EXIF_TAGS.gpsIfd, 'gps')],
      },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12)] },
      gps: { entries: [{ tag: 2, type: 5, count: 1, offset: 4 }] },
    });
    expect(
      editExifBlockFull(gpsRefused.block, { strip: ['gps', 'serial'] }).stripVerified
    ).toBe(false);
  });

  it('reports UNVERIFIED when the GPS strip is refused (overlap, unparsable, loop)', () => {
    // External region below the header.
    const overlap = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
      gps: { entries: [{ tag: 2, type: 5, count: 1, offset: 4 }] },
    });
    expect(editExifBlockFull(overlap.block, { strip: ['gps'] }).stripVerified).toBe(false);

    // Unparsable GPS IFD location.
    const badIfd = buildExif({
      ifd0: { entries: [{ tag: EXIF_TAGS.gpsIfd, type: 4, count: 1, offset: 500 }] },
    });
    expect(editExifBlockFull(badIfd.block, { strip: ['gps'] }).stripVerified).toBe(false);

    // Looping next-IFD chain.
    const loop = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps')] },
      gps: { entries: [] },
    });
    const gpsOffset = loop.offsets.gps as number;
    putU32(loop.tiff, gpsOffset + 2, gpsOffset, loop.le);
    expect(editExifBlockFull(loop.block, { strip: ['gps'] }).stripVerified).toBe(false);
  });

  it('reports UNVERIFIED when the scan is incomplete (unknown TIFF type)', () => {
    // The security review's case: one tag of an unknown type anywhere in a
    // scanned IFD makes the scan incomplete — a strip request can no longer
    // be verified, so the caller withholds the block.
    const built = buildExif({
      ifd0: {
        entries: [
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
          POINTER(EXIF_TAGS.gpsIfd, 'gps'),
          { tag: 0x1234, type: 13, count: 1 },
        ],
      },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12)] },
      gps: { entries: [SHORT(1, 2)] },
    });
    const result = editExifBlockFull(built.block, { strip: ['gps', 'serial'] });
    expect(result.stripVerified).toBe(false);
    expect(result.block).toBe(built.block); // nothing applied on an incomplete scan
  });

  it('reports UNVERIFIED when serial identifiers cannot be zeroed', () => {
    // Foreign TIFF type on an identifier tag.
    const wrongType = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: { entries: [SHORT(EXIF_TAGS.bodySerialNumber, 7)] },
    });
    expect(editExifBlockFull(wrongType.block, { strip: ['serial'] }).stripVerified).toBe(false);

    // Non-ASCII external payload — the valid neighbour still zeroes, but the
    // refused tag makes the whole strip unverified.
    const mixed = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.bodySerialNumber, 'SER-1', 8),
          {
            tag: EXIF_TAGS.lensSerialNumber,
            type: 2,
            count: 8,
            bytes: new Uint8Array([0xff, 0xfe, 0, 0, 0, 0, 0, 0]),
          },
        ],
      },
    });
    const mixedResult = editExifBlockFull(mixed.block, { strip: ['serial'] });
    expect(mixedResult.stripVerified).toBe(false);
    expect(mixedResult.block).not.toBe(mixed.block); // the valid one still zeroed

    // Inline non-ASCII payload.
    const inlineBad = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          { tag: EXIF_TAGS.bodySerialNumber, type: 2, count: 4, bytes: new Uint8Array([0x41, 0x80, 0, 0]) },
        ],
      },
    });
    expect(editExifBlockFull(inlineBad.block, { strip: ['serial'] }).stripVerified).toBe(false);

    // External offset overlapping another tag's data.
    const overlap = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          ASCII(EXIF_TAGS.lensModel, 'Keep lens', 16),
          ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL', 8),
        ],
      },
    });
    const exifOffset = overlap.offsets.exif as number;
    const lens = entryOf(overlap.tiff, overlap.le, exifOffset, EXIF_TAGS.lensModel);
    const body = entryOf(overlap.tiff, overlap.le, exifOffset, EXIF_TAGS.bodySerialNumber);
    putU32(overlap.tiff, body.fieldAt, lens.offset, overlap.le);
    expect(editExifBlockFull(overlap.block, { strip: ['serial'] }).stripVerified).toBe(false);
  });

  it('reports verified for non-Exif blocks and UNVERIFIED for unparsable IFD0 with a strip', () => {
    // No Exif marker: verifiably nothing to strip.
    const plain = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(editExifBlockFull(plain, { strip: ['gps', 'serial'] }).stripVerified).toBe(true);

    // Unparsable IFD0: a strip request cannot be verified.
    const built = buildExif(fullSpec());
    putU32(built.tiff, 4, 0xfffffff0, built.le);
    expect(editExifBlockFull(built.block, { strip: ['gps'] }).stripVerified).toBe(false);
  });
});
