import { describe, expect, it, vi } from 'vitest';
import { sniffLivp } from '../../src/livp-walker';
import { isLivp, heicFromLivp } from '../../src/livp';
import { isLivp as entryIsLivp, heicFromLivp as entryHeicFromLivp } from '../../src/index';
import { HeicConverterError } from '../../src/errors';
import {
  buildZip,
  buildMov,
  qtAtom,
  handCraftedMov,
  patchU16,
  patchU32,
  patchU32be,
  findEocdOffset,
  findCdOffset,
} from './helpers/livp-zip';

const STILL = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
const VIDEO = new Uint8Array([0xca, 0xfe, 0xba, 0xbe]);
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const expectCode = async (
  promise: Promise<unknown>,
  code: string,
  messagePart?: RegExp
): Promise<HeicConverterError> => {
  const error = await promise.catch((e) => e);
  expect(error).toBeInstanceOf(HeicConverterError);
  expect((error as HeicConverterError).code).toBe(code);
  if (messagePart) {
    expect((error as Error).message).toMatch(messagePart);
  }
  return error as HeicConverterError;
};

describe('public entry wrappers', () => {
  it('delegates isLivp and heicFromLivp through the lazy entry façade', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    expect(await entryIsLivp(zip)).toBe(true);
    expect(await entryHeicFromLivp(zip)).toMatchObject({ heic: STILL, mov: null });
  });
});

describe('isLivp — structural verdicts', () => {
  it('accepts a ZIP listing a .heic entry even when the entry bytes are junk', async () => {
    // The structural contract: name-based over a validated central directory,
    // not content decoding.
    const zip = buildZip([{ name: 'image.heic', data: new Uint8Array([1, 2, 3]) }]);
    expect(await isLivp(zip)).toBe(true);
    expect(sniffLivp(zip)).toBe(true);
  });

  it('accepts .heif and case-insensitive entry names', async () => {
    expect(await isLivp(buildZip([{ name: 'photo.HEIF', data: STILL }]))).toBe(true);
    expect(await isLivp(buildZip([{ name: 'IMG_1234.JPG', data: STILL }, { name: 'x.heic', data: STILL }]))).toBe(true);
  });

  it('rejects a ZIP without a still entry', async () => {
    const zip = buildZip([
      { name: 'movie.mov', data: VIDEO },
      { name: 'notes.txt', data: STILL },
    ]);
    expect(await isLivp(zip)).toBe(false);
    expect(sniffLivp(zip)).toBe(false);
  });

  it('returns false for garbage, empty, and truncated input', async () => {
    expect(await isLivp(new Uint8Array([1, 2, 3, 4, 5]))).toBe(false);
    expect(await isLivp(new Uint8Array(0))).toBe(false);
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    // Truncate the EOCD away — comment-length consistency then fails.
    expect(await isLivp(zip.subarray(0, zip.length - 30))).toBe(false);
  });

  it('rejects ZIP64 sentinels and the locator at its standard position', async () => {
    // CD size/offset sentinels.
    const sentinel = buildZip([{ name: 'image.heic', data: STILL }]);
    const eocd = findEocdOffset(sentinel);
    patchU32(sentinel, eocd + 12, 0xffffffff); // cdSize
    expect(await isLivp(sentinel)).toBe(false);
    const sentinel2 = buildZip([{ name: 'image.heic', data: STILL }]);
    patchU32(sentinel2, findEocdOffset(sentinel2) + 16, 0xffffffff); // cdOffset
    expect(await isLivp(sentinel2)).toBe(false);

    // The ZIP64 EOCD locator sits immediately before the EOCD by spec.
    const located = buildZip([{ name: 'image.heic', data: STILL }]);
    const eocdPos = findEocdOffset(located);
    const locator = Uint8Array.from([0x50, 0x4b, 0x06, 0x07]);
    located.set(locator, eocdPos - 20);
    expect(await isLivp(located)).toBe(false);
    await expectCode(heicFromLivp(located), 'invalid_livp', /ZIP64/);
  });

  it('does not false-positive on the ZIP64 locator signature inside compressed data', async () => {
    // `PK\x06\x07` — the very signature the position-based check looks for —
    // inside a STORED entry's bytes is a collision, not a marker: the archive
    // still parses. A window-scan implementation would reject this archive,
    // so the test discriminates the position-based rule (injecting the EOCD64
    // RECORD signature `PK\x06\x06` instead would prove nothing — the walker
    // never checks for it anywhere).
    const collision = Uint8Array.from([0x50, 0x4b, 0x06, 0x07, 0x41, 0x42, 0x43, 0x44]);
    const zip = buildZip([{ name: 'image.heic', data: collision }]);
    expect(await isLivp(zip)).toBe(true);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, collision)).toBe(true);
  });

  it('rejects encrypted and multi-disk archives', async () => {
    const encrypted = buildZip([{ name: 'image.heic', data: STILL, flags: 0x0001 }]);
    expect(await isLivp(encrypted)).toBe(false);
    await expectCode(heicFromLivp(encrypted), 'invalid_livp', /encrypted/);

    const multiDisk = buildZip([{ name: 'image.heic', data: STILL }]);
    const eocd = findEocdOffset(multiDisk);
    patchU16(multiDisk, eocd + 4, 1); // disk number
    expect(await isLivp(multiDisk)).toBe(false);
    await expectCode(heicFromLivp(multiDisk), 'invalid_livp', /multi-disk/);
  });

  it('enforces the 64-entry cap', async () => {
    const entries = Array.from({ length: 65 }, (_unused, i) => ({
      name: `entry-${i}.txt`,
      data: STILL,
    }));
    const zip = buildZip(entries);
    expect(await isLivp(zip)).toBe(false);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /64-entry cap/);
  });

  it('rejects malformed central directories', async () => {
    const base = buildZip([{ name: 'image.heic', data: STILL }]);
    // cdSize past the buffer.
    const oversized = base.slice();
    patchU32(oversized, findEocdOffset(oversized) + 12, 0x7fffffff);
    await expectCode(heicFromLivp(oversized), 'invalid_livp', /past the buffer/);

    // cdSize disagreeing with the walked entries.
    const mismatch = base.slice();
    patchU32(mismatch, findEocdOffset(mismatch) + 12, findU32At(mismatch, findEocdOffset(mismatch) + 12) + 1);
    await expectCode(heicFromLivp(mismatch), 'invalid_livp', /disagrees/);

    // Entry count disagreement (split-archive marker).
    const split = base.slice();
    patchU16(split, findEocdOffset(split) + 8, 0); // entriesOnDisk = 0 != total 1
    await expectCode(heicFromLivp(split), 'invalid_livp', /counts disagree/);

    // EOCD 0xFFFF count sentinels (ZIP64 markers).
    const countSentinel = base.slice();
    patchU16(countSentinel, findEocdOffset(countSentinel) + 8, 0xffff);
    await expectCode(heicFromLivp(countSentinel), 'invalid_livp', /ZIP64/);

    // CD entry ZIP64 sentinels: compSize / uncompSize / localHeaderOffset.
    for (const field of [20, 24, 42]) {
      const cdSentinel = base.slice();
      patchU32(cdSentinel, findCdOffset(cdSentinel) + field, 0xffffffff);
      await expectCode(heicFromLivp(cdSentinel), 'invalid_livp', /ZIP64/);
    }

    // CD entry disk 0xFFFF (multi-disk marker).
    const entryDisk = base.slice();
    patchU16(entryDisk, findCdOffset(entryDisk) + 34, 0xffff);
    await expectCode(heicFromLivp(entryDisk), 'invalid_livp', /multi-disk/);

    // Truncated central directory: the offset points 10 bytes before the end
    // with a matching cdSize, so the entry itself cannot fit.
    const truncated = base.slice();
    const truncEocd = findEocdOffset(truncated);
    patchU32(truncated, truncEocd + 16, truncated.length - 10); // cdOffset
    patchU32(truncated, truncEocd + 12, 10); // cdSize
    await expectCode(heicFromLivp(truncated), 'invalid_livp', /truncated central-directory entry/);

    // Bad central-directory entry signature.
    const badSig = base.slice();
    badSig.set([0x50, 0x4b, 0x09, 0x09], findCdOffset(badSig));
    await expectCode(heicFromLivp(badSig), 'invalid_livp', /central-directory entry signature/);
  });

  it('honors the EOCD comment (bounded tail scan, consistency-checked)', async () => {
    const comment = new Uint8Array([0x50, 0x4b, 0x07, 0x08, 0x41]);
    const zip = buildZip([{ name: 'image.heic', data: STILL }], comment);
    expect(await isLivp(zip)).toBe(true);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
  });

  it('rejects an EOCD whose comment length disagrees with the buffer', async () => {
    const comment = new Uint8Array([0x41, 0x42, 0x43]);
    const zip = buildZip([{ name: 'image.heic', data: STILL }], comment);
    // Corrupt the comment length: the backward scan must not settle on a
    // record whose extent does not end at the buffer end.
    patchU16(zip, findEocdOffset(zip) + 20, 0xffff);
    expect(await isLivp(zip)).toBe(false);
  });
});

function findU32At(bytes: Uint8Array, at: number): number {
  return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

describe('heicFromLivp — extraction', () => {
  it('round-trips a stored entry byte-for-byte', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
    expect(parts.mov).toBeNull();
    expect(parts.contentIdentifier).toBeUndefined();
  });

  it('round-trips a deflate entry byte-for-byte', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL, deflate: true }]);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
  });

  it('pairs the first still with the first video in central-directory order', async () => {
    const second = new Uint8Array([9, 9, 9, 9]);
    const zip = buildZip([
      { name: 'a.heic', data: STILL },
      { name: 'b.heic', data: second },
      { name: 'v1.mov', data: VIDEO },
      { name: 'v2.mp4', data: second },
    ]);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
    expect(parts.mov).not.toBeNull();
    expect(bytesEqual(parts.mov as Uint8Array, VIDEO)).toBe(true);
  });

  it('rejects an archive without a still entry', async () => {
    const zip = buildZip([{ name: 'movie.mov', data: VIDEO }]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /no \.heic\/\.heif entry/);
  });

  it('tolerates the data-descriptor flag with zeroed local sizes', async () => {
    // Flag bit 3: the local header's sizes/CRC are zero (they trail the data);
    // the central-directory sizes win.
    const zip = buildZip([
      { name: 'image.heic', data: STILL, flags: 0x0008, localSizesZeroed: true },
    ]);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
  });

  it('tolerates a zeroed local method on a deflate data descriptor', async () => {
    // Flag bit 3 + a zeroed local method is the writer's "sizes and method
    // trail the data" shape — the CD method governs the inflate.
    const zip = buildZip([
      {
        name: 'image.heic',
        data: STILL,
        deflate: true,
        flags: 0x0008,
        localMethod: 0,
        localSizesZeroed: true,
      },
    ]);
    const parts = await heicFromLivp(zip);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
  });

  it('rejects a data descriptor whose local method still contradicts', async () => {
    const zip = buildZip([
      { name: 'image.heic', data: STILL, deflate: true, flags: 0x0008, localMethod: 4 },
    ]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /contradicts/);
  });

  it('rejects a local header whose method contradicts the central directory', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL, localMethod: 8 }]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /contradicts/);
  });

  it('rejects unsupported compression methods', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL, method: 12 }]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /unsupported compression method 12/);
  });

  it('rejects hostile local-header offsets and signatures', async () => {
    const pastBuffer = buildZip([{ name: 'image.heic', data: STILL }]);
    const cd = findCdOffset(pastBuffer);
    // Local header offset field lives at CD entry + 42.
    patchU32(pastBuffer, cd + 42, 0x7ffffff0);
    await expectCode(heicFromLivp(pastBuffer), 'invalid_livp', /past the buffer/);

    const badSig = buildZip([{ name: 'image.heic', data: STILL }]);
    // Point the local offset at a region with no PK\x03\x04 signature.
    patchU32(badSig, findCdOffset(badSig) + 42, 4);
    await expectCode(heicFromLivp(badSig), 'invalid_livp', /local file header signature/);
  });

  it('rejects central-directory entries that overrun the buffer', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    const cd = findCdOffset(zip);
    patchU16(zip, cd + 28, 0xffff); // nameLen past the buffer
    await expectCode(heicFromLivp(zip), 'invalid_livp', /past the buffer/);
  });
});

describe('heicFromLivp — caps and hostile payloads', () => {
  it('sanitizes the attacker-controlled entry name in the over-cap message', async () => {
    // Control characters and unbounded length must not reach error.message:
    // the name is stripped (control chars -> space) and clamped like the
    // decoder-detail sanitizer in src/wasm/wrapper.ts.
    // The name must still classify as the still (ends in .heic) — the
    // hostile payload rides the prefix, where the sanitizer must catch it.
    const hostileName = `evil\n<img src=x onerror=alert(1)>\u0000\u0007${'x'.repeat(295)}.heic`;
    const zip = buildZip([
      { name: hostileName, data: STILL, declaredUncompSize: 300 * 1024 * 1024 },
    ]);
    const error = await expectCode(heicFromLivp(zip), 'invalid_livp');
    const message = (error as Error).message;
    // Asserting the CONTROL CHARS are gone is the point — same rule waiver
    // as the walker's sanitizer.
    // eslint-disable-next-line no-control-regex
    expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(message.length).toBeLessThan(400);
    expect(message).toContain('over the');
  });

  it('rejects a declared size over the 256 MiB per-entry cap before streaming', async () => {
    const zip = buildZip([
      { name: 'image.heic', data: STILL, declaredUncompSize: 300 * 1024 * 1024 },
    ]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /declares .* bytes, over the/);
  });

  it('cancels a lying deflate bomb at the streaming cap', async () => {
    // 257 MiB of zeros compress to a few hundred KB; the central directory
    // declares 1 MiB, so only the streaming counter catches the lie. This
    // test transiently allocates ~256 MiB — the cap firing is the point.
    const bomb = new Uint8Array(257 * 1024 * 1024);
    const zip = buildZip([
      { name: 'image.heic', data: bomb, deflate: true, declaredUncompSize: 1024 * 1024 },
    ]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /256 MiB decompressed cap/);
  }, 60_000);

  it('rejects a deflate entry whose compressed extent overruns the buffer', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL, deflate: true }]);
    patchU32(zip, findCdOffset(zip) + 20, 0x7fffffff); // compSize
    await expectCode(heicFromLivp(zip), 'invalid_livp', /past the buffer/);
  });

  it('rejects a declared total over the 512 MiB cap before extraction', async () => {
    // One oversized entry trips the TOTAL gate first — the per-entry 256 MiB
    // pre-check lives inside extractEntry, which runs after this gate.
    const zip = buildZip([{ name: 'image.heic', data: STILL, declaredUncompSize: 0x7fffffff }]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /total declared payload exceeds the 512 MiB cap/);
  });

  it('rejects a stored entry whose declared size overruns the buffer', async () => {
    // 200 MiB declared: under both caps, so the stored slice's buffer check
    // is what fires.
    const zip = buildZip([
      { name: 'image.heic', data: STILL, declaredUncompSize: 200 * 1024 * 1024 },
    ]);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /past the buffer/);
  });

  it('rejects a local header whose name length overruns the data start', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    patchU16(zip, 26, 0xffff); // local nameLen
    await expectCode(heicFromLivp(zip), 'invalid_livp', /past the buffer/);
  });

  it('maps an absent DecompressionStream to unsupported_environment', async () => {
    vi.stubGlobal('DecompressionStream', undefined);
    try {
      const zip = buildZip([{ name: 'image.heic', data: STILL, deflate: true }]);
      await expectCode(heicFromLivp(zip), 'unsupported_environment', /deflate-raw/);
      // Stored-only archives need no probe and still work.
      const stored = buildZip([{ name: 'image.heic', data: STILL }]);
      const parts = await heicFromLivp(stored);
      expect(bytesEqual(parts.heic, STILL)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('maps a refusing DecompressionStream constructor to unsupported_environment', async () => {
    // A realm may HAVE the constructor yet reject the format with TypeError;
    // the probe constructs, not just typeofs.
    vi.stubGlobal(
      'DecompressionStream',
      class {
        constructor() {
          throw new TypeError('Unsupported format: deflate-raw');
        }
      }
    );
    try {
      const zip = buildZip([{ name: 'image.heic', data: STILL, deflate: true }]);
      await expectCode(heicFromLivp(zip), 'unsupported_environment', /deflate-raw/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('heicFromLivp — contentIdentifier', () => {
  const UUID = 'D1C2B3A4-0000-4111-9222-333344445555';

  const zipWithMov = (mov: Uint8Array): Uint8Array =>
    buildZip([
      { name: 'image.heic', data: STILL },
      { name: 'movie.mov', data: mov },
    ]);

  const indexOfFourcc = (bytes: Uint8Array, type: string): number => {
    for (let i = 0; i + 4 <= bytes.length; i++) {
      if (
        bytes[i] === type.charCodeAt(0) &&
        bytes[i + 1] === type.charCodeAt(1) &&
        bytes[i + 2] === type.charCodeAt(2) &&
        bytes[i + 3] === type.charCodeAt(3)
      ) {
        return i;
      }
    }
    return -1;
  };

  it('reads the identifier from a top-level meta (ISO-BMFF placement)', async () => {
    const parts = await heicFromLivp(zipWithMov(buildMov(UUID)));
    expect(parts.contentIdentifier).toBe(UUID);
  });

  it('reads the identifier from a meta nested inside moov (the real Apple shape)', async () => {
    // ExifTool's Movie table + the forum14874 real-sample dump: Apple Live
    // Photo MOVs nest `meta` under `moov`. The top-level placement remains
    // the fallback; both must resolve.
    const nested = buildMov(UUID, { nestMetaInMoov: true });
    const parts = await heicFromLivp(zipWithMov(nested));
    expect(parts.contentIdentifier).toBe(UUID);
  });

  it('omits the field when the MOV lacks the key or the metadata', async () => {
    const bare = await heicFromLivp(zipWithMov(buildMov()));
    expect(bare.mov).not.toBeNull();
    expect(bare.contentIdentifier).toBeUndefined();
    expect('contentIdentifier' in bare).toBe(false);

    // A MOV with no `meta` atom at all: fail-safe, field absent.
    const ftypOnly = new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]);
    const noMeta = await heicFromLivp(zipWithMov(ftypOnly));
    expect(noMeta.contentIdentifier).toBeUndefined();
  });

  it('omits the field on malformed MOV metadata without failing extraction', async () => {
    // keys count past the cap → parseQKeys bails. NB: the count field is a
    // QuickTime integer — patch it with the BE writer (the LE patcher would
    // land the value byteswapped and the cap would not fire).
    const badCount = buildMov(UUID);
    patchU32be(badCount, indexOfFourcc(badCount, 'keys') + 8, 0x10000);
    expect((await heicFromLivp(zipWithMov(badCount))).contentIdentifier).toBeUndefined();

    // data atom with a foreign type → findDataAtom bails, item skipped.
    const badType = buildMov(UUID);
    const dataAt = indexOfFourcc(badType, 'data');
    badType.set([0x64, 0x61, 0x74, 0x78], dataAt); // 'datx'
    expect((await heicFromLivp(zipWithMov(badType))).contentIdentifier).toBeUndefined();

    // ilst item with a truncated size → the walk bails.
    const badItem = buildMov(UUID);
    const ilstAt = indexOfFourcc(badItem, 'ilst');
    patchU32(badItem, ilstAt + 4, 4); // item size < 8
    expect((await heicFromLivp(zipWithMov(badItem))).contentIdentifier).toBeUndefined();

    // keys atom too small for its header → parseQKeys bails. NB: patching a
    // BUILT mov's keys size breaks the atom walk before parseQKeys (the
    // following atoms are then misread), so the hand-crafted cases below are
    // the ones that reach the reader internals.
    const tinyKeys = buildMov(UUID);
    patchU32(tinyKeys, indexOfFourcc(tinyKeys, 'keys') - 4, 8); // keys atom size 8
    expect((await heicFromLivp(zipWithMov(tinyKeys))).contentIdentifier).toBeUndefined();
  });

  it('covers the QuickTime reader internals with hand-crafted atoms', async () => {
    const KEY = 'com.apple.quicktime.content.identifier';
    const u32b = (v: number): Uint8Array =>
      // Big-endian, as every QuickTime integer is — the "b" is real here
      // (the pre-fix copy wrote little-endian, pinning the wrong shape).
      new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
    const asciiB = (str: string): Uint8Array => Uint8Array.from(str, (c) => c.charCodeAt(0));
    const concatB = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
      let at = 0;
      for (const part of parts) {
        out.set(part, at);
        at += part.length;
      }
      return out;
    };
    // One keys entry: [len u32]['mdta'][name (+ padding)] — len includes the
    // len field, and the reader truncates the name at its first NUL.
    const keyEntry = (name: string, padding = 0): Uint8Array => {
      const padded = concatB(asciiB(name), new Uint8Array(padding));
      return concatB(u32b(8 + padded.length), asciiB('mdta'), padded);
    };
    const keysAtom = (entries: Uint8Array[], count?: number): Uint8Array =>
      qtAtom('keys', concatB(u32b(0), u32b(count ?? entries.length), ...entries));
    const dataAtom = (value: string, sizeOverride?: number): Uint8Array => {
      const payload = concatB(u32b(1), new Uint8Array([0, 0]), new Uint8Array([0, 0]), asciiB(value));
      return concatB(u32b(sizeOverride ?? payload.length + 8), asciiB('data'), payload);
    };
    // Keyed item: the 1-based key index occupies the TYPE field; the content
    // begins directly with the data atom (ExifTool's ProcessMOV/WriteKeys).
    const ilstItem = (keyIndex: number, data: Uint8Array): Uint8Array =>
      concatB(u32b(8 + data.length), u32b(keyIndex), data);

    // NUL-padded name: the reader truncates at the NUL and the item resolves.
    const nulPadded = handCraftedMov([
      keysAtom([keyEntry(KEY, 4)]),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(nulPadded))).contentIdentifier).toBe(UUID);

    // keys atom too small for its header: parseQKeys bails on the first
    // check (the hand-crafted layout keeps the atom walk honest, unlike the
    // patched-built-mov case above).
    const headerlessKeys = handCraftedMov([
      qtAtom('keys', new Uint8Array(0)),
      qtAtom('ilst', new Uint8Array(0)),
    ]);
    expect((await heicFromLivp(zipWithMov(headerlessKeys))).contentIdentifier).toBeUndefined();

    // keys count 2 with one entry: the entry loop overruns the atom.
    const countOverrun = handCraftedMov([
      keysAtom([keyEntry(KEY)], 2),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(countOverrun))).contentIdentifier).toBeUndefined();

    // keys entry len < 8: malformed entry.
    const shortEntry = handCraftedMov([
      keysAtom([concatB(u32b(4), asciiB('mdta'))]),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(shortEntry))).contentIdentifier).toBeUndefined();

    // keys entry len overruns the atom extent.
    const overrun = handCraftedMov([
      qtAtom('keys', concatB(u32b(0), u32b(1), u32b(1000), asciiB('mdta'), asciiB(KEY))),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(overrun))).contentIdentifier).toBeUndefined();

    // A keys list without the target key: targetIndex < 0.
    const otherKey = handCraftedMov([
      keysAtom([keyEntry('com.apple.quicktime.creationdate')]),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(otherKey))).contentIdentifier).toBeUndefined();

    // meta atom too small for its version/flags field: children > meta.end.
    const headerlessMeta = concatB(
      qtAtom('ftyp', concatB(asciiB('qt  '), u32b(0), asciiB('qt  '))),
      qtAtom('meta', new Uint8Array(0))
    );
    expect((await heicFromLivp(zipWithMov(headerlessMeta))).contentIdentifier).toBeUndefined();

    // Foreign fourcc type field (a non-indexed iTunes-style item): the type
    // reads as a huge "index" and never matches; the walk skips it.
    const foreignType = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', qtAtom('----', u32b(1))),
    ]);
    expect((await heicFromLivp(zipWithMov(foreignType))).contentIdentifier).toBeUndefined();

    // Keyed index with no data atom after it: findDataAtom bails, item skipped.
    const keyedWithoutData = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', concatB(u32b(8), u32b(1))),
    ]);
    expect((await heicFromLivp(zipWithMov(keyedWithoutData))).contentIdentifier).toBeUndefined();

    // Keyed item whose content is shorter than the minimum data atom: the
    // key index matches, then findDataAtom bails on its 16-byte extent and
    // the item is skipped. (The `size < 8` walk bail is pinned separately by
    // the badItem patch above — this row is 10 bytes, over that threshold.)
    const stubItem = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', concatB(u32b(10), u32b(1), new Uint8Array(2))),
    ]);
    expect((await heicFromLivp(zipWithMov(stubItem))).contentIdentifier).toBeUndefined();

    // Item for a different key index: skipped, walk ends.
    const otherIndex = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', ilstItem(2, dataAtom(UUID))),
    ]);
    expect((await heicFromLivp(zipWithMov(otherIndex))).contentIdentifier).toBeUndefined();

    // data atom smaller than its 16-byte header.
    const tinyData = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', ilstItem(1, concatB(u32b(12), asciiB('data'), u32b(1)))),
    ]);
    expect((await heicFromLivp(zipWithMov(tinyData))).contentIdentifier).toBeUndefined();

    // data atom extent overruns the item: the size check catches it.
    const overrunData = handCraftedMov([
      keysAtom([keyEntry(KEY)]),
      qtAtom('ilst', ilstItem(1, dataAtom(UUID, 1000))),
    ]);
    expect((await heicFromLivp(zipWithMov(overrunData))).contentIdentifier).toBeUndefined();
  });

  it('resolves only big-endian MOVs — the LE-negative control', async () => {
    // The pre-fix reader reused the ZIP parser's little-endian readers for
    // every QuickTime integer, so the fixtures shared the wrong endianness
    // and contentIdentifier was silently undefined on every real (big-endian)
    // Apple MOV — the exact symptom the layout fix was meant to cure, just
    // with endianness instead of atom layout as the cause. This row pins the
    // boundary: an LE-constructed MOV (the pre-fix shape) resolves to
    // nothing, while the BE builders (buildMov/qtAtom, the hand-crafted rows
    // above, and the regenerated committed fixture) resolve.
    const le16 = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
    const le32 = (v: number): Uint8Array =>
      new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
    const leAscii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
    const leConcat = (...parts: Uint8Array[]): Uint8Array => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const leAtom = (type: string, payload: Uint8Array): Uint8Array =>
      leConcat(le32(8 + payload.length), leAscii(type), payload);
    const nameBytes = leAscii('com.apple.quicktime.content.identifier');
    const keys = leAtom(
      'keys',
      leConcat(le32(0), le32(1), le32(8 + nameBytes.length), leAscii('mdta'), nameBytes)
    );
    const data = leAtom('data', leConcat(le32(1), le16(0), le16(0), leAscii(UUID)));
    const item = leConcat(le32(8 + data.length), le32(1), data);
    const leMov = leConcat(
      leAtom('ftyp', leConcat(leAscii('qt  '), le32(0), leAscii('qt  '))),
      leAtom('moov', leAtom('meta', leConcat(le32(0), keys, leAtom('ilst', item))))
    );
    expect((await heicFromLivp(zipWithMov(leMov))).contentIdentifier).toBeUndefined();
  });
});

describe('isLivp / heicFromLivp — input forms', () => {
  it('accepts ArrayBuffer and Blob, rejects unsupported types', async () => {
    const zip = buildZip([{ name: 'image.heic', data: STILL }]);
    const parts = await heicFromLivp(zip.buffer as ArrayBuffer);
    expect(bytesEqual(parts.heic, STILL)).toBe(true);
    expect(await isLivp(new Blob([new Uint8Array(zip)]))).toBe(true);
    await expectCode(heicFromLivp(42 as unknown as Parameters<typeof heicFromLivp>[0]), 'invalid_input');
    await expectCode(isLivp(null as unknown as Parameters<typeof isLivp>[0]), 'invalid_input');
  });

  it('treats an empty central directory as not-a-Live-Photo', async () => {
    const zip = buildZip([]);
    expect(await isLivp(zip)).toBe(false);
    await expectCode(heicFromLivp(zip), 'invalid_livp', /no \.heic\/\.heif entry/);
  });
});
