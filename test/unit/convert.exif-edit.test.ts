import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  expectRejectedUpFront,
  mockState,
  resetConvertMocks,
} from './helpers/convert-mocks';
import {
  ASCII,
  POINTER,
  RATIONAL,
  SHORT,
  asciiText,
  buildExif,
  entriesOf,
  entryOf,
  getU16,
  rationalOf,
} from './helpers/exif-block';
import { EXIF_TAGS } from '../../src/render/exif';
import { __resetExifStripWithheldWarning } from '../../src/render/canvas';

vi.mock('../../src/render/canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/canvas')>();
  const { mockState: state } = await import('./helpers/convert-mocks');
  return {
    ...actual,
    renderAndEncode: state.renderAndEncodeMock,
    assertEncodeEnvironment: state.assertEncodeEnvironmentMock,
    assertEncodeCapability: state.assertEncodeCapabilityMock,
    assertBackgroundColor: state.assertBackgroundColorMock,
  };
});

vi.mock('../../src/wasm', async () => {
  const { MockLibheifDecoder } = await import('./helpers/convert-mocks');
  return { LibheifDecoder: MockLibheifDecoder };
});

import { convertHeic, convertMany } from '../../src/index';
import type { ConvertOptions, ExifEditOptions, ExifEdits } from '../../src/types';

const INPUT = new Uint8Array([1, 2, 3]);

const richSpec = () => ({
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
      ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12),
    ],
  },
  gps: {
    entries: [
      SHORT(1, 2),
      RATIONAL(2, [
        [37, 1],
        [46, 1],
        [1234, 100],
      ]),
    ],
  },
});

const decodedWithBlock = (block: Uint8Array) => ({
  width: 2,
  height: 2,
  data: new Uint8ClampedArray(2 * 2 * 4).fill(255),
  exif: block,
});


describe('convertHeic - exif option validation', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('rejects exif without a truthy preserveExif before decoding', async () => {
    await expectRejectedUpFront(
      convertHeic(INPUT, { exif: { set: { make: 'Acme' } } }),
      'invalid_input',
      /preserveExif: true or 'safe'/
    );
    await expectRejectedUpFront(
      convertHeic(INPUT, { preserveExif: false, exif: {} }),
      'invalid_input',
      /preserveExif: true or 'safe'/
    );
  });

  it('rejects preserveExif outside true/false/"safe" with the dedicated message', async () => {
    const invalid: Array<[unknown, string]> = [
      ['yes', 'yes'],
      ['all', 'all'],
      [1, '1'],
      [null, 'null'],
    ];
    for (const [value, text] of invalid) {
      await expectRejectedUpFront(
        convertHeic(INPUT, { preserveExif: value } as unknown as ConvertOptions),
        'invalid_input',
        new RegExp(`preserveExif must be true, false, or 'safe', got: ${text}`)
      );
    }
    await expectRejectedUpFront(
      convertHeic(INPUT, { preserveExif: 'yes', exif: {} } as unknown as ConvertOptions),
      'invalid_input',
      /preserveExif must be true, false, or 'safe', got: yes/
    );
  });

  it.each(['webp', 'avif', 'svg', 'WEBP'] as const)(
    'rejects exif with non-EXIF target format %s before decoding',
    async (to) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          to: to as ConvertOptions['to'],
          preserveExif: true,
          exif: { set: { make: 'Acme' } },
        }),
        'invalid_format',
        new RegExp(`EXIF-carrying target format \\(jpeg or png\\), got: ${to.toLowerCase()}`)
      );
    }
  );

  it.each(['jpeg', 'jpg', 'png', 'JPG', 'PNG'] as const)(
    'accepts exif with EXIF-carrying format %s',
    async (to) => {
      await expect(
        convertHeic(INPUT, {
          to: to as ConvertOptions['to'],
          preserveExif: true,
          exif: { set: { make: 'Acme' }, strip: ['gps'] },
        })
      ).resolves.toBeInstanceOf(Blob);
      expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    }
  );

  it.each([null, [], 'gps', 42] as unknown[])(
    'rejects malformed exif container %j',
    async (exif) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, { preserveExif: true, exif: exif as ConvertOptions['exif'] }),
        'invalid_input',
        /exif must be an object/
      );
    }
  );

  it('rejects unknown top-level exif keys', async () => {
    await expectRejectedUpFront(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { stripAll: true } as unknown as ConvertOptions['exif'],
      }),
      'invalid_input',
      /unknown exif option "stripAll"/
    );
  });

  it('accepts an empty exif object as a no-op', async () => {
    await expect(
      convertHeic(INPUT, { preserveExif: true, exif: {} })
    ).resolves.toBeInstanceOf(Blob);
  });

  it.each([null, [], 'x', 7] as unknown[])(
    'rejects malformed exif.set container %j',
    async (set) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { set: set as ExifEditOptions['set'] },
        }),
        'invalid_input',
        /exif\.set must be an object/
      );
    }
  );

  it('rejects unknown exif.set keys', async () => {
    await expectRejectedUpFront(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { set: { exposure: 1 } as unknown as ExifEdits },
      }),
      'invalid_input',
      /unknown exif edit "exposure"/
    );
  });

  it.each<[string, unknown]>([
    ['zero', 0],
    ['negative', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['string', '2.8'],
    ['below rational precision', 1e-9],
    ['above 32-bit numerator', 1e6],
  ])('rejects %s in fNumber and focalLength', async (_label, value) => {
    for (const key of ['fNumber', 'focalLength'] as const) {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { set: { [key]: value } as ExifEdits },
        }),
        'invalid_input',
        new RegExp(`${key} `)
      );
    }
  });

  it('accepts rational boundary values (smallest and largest representable)', async () => {
    for (const value of [0.0001, 429496.7295]) {
      resetConvertMocks();
      await expect(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { set: { fNumber: value, focalLength: value } },
        })
      ).resolves.toBeInstanceOf(Blob);
    }
  });

  it.each<[string, unknown]>([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['string', '400'],
    ['above 32-bit', 0x100000000],
  ])('rejects %s ISO', async (_label, iso) => {
    await expectRejectedUpFront(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { set: { iso: iso as number } },
      }),
      'invalid_input',
      /iso must be a positive integer/
    );
  });

  it('accepts ISO boundary values 1 and 4294967295', async () => {
    for (const iso of [1, 0xffffffff]) {
      resetConvertMocks();
      await expect(
        convertHeic(INPUT, { preserveExif: true, exif: { set: { iso } } })
      ).resolves.toBeInstanceOf(Blob);
    }
  });

  it.each<[string, unknown, RegExp]>([
    ['null', null, /positive number or a fraction string/],
    ['object', {}, /positive number or a fraction string/],
    ['empty string', '', /fraction like "1\/120"/],
    ['no slash', '1', /fraction like "1\/120"/],
    ['zero denominator', '1/0', /fraction like "1\/120"/],
    ['zero numerator', '0/1', /fraction like "1\/120"/],
    ['leading zero', '01/2', /fraction like "1\/120"/],
    ['negative', '-1/2', /fraction like "1\/120"/],
    ['spaces', ' 1/2', /fraction like "1\/120"/],
    ['double slash', '1/2/3', /fraction like "1\/120"/],
    ['fractional parts', '1.5/2', /fraction like "1\/120"/],
    ['numerator overflow', '4294967296/1', /must fit in 32 bits/],
    ['denominator overflow', '1/4294967296', /must fit in 32 bits/],
    ['zero number', 0, /exposureTime must be a positive finite number/],
    ['NaN number', Number.NaN, /exposureTime must be a positive finite number/],
    ['too-precise number', 1e-9, /outside the representable RATIONAL range/],
  ])('rejects invalid exposureTime (%s)', async (_label, value, pattern) => {
    await expectRejectedUpFront(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { set: { exposureTime: value as number | string } },
      }),
      'invalid_input',
      pattern
    );
  });

  it('accepts exposureTime fraction and numeric forms at the edges', async () => {
    for (const exposureTime of ['1/120', '4294967295/1', '1/4294967295', 0.5, 429496.7]) {
      resetConvertMocks();
      await expect(
        convertHeic(INPUT, { preserveExif: true, exif: { set: { exposureTime } } })
      ).resolves.toBeInstanceOf(Blob);
    }
  });

  it.each(['dateTimeOriginal', 'lensModel', 'make', 'model'] as const)(
    'rejects non-string and non-ASCII %s values',
    async (key) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { set: { [key]: 123 } as ExifEdits },
        }),
        'invalid_input',
        new RegExp(`${key} must be a string`)
      );
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { set: { [key]: 'caf\u00e9' } },
        }),
        'invalid_input',
        new RegExp(`${key} must contain ASCII characters only`)
      );
    }
  );

  it('accepts ASCII strings including empty and DEL', async () => {
    await expect(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { set: { make: '', model: 'A\u007f', dateTimeOriginal: '2026:01:02 03:04:05', lensModel: 'x' } },
      })
    ).resolves.toBeInstanceOf(Blob);
  });

  it.each([null, 'gps', {}, 1] as unknown[])(
    'rejects non-array exif.strip %j',
    async (strip) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { strip: strip as ExifEditOptions['strip'] },
        }),
        'invalid_input',
        /exif\.strip must be an array/
      );
    }
  );

  it.each(['camera', 'all', 1, null] as unknown[])(
    'rejects unknown exif.strip member %j',
    async (member) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, {
          preserveExif: true,
          exif: { strip: [member] as ExifEditOptions['strip'] },
        }),
        'invalid_input',
        /exif\.strip entries must be 'gps' or 'serial'/
      );
    }
  );

  it('accepts strip values including duplicates and empty', async () => {
    await expect(
      convertHeic(INPUT, {
        preserveExif: true,
        exif: { strip: ['gps', 'serial', 'gps'] },
      })
    ).resolves.toBeInstanceOf(Blob);
    resetConvertMocks();
    await expect(
      convertHeic(INPUT, { preserveExif: true, exif: { strip: [] } })
    ).resolves.toBeInstanceOf(Blob);
  });

  it('convertMany shares the same up-front validation', async () => {
    const error = await convertMany([INPUT], { exif: { set: { make: 'Acme' } } }).catch((e) => e);
    expect(error).toMatchObject({ code: 'invalid_input' });
    expect(mockState.decoderInstances).toHaveLength(0);
    expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
  });
});

describe('convertHeic - exif pre-pass before render', () => {
  beforeEach(() => {
    resetConvertMocks();
    __resetExifStripWithheldWarning();
  });

  it('applies set edits and strips before render, passing a shallow copy with nine positional args', async () => {
    const built = buildExif(richSpec());
    const before = Array.from(built.block);
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    const result = await convertHeic(INPUT, {
      preserveExif: true,
      exif: {
        set: {
          make: 'NewMake',
          model: 'NewModel',
          exposureTime: '1/125',
          fNumber: 2.8,
          iso: 400,
          dateTimeOriginal: '2026:01:02 03:04:05',
          focalLength: 35,
          lensModel: 'New lens',
        },
        strip: ['gps', 'serial'],
      },
    });

    expect(result).toBeInstanceOf(Blob);
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(9);
    expect(args[1]).toBe('jpeg');
    expect(args[6]).toBe(true);

    const passed = args[0] as typeof decoded;
    expect(passed).not.toBe(decoded); // shallow copy because edits changed the block
    expect(passed.width).toBe(decoded.width);
    expect(passed.height).toBe(decoded.height);
    expect(passed.data).toBe(decoded.data);
    expect(passed.exif).not.toBe(decoded.exif);
    // Source block is never mutated.
    expect(Array.from(decoded.exif)).toEqual(before);
    expect(Array.from(built.block)).toEqual(before);

    const edited = passed.exif as Uint8Array;
    const tiff = edited.subarray(6);
    const { le, offsets } = built;
    const ifd0 = offsets.ifd0;
    const exif = offsets.exif as number;
    const gps = offsets.gps as number;
    const text = (ifd: number, tag: number): string =>
      asciiText(tiff, entryOf(tiff, le, ifd, tag));

    expect(text(ifd0, EXIF_TAGS.make)).toBe('NewMake');
    expect(text(ifd0, EXIF_TAGS.model)).toBe('NewModel');
    expect(text(exif, EXIF_TAGS.dateTimeOriginal)).toBe('2026:01:02 03:04:05');
    expect(text(exif, EXIF_TAGS.lensModel)).toBe('New lens');
    expect(rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.exposureTime))).toEqual([1, 125]);
    expect(rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.fNumber))).toEqual([28000, 10000]);
    expect(rationalOf(tiff, le, entryOf(tiff, le, exif, EXIF_TAGS.focalLength))).toEqual([
      350000, 10000,
    ]);
    const iso = entryOf(tiff, le, exif, EXIF_TAGS.isoSpeedRatings);
    expect(getU16(tiff, iso.fieldAt, le)).toBe(400);

    // GPS pointer value and GPS IFD table + external data are zeroed. The
    // GPS table can no longer be enumerated (count is zeroed), so the region
    // and data offsets are taken from the unedited original.
    const gpsEntries = entriesOf(built.tiff, le, gps);
    const latitude = gpsEntries.find((entry) => entry.tag === 2)!;
    const pointer = entryOf(tiff, le, ifd0, EXIF_TAGS.gpsIfd);
    expect(Array.from(tiff.subarray(pointer.fieldAt, pointer.fieldAt + 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(tiff.subarray(gps, gps + 2 + gpsEntries.length * 12 + 4))).toEqual(
      new Array(2 + gpsEntries.length * 12 + 4).fill(0)
    );
    expect(Array.from(tiff.subarray(latitude.offset, latitude.offset + 24))).toEqual(
      new Array(24).fill(0)
    );
    // Serial identifier payload is zeroed while entry and count are kept.
    const serial = entryOf(tiff, le, exif, EXIF_TAGS.bodySerialNumber);
    expect(serial.type).toBe(2);
    expect(serial.count).toBe(12);
    expect(Array.from(tiff.subarray(serial.offset, serial.offset + 12))).toEqual(
      new Array(12).fill(0)
    );
  });

  it('leaves the decoded object untouched when the edit changes nothing', async () => {
    const built = buildExif(richSpec());
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: true, exif: {} });

    const passed = mockState.renderAndEncodeMock.mock.calls[0][0] as typeof decoded;
    expect(passed).toBe(decoded);
    expect(passed.exif).toBe(built.block);
  });

  it('skips the pre-pass when the decoded image carries no EXIF block', async () => {
    const decoded = { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) };
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: true, exif: { set: { make: 'X' } } });

    const passed = mockState.renderAndEncodeMock.mock.calls[0][0] as typeof decoded & {
      exif?: Uint8Array;
    };
    expect(passed).toBe(decoded);
    expect(passed.exif).toBeUndefined();
  });

  it('leaves the decoded image untouched when no exif option is set', async () => {
    const built = buildExif(richSpec());
    const before = Array.from(built.block);
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: true });

    const passed = mockState.renderAndEncodeMock.mock.calls[0][0] as typeof decoded;
    expect(passed).toBe(decoded);
    expect(passed.exif).toBe(built.block);
    expect(Array.from(built.block)).toEqual(before);
  });

  it('runs the gps + serial preset for preserveExif "safe" without an exif option', async () => {
    const built = buildExif(richSpec());
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: 'safe' });

    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(9);
    // The boolean | 'safe' union is coerced to the boolean the render stage
    // expects at the single call site.
    expect(args[6]).toBe(true);

    const passed = args[0] as typeof decoded;
    expect(passed).not.toBe(decoded); // the preset edits changed the block
    expect(passed.exif).not.toBe(decoded.exif);

    const edited = passed.exif as Uint8Array;
    const tiff = edited.subarray(6);
    const { le, offsets } = built;
    const ifd0 = offsets.ifd0;
    const exif = offsets.exif as number;
    const gps = offsets.gps as number;
    const gpsEntries = entriesOf(built.tiff, le, gps);
    const pointer = entryOf(tiff, le, ifd0, EXIF_TAGS.gpsIfd);
    expect(Array.from(tiff.subarray(pointer.fieldAt, pointer.fieldAt + 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(tiff.subarray(gps, gps + 2 + gpsEntries.length * 12 + 4))).toEqual(
      new Array(2 + gpsEntries.length * 12 + 4).fill(0)
    );
    const serial = entryOf(tiff, le, exif, EXIF_TAGS.bodySerialNumber);
    expect(Array.from(tiff.subarray(serial.offset, serial.offset + serial.count))).toEqual(
      new Array(serial.count).fill(0)
    );
  });

  it('fails closed when a strip cannot be verified (incomplete scan)', async () => {
    // One unknown-type tag makes the scan incomplete: the strip cannot be
    // verified, so injection is withheld rather than shipping the unstripped
    // block — the privacy contract fails closed.
    const built = buildExif({
      ifd0: {
        entries: [
          { tag: 0x1234, type: 13, count: 1 },
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
          POINTER(EXIF_TAGS.gpsIfd, 'gps'),
        ],
      },
      exif: { entries: [ASCII(EXIF_TAGS.bodySerialNumber, 'SERIAL-1', 12)] },
      gps: { entries: [SHORT(1, 2)] },
    });
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: 'safe' });

    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(9);
    expect(args[6]).toBe(false); // withheld
    const passed = args[0] as typeof decoded;
    expect(passed.exif).toBe(decoded.exif); // unedited, just not injected
  });

  it('warns once per realm when a structural strip refusal withholds injection', async () => {
    // The chunk warning's indistinguishability principle applies to the
    // structural path too: a withheld injection must not look like a file
    // with no Exif item. One-time per realm keeps hostile batches quiet, and
    // the set-only degrade (no strip requested) never reaches this path.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const built = buildExif({
      ifd0: { entries: [{ tag: 0x1234, type: 13, count: 1 }] },
      exif: { entries: [ASCII(EXIF_TAGS.make, 'OldMake', 12)] },
    });
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: 'safe' });
    await convertHeic(INPUT, { preserveExif: 'safe' });

    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0] as string[])[0]).toMatch(/strip could not be verified/);
    for (const call of mockState.renderAndEncodeMock.mock.calls) {
      expect((call as unknown[])[6]).toBe(false); // both conversions withheld
    }
  });

  it('keeps the degrade-to-unedited behavior for set-only requests', async () => {
    // No strip requested: an incomplete scan degrades as documented — the
    // block passes through unedited and injection still runs.
    const built = buildExif({
      ifd0: { entries: [{ tag: 0x1234, type: 13, count: 1 }] },
      exif: { entries: [ASCII(EXIF_TAGS.make, 'OldMake', 12)] },
    });
    const decoded = decodedWithBlock(built.block);
    resetConvertMocks({ decodeImpl: async () => decoded });

    await convertHeic(INPUT, { preserveExif: true, exif: { set: { make: 'NewMake' } } });

    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(9);
    expect(args[6]).toBe(true); // not withheld — no strip was requested
    const passed = args[0] as typeof decoded;
    expect(passed).toBe(decoded); // the edit could not apply; block untouched
  });
});
