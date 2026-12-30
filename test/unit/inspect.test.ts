import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHeic, getHeicInfo } from '../../src/inspect';
import type { HeicInfo } from '../../src/inspect';
import { HeicConverterError } from '../../src/errors';
import { buildMutations } from '../../build-scripts/wasm-golden-table.mjs';
import {
  buildExif,
  ASCII,
  RATIONAL,
  SHORT,
  LONG,
  POINTER,
  putU16,
  putU32,
} from './helpers/exif-block';
import { EXIF_TAGS } from '../../src/render/exif';
import { DEPTH_XMP_PARITY_CASES, pickDepthXmpFields } from './helpers/depth-xmp-cases';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '../fixtures');
const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const hasWasm = existsSync(WASM_PATH);
const isCI = typeof process !== 'undefined' && !!process.env.CI;

const readFixture = (name: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));

// --- container builders (synthetic ISO-BMFF bytes for hostile-case tests) ---

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const u16b = (v: number): Uint8Array => new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
const u32b = (v: number): Uint8Array =>
  new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const box = (type: string, payload: Uint8Array): Uint8Array =>
  concat(u32b(8 + payload.length), ascii(type), payload);
const fullBox = (type: string, version: number, payload: Uint8Array): Uint8Array =>
  box(type, concat(new Uint8Array([version, 0, 0, 0]), payload));
const ftypBox = (major: string, compat: string[]): Uint8Array =>
  box('ftyp', concat(ascii(major), ...compat.map(ascii)));
const ispeBox = (w: number, h: number): Uint8Array => fullBox('ispe', 0, concat(u32b(w), u32b(h)));
const pitmBox = (id: number, version = 0): Uint8Array =>
  fullBox('pitm', version, version >= 1 ? u32b(id) : u16b(id));
const infeBox = (id: number, format: string, version = 2): Uint8Array =>
  fullBox(
    'infe',
    version,
    version >= 3
      ? concat(u32b(id), u16b(0), ascii(format), new Uint8Array([0]))
      : concat(u16b(id), u16b(0), ascii(format), new Uint8Array([0]))
  );
const iinfBox = (
  items: Array<{ id: number; format: string; infeVersion?: number }>,
  version = 0
): Uint8Array =>
  fullBox(
    'iinf',
    version,
    concat(version > 0 ? u32b(items.length) : u16b(items.length), ...items.map((it) => infeBox(it.id, it.format, it.infeVersion ?? 2)))
  );
const ipmaBox = (
  entries: Array<{ id: number; props: number[] }>,
  version?: number,
  trailing?: Uint8Array
): Uint8Array => {
  // Real files switch to 32-bit ids past u16; mirror that so the builder's
  // version byte matches what a producer would have written.
  const v = version ?? (entries.some((e) => e.id > 0xffff) ? 1 : 0);
  return fullBox(
    'ipma',
    v,
    concat(
      u32b(entries.length),
      ...entries.map((e) =>
        concat(v >= 1 ? u32b(e.id) : u16b(e.id), new Uint8Array([e.props.length]), new Uint8Array(e.props))
      ),
      ...(trailing ? [trailing] : [])
    )
  );
};
const irefBox = (entries: Array<{ type: string; from: number; tos: number[] }>, version = 0): Uint8Array => {
  const idSize = version === 0 ? 2 : 4;
  return fullBox(
    'iref',
    version,
    concat(
      ...entries.map((e) => {
        const size = 8 + idSize + 2 + e.tos.length * idSize;
        return concat(
          u32b(size),
          ascii(e.type),
          idSize === 4 ? u32b(e.from) : u16b(e.from),
          u16b(e.tos.length),
          ...e.tos.map((t) => (idSize === 4 ? u32b(t) : u16b(t)))
        );
      })
    )
  );
};
const metaBox = (children: Uint8Array[]): Uint8Array => fullBox('meta', 0, concat(...children));

interface Spec {
  major?: string;
  compat?: string[];
  pitm?: number | null;
  iinfVersion?: number;
  items?: Array<{ id: number; format: string; infeVersion?: number }>;
  props?: Uint8Array[];
  ipmaVersion?: number;
  assoc?: Array<{ id: number; props: number[] }>;
  ipmaTrailing?: Uint8Array;
  /** An unknown sibling inside `iprp` — walkers must skip it, not choke. */
  iprpExtra?: Uint8Array;
  refs?: Array<{ type: string; from: number; tos: number[] }>;
  irefVersion?: number;
  /** Extra meta children appended after iref (e.g. iloc). */
  extraChildren?: Uint8Array[];
  tail?: Uint8Array;
  noMeta?: boolean;
}

const container = (spec: Spec = {}): Uint8Array => {
  const parts: Uint8Array[] = [ftypBox(spec.major ?? 'heic', spec.compat ?? ['mif1'])];
  if (!spec.noMeta) {
    const children: Uint8Array[] = [];
    if (spec.pitm !== null) {
      const id = spec.pitm ?? 1;
      children.push(pitmBox(id, id > 0xffff ? 1 : 0));
    }
    if (spec.items) children.push(iinfBox(spec.items, spec.iinfVersion ?? 0));
    if (spec.props || spec.assoc || spec.iprpExtra) {
      children.push(
        box(
          'iprp',
          concat(
            box('ipco', concat(...(spec.props ?? []))),
            ...(spec.assoc ? [ipmaBox(spec.assoc, spec.ipmaVersion ?? 0, spec.ipmaTrailing)] : []),
            ...(spec.iprpExtra ? [spec.iprpExtra] : [])
          )
        )
      );
    }
    if (spec.refs) children.push(irefBox(spec.refs, spec.irefVersion ?? 0));
    if (spec.extraChildren) children.push(...spec.extraChildren);
    parts.push(metaBox(children));
  }
  if (spec.tail) parts.push(spec.tail);
  return concat(...parts);
};

const HAPPY = (): Spec => ({
  pitm: 1,
  items: [{ id: 1, format: 'hvc1' }],
  props: [ispeBox(100, 50)],
  assoc: [{ id: 1, props: [1] }],
});

/** `Exif\0\0` + a one-entry IFD carrying (or omitting) tag 274. */
const exifBlob = (
  tag274: number | null,
  endian: 'MM' | 'II' = 'MM',
  tagType = 3
): Uint8Array => {
  const le = endian === 'II';
  const w16 = (v: number): Uint8Array =>
    new Uint8Array(le ? [v & 0xff, (v >> 8) & 0xff] : [(v >> 8) & 0xff, v & 0xff]);
  const w32 = (v: number): Uint8Array =>
    new Uint8Array(
      le
        ? [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]
        : [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]
    );
  // Layout: sig(6) + TIFF magic(2) + 42(2) + IFD0 offset(4) + count(2) + entry(12) + next(4).
  // SHORT values carry 2 pad bytes; LONG values fill the field directly.
  const value = tag274 === null ? (tagType === 4 ? w32(0) : concat(w16(0), new Uint8Array([0, 0]))) : tagType === 4 ? w32(tag274) : concat(w16(tag274), new Uint8Array([0, 0]));
  return concat(
    ascii('Exif'),
    new Uint8Array([0, 0]),
    ascii(endian),
    w16(42),
    w32(8),
    w16(1),
    w16(tag274 === null ? 282 : 274),
    w16(tagType),
    w32(1),
    value,
    w32(0)
  );
};

const findSeq = (b: Uint8Array, seq: Uint8Array): number => {
  for (let i = 0; i + seq.length <= b.length; i++) {
    let hit = true;
    for (let j = 0; j < seq.length; j++) {
      if (b[i + j] !== seq[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
};

const isInfoShape = (v: unknown): boolean => {
  if (v === null) return true;
  const i = v as HeicInfo;
  return (
    typeof i.width === 'number' &&
    i.width > 0 &&
    typeof i.height === 'number' &&
    i.height > 0 &&
    typeof i.hasTransform === 'boolean' &&
    typeof i.imageCount === 'number' &&
    i.imageCount >= 0 &&
    typeof i.hasGainMap === 'boolean' &&
    typeof i.hasDepth === 'boolean' &&
    typeof i.brand === 'string' &&
    (i.orientation === undefined || (i.orientation >= 2 && i.orientation <= 8))
  );
};

// --- isHeic ---

describe('isHeic brand verdicts', () => {
  it('accepts HEIF-family brands', async () => {
    for (const major of ['heic', 'heix', 'hevc', 'heim', 'heis', 'heit', 'hevm', 'hevs', 'mif1', 'msf1', 'miaf']) {
      expect(await isHeic(container({ major, compat: [] })), major).toBe(true);
    }
    // compat-brand only (major is the generic MIAF brand in the wild)
    expect(await isHeic(ftypBox('jpg ', []) )).toBe(false);
    expect(await isHeic(container({ major: 'mif1', compat: ['heic'] }))).toBe(true);
  });

  it('rejects AVIF containers even when they list mif1', async () => {
    expect(await isHeic(container({ major: 'avif', compat: ['mif1', 'heic'] }))).toBe(false);
    expect(await isHeic(container({ major: 'avis', compat: ['mif1'] }))).toBe(false);
    // a HEIF brand in compat cannot rescue an avif major
    expect(await isHeic(container({ major: 'heic', compat: ['avif'] }))).toBe(false);
  });

  it('rejects non-HEIF content without throwing', async () => {
    expect(await isHeic(new Uint8Array(0))).toBe(false);
    expect(await isHeic(new Uint8Array(3))).toBe(false);
    expect(await isHeic(new Uint8Array(11))).toBe(false);
    expect(await isHeic(ascii('AAAAAAAABBBB'))).toBe(false); // type is not ftyp
    expect(await isHeic(box('qt  ', new Uint8Array(4)))).toBe(false);
    // declared size past the buffer still yields a verdict from visible brands
    const truncated = container({ major: 'heic', compat: ['mif1'] });
    expect(await isHeic(truncated.subarray(0, 16))).toBe(true);
  });

  it('throws invalid_input for unsupported input types only', async () => {
    await expect(isHeic(null as unknown as Blob)).rejects.toThrow(HeicConverterError);
    await expect(isHeic(42 as unknown as Blob)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

describe('isHeic input shapes', () => {
  it('accepts every HeicInput form', async () => {
    const bytes = readFixture('example.heic');
    expect(await isHeic(bytes)).toBe(true);
    expect(await isHeic(bytes.buffer.slice(0) as ArrayBuffer)).toBe(true);
    expect(await isHeic(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))).toBe(true);
    expect(await isHeic(new Blob([bytes]))).toBe(true);
  });
});

// --- getHeicInfo verdict contract ---

describe('getHeicInfo verdict contract', () => {
  it('throws invalid_input naming the detected brand for non-HEIC input', async () => {
    await expect(getHeicInfo(container({ major: 'qt  ', compat: [] }))).rejects.toMatchObject({
      code: 'invalid_input',
    });
    await expect(getHeicInfo(ascii('not a heic at all!!!!'))).rejects.toThrow(/none/);
  });

  it('returns null for HEIC-branded but structurally broken containers', async () => {
    expect(await getHeicInfo(container({ noMeta: true, tail: ascii('junkjunk') }))).toBeNull();
    expect(await getHeicInfo(container({ ...HAPPY(), noMeta: false, props: [], items: [{ id: 1, format: 'Exif' }], pitm: null }))).toBeNull();
  });
});

// --- committed fixtures ---

describe('committed fixtures', () => {
  it('peeks example.heic (two photos, mif1 major brand)', async () => {
    expect(await getHeicInfo(readFixture('example.heic'))).toEqual({
      width: 1280,
      height: 854,
      hasTransform: false,
      imageCount: 2,
      hasGainMap: false,
      hasDepth: false,
      brand: 'mif1',
    });
  });

  it('peeks the color fixtures', async () => {
    for (const name of ['colors-no-alpha.heic', 'colors-with-alpha.heic']) {
      expect(await getHeicInfo(readFixture(name)), name).toEqual({
        width: 64,
        height: 64,
        hasTransform: false,
        imageCount: 1,
        hasGainMap: false,
        hasDepth: false,
        brand: 'heic',
      });
    }
  });

  it('peeks exif-orientation-6.heic with the pending orientation', async () => {
    expect(await getHeicInfo(readFixture('exif-orientation-6.heic'))).toEqual({
      width: 1600,
      height: 1200,
      orientation: 6,
      // IFD0 carries only tag 274 — the summary is present but has no
      // shooting fields and no GPS.
      exif: { hasGps: false },
      hasTransform: false,
      imageCount: 1,
      hasGainMap: false,
      hasDepth: false,
      brand: 'heic',
    });
  });

  it('peeks irot-orientation-6.heic with the transform present and orientation withheld', async () => {
    expect(await getHeicInfo(readFixture('irot-orientation-6.heic'))).toEqual({
      width: 1600,
      height: 1200,
      exif: { hasGps: false },
      hasTransform: true,
      imageCount: 1,
      hasGainMap: false,
      hasDepth: false,
      brand: 'heic',
    });
  });

  it('peeks the synthetic portrait-depth fixture with depth summary', async () => {
    expect(await getHeicInfo(readFixture('portrait-depth.heic'))).toEqual({
      width: 128,
      height: 128,
      hasTransform: false,
      imageCount: 1,
      hasGainMap: false,
      hasDepth: true,
      depth: {
        width: 64,
        height: 64,
        bitDepth: 8,
        floatMinValue: 0.348389,
        floatMaxValue: 0.655762,
        accuracy: 'relative',
        simulatedAperture: 2.8,
      },
      brand: 'heic',
    });
  });

  it('peeks the real iPhone 17 Pro Max capture', async () => {
    const info = await getHeicInfo(readFixture('iphone17-pro-max-udr.heic'));
    expect(info).toEqual({
      width: 5712,
      height: 4284,
      // The metadata summary reads IFD0 (Make/Model, GPSInfo pointer) and the
      // Exif sub-IFD; Apple writes the rationals as exact integer ratios that
      // are not the decimal shorthand their lens labels advertise.
      exif: {
        make: 'Apple',
        model: 'iPhone 17 Pro Max',
        fNumber: 1244236 / 699009,
        iso: 200,
        focalLength: 253126 / 37417,
        dateTimeOriginal: '2026:12:07 12:54:50',
        lensModel: 'iPhone 17 Pro Max back triple camera 6.765mm f/1.78',
        hasGps: true,
      },
      hasTransform: true,
      imageCount: 1,
      // Apple UDR: the container carries a `tmap` gain-map item. Informational
      // — conversion renders the base layer (no gain-map tone mapping).
      hasGainMap: true,
      hasDepth: false,
      matteTypes: [
        'urn:com:apple:photo:2020:aux:semanticskymatte',
        'urn:com:apple:photo:2019:aux:semanticskinmatte',
        'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
      ],
      brand: 'heic',
    });
    // The container carries irot at rotation 0 (Apple writes it after
    // straighten edits) and EXIF 274 = 1; both policies withhold orientation.
    expect(info?.orientation).toBeUndefined();
  });
});
// --- synthetic containers: structure, fallbacks, malformed cases ---

describe('synthetic container parsing', () => {
  it('reads the happy path', async () => {
    expect(await getHeicInfo(container(HAPPY()))).toEqual({
      width: 100,
      height: 50,
      hasTransform: false,
      imageCount: 1,
      hasGainMap: false,
      hasDepth: false,
      brand: 'heic',
    });
  });

  it('reports hasGainMap for a synthetic tmap item without counting it as an image', async () => {
    // Apple UDR shape: the photo plus a `tmap` gain-map item. The gain map is
    // a metadata format — imageCount stays 1, hasGainMap flips true.
    const spec: Spec = {
      pitm: 1,
      items: [
        { id: 1, format: 'hvc1' },
        { id: 2, format: 'tmap' },
      ],
      props: [ispeBox(100, 50)],
      assoc: [{ id: 1, props: [1] }],
    };
    expect(await getHeicInfo(container(spec))).toEqual({
      width: 100,
      height: 50,
      hasTransform: false,
      imageCount: 1,
      hasGainMap: true,
      hasDepth: false,
      brand: 'heic',
    });
  });

  it('falls back to the first image item when pitm is absent', async () => {
    const spec: Spec = {
      pitm: null,
      items: [
        { id: 5, format: 'Exif' },
        { id: 7, format: 'hvc1' },
      ],
      props: [ispeBox(320, 240)],
      // no ipma: the single-ispe fallback carries the dims
    };
    expect(await getHeicInfo(container(spec))).toMatchObject({ width: 320, height: 240, imageCount: 1 });
  });

  it('returns null when pitm names a nonexistent item', async () => {
    expect(await getHeicInfo(container({ ...HAPPY(), pitm: 99 }))).toBeNull();
  });

  it('returns null when no pitm and no image-format items', async () => {
    expect(
      await getHeicInfo(container({ pitm: null, items: [{ id: 1, format: 'Exif' }], props: [ispeBox(8, 8)] }))
    ).toBeNull();
  });

  it('tolerates a missing ipma only when the ipco holds a single ispe', async () => {
    const single = container({ pitm: 1, items: [{ id: 1, format: 'hvc1' }], props: [ispeBox(64, 32)] });
    expect(await getHeicInfo(single)).toMatchObject({ width: 64, height: 32 });
    const two = container({
      pitm: 1,
      items: [{ id: 1, format: 'hvc1' }],
      props: [ispeBox(64, 32), ispeBox(16, 16)],
    });
    expect(await getHeicInfo(two)).toBeNull();
  });

  it('rejects zero extents', async () => {
    expect(await getHeicInfo(container({ ...HAPPY(), props: [ispeBox(0, 0)] }))).toBeNull();
    // either axis alone trips the guard
    expect(await getHeicInfo(container({ ...HAPPY(), props: [ispeBox(0, 8)] }))).toBeNull();
    expect(await getHeicInfo(container({ ...HAPPY(), props: [ispeBox(8, 0)] }))).toBeNull();
  });

  it('resolves dims through ipma even when the association lists non-ispe properties', async () => {
    // prop 1 = ispe, prop 2 = an "other" property the primary also carries
    const spec: Spec = { ...HAPPY(), props: [ispeBox(100, 50), box('colr', new Uint8Array([3, 8, 8, 8]))], assoc: [{ id: 1, props: [2, 1] }] };
    expect(await getHeicInfo(container(spec))).toMatchObject({ width: 100, height: 50 });
  });

  it('returns null when the association names no ispe (or an out-of-range index)', async () => {
    const otherOnly = container({ ...HAPPY(), props: [box('colr', new Uint8Array([3, 8, 8, 8]))], assoc: [{ id: 1, props: [1] }] });
    expect(await getHeicInfo(otherOnly)).toBeNull();
    const outOfRange = container({ ...HAPPY(), assoc: [{ id: 1, props: [99] }] });
    expect(await getHeicInfo(outOfRange)).toBeNull();
  });

  it('parses ipma version 1 (32-bit item ids) and merges duplicate entries', async () => {
    const spec: Spec = { ...HAPPY(), ipmaVersion: 1, assoc: [{ id: 1, props: [1] }, { id: 1, props: [1] }] };
    expect(await getHeicInfo(container(spec))).toMatchObject({ width: 100, height: 50 });
  });

  it('rejects ipma trailing bytes', async () => {
    expect(await getHeicInfo(container({ ...HAPPY(), ipmaTrailing: ascii('pad') }))).toBeNull();
  });

  it('skips unknown iprp siblings', async () => {
    const spec = { ...HAPPY(), iprpExtra: box('uuid', new Uint8Array([1, 2, 3, 4])) };
    expect(await getHeicInfo(container(spec))).toMatchObject({ width: 100, height: 50 });
  });

  it('parses iinf version 2 (u32 entry count) and infe version 3 (u32 ids)', async () => {
    const spec: Spec = {
      iinfVersion: 2,
      pitm: 70000,
      items: [{ id: 70000, format: 'hvc1', infeVersion: 3 }],
      props: [ispeBox(16, 9)],
      assoc: [{ id: 70000, props: [1] }],
    };
    expect(await getHeicInfo(container(spec))).toMatchObject({ width: 16, height: 9, imageCount: 1 });
  });

  it('rejects duplicate item ids and truncated infe entries', async () => {
    const dup = container({
      pitm: 1,
      items: [
        { id: 1, format: 'hvc1' },
        { id: 1, format: 'grid' },
      ],
      props: [ispeBox(8, 8)],
      assoc: [{ id: 1, props: [1] }],
    });
    expect(await getHeicInfo(dup)).toBeNull();
    const short = container(HAPPY());
    // truncate the last infe payload mid-header: the infe bounds guard trips
    const cut = short.subarray(0, short.length - 6);
    expect(await getHeicInfo(cut)).toBeNull();
  });
});

describe('iref exclusion semantics', () => {
  const tiled = (refs: Spec['refs']): Spec => ({
    ...HAPPY(),
    items: [
      { id: 1, format: 'grid' },
      { id: 2, format: 'hvc1' },
      { id: 3, format: 'hvc1' },
    ],
    props: [ispeBox(100, 50)],
    assoc: [{ id: 1, props: [1] }],
    refs,
  });

  it('excludes dimg tiles only when the referencing item is an image', async () => {
    // grid 1 derives from tiles 2,3 → both excluded, imageCount 1
    expect(await getHeicInfo(container(tiled([{ type: 'dimg', from: 1, tos: [2, 3] }])))).toMatchObject({ imageCount: 1 });
    // a tmap gain map also derives from the grid via dimg — that reference must
    // NOT exclude the photo itself (the from-side is not an image item)
    const gainMap: Spec = {
      ...tiled([{ type: 'dimg', from: 1, tos: [2, 3] }, { type: 'dimg', from: 4, tos: [1] }]),
      items: [...(tiled([]).items ?? []), { id: 4, format: 'tmap' }],
    };
    expect(await getHeicInfo(container(gainMap))).toMatchObject({ imageCount: 1 });
  });

  it('excludes auxl and thmb sources (the from side)', async () => {
    expect(await getHeicInfo(container(tiled([{ type: 'auxl', from: 2, tos: [1] }])))).toMatchObject({ imageCount: 2 });
    expect(await getHeicInfo(container(tiled([{ type: 'thmb', from: 3, tos: [1] }])))).toMatchObject({ imageCount: 2 });
  });

  it('parses iref version 1 (32-bit ids)', async () => {
    const spec = { ...tiled([{ type: 'dimg', from: 1, tos: [2, 3] }]), irefVersion: 1 };
    expect(await getHeicInfo(container(spec))).toMatchObject({ imageCount: 1 });
  });

  it('tolerates a dimg reference from an item id iinf never declared', async () => {
    // the `from` side is unknown → the ?? fallback treats it as non-image →
    // no exclusion fires and the photo still counts
    const spec = { ...HAPPY(), refs: [{ type: 'dimg', from: 99, tos: [1] }] };
    expect(await getHeicInfo(container(spec))).toMatchObject({ imageCount: 1 });
  });

  it('rejects malformed iref entries', async () => {
    expect(await getHeicInfo(container(tiled([{ type: 'dimg', from: 1, tos: [] }])))).toBeNull(); // zero references
    const mismatch = container(tiled([{ type: 'dimg', from: 1, tos: [2] }]));
    // corrupt the entry's reference count: the declared size no longer matches
    // the payload arithmetic (entry layout: [size][type][from][count][tos…])
    const dimgOff = findSeq(mismatch, ascii('dimg'));
    expect(dimgOff).toBeGreaterThan(-1);
    mismatch[dimgOff + 6] = 0;
    mismatch[dimgOff + 7] = 5;
    expect(await getHeicInfo(mismatch)).toBeNull();
    // truncate mid-entry
    const cut = container(tiled([{ type: 'dimg', from: 1, tos: [2, 3] }])).subarray(0, -4);
    expect(await getHeicInfo(cut)).toBeNull();
  });
});

describe('orientation scanning', () => {
  const withTail = (tail: Uint8Array): Spec => ({ ...HAPPY(), tail });

  it('reads tag 274 from big- and little-endian TIFF payloads', async () => {
    expect(await getHeicInfo(container(withTail(exifBlob(6, 'MM'))))).toMatchObject({ orientation: 6 });
    expect(await getHeicInfo(container(withTail(exifBlob(3, 'II'))))).toMatchObject({ orientation: 3 });
  });

  it('withholds orientation 1, out-of-range values, and missing tags', async () => {
    expect((await getHeicInfo(container(withTail(exifBlob(1)))))?.orientation).toBeUndefined();
    expect((await getHeicInfo(container(withTail(exifBlob(9)))))?.orientation).toBeUndefined();
    expect((await getHeicInfo(container(withTail(exifBlob(null)))))?.orientation).toBeUndefined();
  });

  it('withholds orientation when a transform fourcc is present anywhere', async () => {
    const irot = box('irot', new Uint8Array([0]));
    const imir = box('imir', new Uint8Array([0]));
    const a = await getHeicInfo(container(withTail(concat(exifBlob(6), irot))));
    expect(a).toMatchObject({ hasTransform: true });
    expect(a?.orientation).toBeUndefined();
    const b = await getHeicInfo(container(withTail(concat(exifBlob(6), imir))));
    expect(b?.hasTransform).toBe(true);
    expect(b?.orientation).toBeUndefined();
  });

  it('reads LONG-typed orientation tags and refuses other types', async () => {
    // type 4 (LONG) carries the value in the 4-byte field
    expect(await getHeicInfo(container(withTail(exifBlob(6, 'MM', 4))))).toMatchObject({ orientation: 6 });
    // the LONG range guard applies exactly like the SHORT one
    expect((await getHeicInfo(container(withTail(exifBlob(1, 'MM', 4)))))?.orientation).toBeUndefined();
    // a type the reader does not interpret (ASCII) is refused, not guessed
    expect((await getHeicInfo(container(withTail(exifBlob(6, 'MM', 2)))))?.orientation).toBeUndefined();
  });

  it('survives malformed TIFF structures without throwing', async () => {
    // signature exactly at the buffer end: the TIFF header does not fit
    const edge = concat(container(HAPPY()), ascii('Exif'), new Uint8Array([0, 0, 0x4d, 0x4d, 0, 0x2a]));
    expect((await getHeicInfo(edge))?.orientation).toBeUndefined();
    // exifBlob layout: IFD0 pointer at bytes 10–13, entry count at 14–15
    const badIfd = exifBlob(6);
    badIfd[10] = 0xff;
    badIfd[11] = 0xff;
    badIfd[12] = 0xff;
    badIfd[13] = 0xff;
    expect((await getHeicInfo(container(withTail(badIfd))))?.orientation).toBeUndefined();
    const zeroIfd = exifBlob(6);
    zeroIfd[14] = 0;
    zeroIfd[15] = 0;
    expect((await getHeicInfo(container(withTail(zeroIfd))))?.orientation).toBeUndefined();
    const fatIfd = exifBlob(6);
    fatIfd[14] = 0;
    fatIfd[15] = 65; // above the 64-entry sanity ceiling
    expect((await getHeicInfo(container(withTail(fatIfd))))?.orientation).toBeUndefined();
    const shortIfd = exifBlob(6).subarray(0, 20); // entry truncated mid-field
    expect((await getHeicInfo(container(withTail(shortIfd))))?.orientation).toBeUndefined();
  });
});

describe('hostile box geometry', () => {
  const insertAt = (base: Uint8Array, pos: number, insert: Uint8Array): Uint8Array =>
    concat(base.subarray(0, pos), insert, base.subarray(pos));
  // The builder's ftyp (major + one compat brand) is exactly 16 bytes, so a
  // box inserted at 16 sits between ftyp and meta — inside the top-level walk.
  const FTYPT_END = 16;

  it('accepts largesize boxes and rejects impossible ones', async () => {
    const inner = ascii('payload!!!');
    const good = concat(u32b(1), u32b(0), u32b(16 + inner.length), ascii('free'), inner);
    expect(await getHeicInfo(insertAt(container(HAPPY()), FTYPT_END, good))).toMatchObject({ width: 100 });
    // high word set: beyond 4 GiB, out of scope — the top-level walk aborts
    const hi = Uint8Array.from(good);
    hi[4] = 1;
    expect(await getHeicInfo(insertAt(container(HAPPY()), FTYPT_END, hi))).toBeNull();
  });

  it('rejects boxes with impossible sizes', async () => {
    const tiny = container(HAPPY());
    // corrupt the ftyp size below the minimum: no verdict is possible
    tiny[3] = 4;
    await expect(getHeicInfo(tiny)).rejects.toMatchObject({ code: 'invalid_input' });
    // a top-level box claiming a size past the buffer aborts the meta walk
    const past = insertAt(container(HAPPY()), FTYPT_END, u32b(0xffffffff));
    expect(await getHeicInfo(past)).toBeNull();
  });

  it('handles zero-size extents in both ftyp and the box walk', async () => {
    // zero-size ftyp: ISO "runs to the end of the scope" — verdict from visible brands
    const zeroFtyp = concat(u32b(0), ascii('ftyp'), ascii('heic'), ascii('mif1'));
    expect(await isHeic(zeroFtyp)).toBe(true);
    expect((await getHeicInfo(zeroFtyp))).toBeNull(); // branded but no meta at all
    // zero-size box inside the top-level walk swallows the rest: meta never found
    const swallowed = insertAt(container(HAPPY()), FTYPT_END, concat(u32b(0), ascii('free')));
    expect(await getHeicInfo(swallowed)).toBeNull();
  });

  it('rejects a malformed box inside meta (walk aborts)', async () => {
    // meta children start at 16 (ftyp) + 8 (meta header) + 4 (fullbox flags);
    // the first child is the pitm box — give it an impossible size.
    const c = container(HAPPY());
    const firstChild = 16 + 8 + 4;
    c[firstChild] = 0;
    c[firstChild + 1] = 0;
    c[firstChild + 2] = 0;
    c[firstChild + 3] = 4; // size 4 < header
    expect(await getHeicInfo(c)).toBeNull();
  });
});
// --- corpus, fuzz, performance, and integration gates ---

describe('mutation corpus verdicts', () => {
  it('never throws an unexpected error across the mutated-input corpus', async () => {
    for (const [label, bytes] of buildMutations()) {
      const heic = await isHeic(bytes);
      expect(typeof heic, label).toBe('boolean');
      if (heic) {
        expect(isInfoShape(await getHeicInfo(bytes)), label).toBe(true);
      } else {
        await expect(getHeicInfo(bytes), label).rejects.toMatchObject({ code: 'invalid_input' });
      }
    }
  });
});

describe('hostile byte fuzz', () => {
  it('survives 200 pinned-seed bit flips of the iPhone fixture prefix', async () => {
    const fixture = readFixture('iphone17-pro-max-udr.heic');
    const prefix = fixture.subarray(0, 262_144); // ftyp + meta + part of mdat
    let seed = 0xc0ffee;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < 200; i++) {
      const copy = Uint8Array.from(prefix);
      const flips = 1 + rnd(3);
      for (let f = 0; f < flips; f++) copy[rnd(copy.length)] ^= 1 << rnd(8);
      const heic = await isHeic(copy);
      expect(typeof heic, `seed ${i}`).toBe('boolean');
      if (heic) {
        expect(isInfoShape(await getHeicInfo(copy)), `seed ${i}`).toBe(true);
      } else {
        await expect(getHeicInfo(copy), `seed ${i}`).rejects.toMatchObject({ code: 'invalid_input' });
      }
    }
  });
});

describe('peek performance', () => {
  it('peeks the 3 MB iPhone fixture in milliseconds, not seconds', async () => {
    // Budget is deliberately hardware-tolerant: this gate catches
    // order-of-magnitude regressions (a WASM boot leaking into the peek, an
    // accidental quadratic scan), not microbenchmarks. Measured ~5 ms on a
    // developer machine and ~72 ms on a cold CI runner for the same bytes —
    // 250 ms keeps both sides honest with headroom on either.
    const bytes = readFixture('iphone17-pro-max-udr.heic');
    const t0 = performance.now();
    await isHeic(bytes);
    const t1 = performance.now();
    await getHeicInfo(bytes);
    const t2 = performance.now();
    expect(t1 - t0).toBeLessThan(50);
    expect(t2 - t1).toBeLessThan(250);
  });
});

const glueState = vi.hoisted(() => ({ loads: 0 }));
vi.mock('../../src/wasm/wrapper/heic-decoder.js', async (importOriginal) => {
  glueState.loads++;
  return importOriginal();
});

describe('entry integration', () => {
  it('re-exports the inspect APIs from the entry point', async () => {
    const entry = await import('../../src/index');
    expect(typeof entry.isHeic).toBe('function');
    expect(typeof entry.getHeicInfo).toBe('function');
    // Exercise the lazy facade wrappers themselves (not only the source
    // modules) so the public entry's delegation path is covered end to end.
    const bytes = readFixture('example.heic');
    expect(await entry.isHeic(bytes)).toBe(true);
    expect((await entry.getHeicInfo(bytes))?.brand).toBe('mif1');
  });

  it('never boots the WASM glue while peeking', async () => {
    // Delta assertion: the parity suite below legitimately loads the glue, so
    // the gate is "peeks do not ADD a load", in either execution order.
    const before = glueState.loads;
    const bytes = readFixture('iphone17-pro-max-udr.heic');
    await isHeic(bytes);
    await getHeicInfo(bytes);
    expect(glueState.loads).toBe(before);
  });
});

describe('truncated and malformed child boxes', () => {
  // Each case places one malformed box where the walker reads it; the brand
  // verdict still passes, so every expectation is the walker's own fail-safe.
  const withChild = (child: Uint8Array): Uint8Array =>
    concat(ftypBox('heic', ['mif1']), metaBox([child]));

  it('refuses every truncated header shape without throwing', async () => {
    const cases: Array<[string, Uint8Array]> = [
      [
        'fewer than 8 bytes left in the top-level walk',
        container(HAPPY()).subarray(0, 20),
      ],
      ['empty pitm', withChild(box('pitm', new Uint8Array(0)))],
      [
        'pitm v1 with a truncated item id',
        withChild(box('pitm', new Uint8Array([1, 0, 0, 0]))),
      ],
      ['empty iinf', withChild(box('iinf', new Uint8Array(0)))],
      [
        'iinf with a truncated entry count',
        withChild(box('iinf', new Uint8Array([0, 0, 0, 0, 2]))),
      ],
      [
        'empty infe',
        withChild(fullBox('iinf', 0, concat(u16b(1), box('infe', new Uint8Array(0))))),
      ],
      [
        'truncated infe v3',
        withChild(
          fullBox('iinf', 0, concat(u16b(1), fullBox('infe', 3, new Uint8Array([0, 0]))))
        ),
      ],
      [
        'truncated infe v2',
        withChild(
          fullBox('iinf', 0, concat(u16b(1), fullBox('infe', 2, new Uint8Array([0, 0]))))
        ),
      ],
      [
        'truncated ispe',
        container({
          ...HAPPY(),
          props: [box('ispe', new Uint8Array([0, 0, 0, 0, 0, 0]))],
          assoc: [{ id: 1, props: [1] }],
        }),
      ],
      [
        'truncated ipma',
        withChild(
          box('iprp', concat(box('ipco', ispeBox(8, 8)), box('ipma', new Uint8Array([0, 0, 0, 0]))))
        ),
      ],
      ['empty iref', withChild(box('iref', new Uint8Array(0)))],
      [
        'iref tail shorter than one entry',
        withChild(box('iref', concat(u32b(20), ascii('dimg'), u16b(1)))),
      ],
      [
        'iref entry smaller than the minimum size',
        withChild(
          box(
            'iref',
            concat(u32b(8), ascii('dimg'), u16b(1), u16b(1), u16b(2), u16b(0))
          )
        ),
      ],
      [
        'iref entry claiming more than the box holds',
        withChild(
          box(
            'iref',
            concat(u32b(20), ascii('dimg'), u16b(1), u16b(1), u16b(2), u16b(0))
          )
        ),
      ],
    ];
    for (const [label, bytes] of cases) {
      expect(await getHeicInfo(bytes), label).toBeNull();
    }
  });
});

describe('walker chunk load failure', () => {
  it('maps a failed inspect-walker fetch to inspect_load_failed', async () => {
    // Fresh registry + a factory that throws: the dynamic import inside
    // getHeicInfo rejects the way a 404/CSP-blocked chunk would.
    vi.resetModules();
    vi.doMock('../../src/inspect-walker', () => {
      throw new Error('simulated chunk 404');
    });
    try {
      const { getHeicInfo: freshGetHeicInfo } = await import('../../src/inspect');
      await expect(freshGetHeicInfo(readFixture('example.heic'))).rejects.toMatchObject({
        code: 'inspect_load_failed',
      });
    } finally {
      vi.doUnmock('../../src/inspect-walker');
      vi.resetModules();
    }
  });
});

describe.skipIf(!hasWasm && !isCI)('peek/decode parity against the real WASM', () => {
  const FIXTURES = [
    'example.heic',
    'colors-no-alpha.heic',
    'colors-with-alpha.heic',
    'exif-orientation-6.heic',
    'irot-orientation-6.heic',
    'iphone17-pro-max-udr.heic',
  ];

  it.each(FIXTURES)('%s: peek bounds the decode and agrees on orientation', async (name) => {
    const { LibheifDecoder } = await import('../../src/index');
    // The glue resolves the binary relative to src/ when imported from source;
    // the integration suite's pattern — hand it the dist binary explicitly.
    const decoder = new LibheifDecoder({ wasmBinary: readFileSync(WASM_PATH).buffer as ArrayBuffer });
    await decoder.initialize();
    try {
      const decoded = await decoder.decode(readFixture(name));
      const info = await getHeicInfo(readFixture(name));
      expect(info, name).not.toBeNull();
      const peek = [info!.width, info!.height].sort((a, b) => a - b);
      const real = [decoded.width, decoded.height].sort((a, b) => a - b);
      expect(real[0]).toBeLessThanOrEqual(peek[0]);
      expect(real[1]).toBeLessThanOrEqual(peek[1]);
      expect(info!.orientation, name).toBe(decoded.orientation);
    } finally {
      decoder.free();
    }
  });
});

describe('exif metadata summary', () => {
  const withTail = (tail: Uint8Array): Spec => ({ ...HAPPY(), tail });

  // IFD0: [0] make, [1] model, [2] Exif sub-IFD pointer, [3] GPSInfo pointer.
  const richSpec = () => ({
    ifd0: {
      entries: [
        ASCII(EXIF_TAGS.make, 'Acme', 12),
        ASCII(EXIF_TAGS.model, 'Acme 9 Pro', 14),
        POINTER(EXIF_TAGS.exifIfd, 'exif'),
        POINTER(EXIF_TAGS.gpsIfd, 'gps'),
      ],
    },
    exif: {
      entries: [
        RATIONAL(EXIF_TAGS.fNumber, [[28, 10]]),
        SHORT(EXIF_TAGS.isoSpeedRatings, 100),
        RATIONAL(EXIF_TAGS.focalLength, [[240, 10]]),
        ASCII(EXIF_TAGS.dateTimeOriginal, '2020:01:01 00:00:00', 20),
        ASCII(EXIF_TAGS.lensModel, 'Old lens', 20),
      ],
    },
    gps: { entries: [SHORT(1, 2)] },
  });
  const richExif = {
    make: 'Acme',
    model: 'Acme 9 Pro',
    fNumber: 2.8,
    iso: 100,
    focalLength: 24,
    dateTimeOriginal: '2020:01:01 00:00:00',
    lensModel: 'Old lens',
    hasGps: true,
  };
  const gpsPointerAt = (built: ReturnType<typeof buildExif>): number =>
    built.offsets.ifd0 + 2 + 3 * 12 + 8;
  const exifPointerAt = (built: ReturnType<typeof buildExif>): number =>
    built.offsets.ifd0 + 2 + 2 * 12 + 8;

  it('reads the summary from a little-endian TIFF', async () => {
    const built = buildExif(richSpec());
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual(richExif);
  });

  it('reads the same summary from a big-endian TIFF', async () => {
    const built = buildExif({ ...richSpec(), endian: 'MM' });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual(richExif);
  });

  it('omits the summary when the container carries no Exif item', async () => {
    expect((await getHeicInfo(readFixture('example.heic')))?.exif).toBeUndefined();
  });

  it('reads inline ASCII (count <= 4) and a LONG ISO', async () => {
    const built = buildExif({
      ifd0: {
        entries: [ASCII(EXIF_TAGS.make, 'Ab', 3), POINTER(EXIF_TAGS.exifIfd, 'exif')],
      },
      exif: { entries: [LONG(EXIF_TAGS.isoSpeedRatings, 400)] },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ make: 'Ab', iso: 400, hasGps: false });
  });

  it('omits a zero-denominator rational but keeps the rest', async () => {
    const built = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.exifIfd, 'exif')] },
      exif: {
        entries: [
          RATIONAL(EXIF_TAGS.fNumber, [[1, 0]]),
          SHORT(EXIF_TAGS.isoSpeedRatings, 100),
        ],
      },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ iso: 100, hasGps: false });
  });

  it('omits entries whose TIFF type is not the one the tag needs', async () => {
    const built = buildExif({
      ifd0: {
        entries: [SHORT(EXIF_TAGS.make, 5), POINTER(EXIF_TAGS.exifIfd, 'exif')], // type 3 where ASCII is required
      },
      exif: {
        entries: [
          SHORT(EXIF_TAGS.fNumber, 28), // type 3 where RATIONAL is required
          ASCII(EXIF_TAGS.isoSpeedRatings, 'x'), // type 2 where SHORT/LONG is required
          SHORT(EXIF_TAGS.isoSpeedRatings, 100, 2), // count != 1
          RATIONAL(EXIF_TAGS.isoSpeedRatings, [[1, 2]]), // type 5, count 1 — still not SHORT/LONG
        ],
      },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ hasGps: false });
  });

  it('omits ASCII and RATIONAL values whose external offset is out of bounds', async () => {
    const built = buildExif({
      ifd0: {
        entries: [ASCII(EXIF_TAGS.make, 'Acme', 12), POINTER(EXIF_TAGS.exifIfd, 'exif')],
      },
      exif: { entries: [RATIONAL(EXIF_TAGS.fNumber, [[28, 10]])] },
    });
    // Point both external payloads past the end of the block.
    putU32(built.tiff, built.offsets.ifd0 + 2 + 8, 0xffff, built.le);
    putU32(built.tiff, (built.offsets.exif as number) + 2 + 8, 0xffff, built.le);
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ hasGps: false });
  });

  it('keeps IFD0 fields when the Exif sub-IFD pointer is out of bounds', async () => {
    const built = buildExif(richSpec());
    putU32(built.tiff, exifPointerAt(built), 0xffff, built.le);
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ make: 'Acme', model: 'Acme 9 Pro', hasGps: true });
  });

  it('treats a truncated Exif sub-IFD table as unreadable', async () => {
    const built = buildExif(richSpec());
    putU16(built.tiff, built.offsets.exif as number, 0xffff, built.le);
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ make: 'Acme', model: 'Acme 9 Pro', hasGps: true });
  });

  it('accepts a SHORT-typed Exif sub-IFD pointer', async () => {
    const built = buildExif({
      ifd0: {
        entries: [
          POINTER(EXIF_TAGS.exifIfd, 'exif', 3),
          ASCII(EXIF_TAGS.make, 'Acme', 12),
        ],
      },
      exif: { entries: [SHORT(EXIF_TAGS.isoSpeedRatings, 100)] },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ iso: 100, make: 'Acme', hasGps: false });
  });

  it('ignores an Exif sub-IFD pointer with a foreign type', async () => {
    const built = buildExif({
      ifd0: {
        entries: [ASCII(EXIF_TAGS.exifIfd, 'xy'), ASCII(EXIF_TAGS.make, 'Acme', 12)],
      },
      exif: { entries: [SHORT(EXIF_TAGS.isoSpeedRatings, 100)] },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ make: 'Acme', hasGps: false });
  });

  it('reports hasGps false for a zeroed, short, or out-of-bounds pointer', async () => {
    const zeroed = buildExif(richSpec());
    putU32(zeroed.tiff, gpsPointerAt(zeroed), 0, zeroed.le);
    expect((await getHeicInfo(container(withTail(zeroed.block))))?.exif).toEqual({
      ...richExif,
      hasGps: false,
    });

    const shortPointer = buildExif(richSpec());
    putU32(shortPointer.tiff, gpsPointerAt(shortPointer), 4, shortPointer.le);
    expect(
      (await getHeicInfo(container(withTail(shortPointer.block))))?.exif?.hasGps
    ).toBe(false);

    const outOfBounds = buildExif(richSpec());
    putU32(outOfBounds.tiff, gpsPointerAt(outOfBounds), 0xffff, outOfBounds.le);
    expect(
      (await getHeicInfo(container(withTail(outOfBounds.block))))?.exif?.hasGps
    ).toBe(false);

    const truncatedTable = buildExif(richSpec());
    putU16(truncatedTable.tiff, truncatedTable.offsets.gps as number, 0xffff, truncatedTable.le);
    expect(
      (await getHeicInfo(container(withTail(truncatedTable.block))))?.exif?.hasGps
    ).toBe(false);
  });

  it('reads a SHORT-typed GPSInfo pointer and ignores foreign types', async () => {
    const shortPointer = buildExif({
      ifd0: { entries: [POINTER(EXIF_TAGS.gpsIfd, 'gps', 3)] },
      gps: { entries: [SHORT(1, 2)] },
    });
    expect(
      (await getHeicInfo(container(withTail(shortPointer.block))))?.exif
    ).toEqual({ hasGps: true });

    const foreignType = buildExif({
      ifd0: { entries: [ASCII(EXIF_TAGS.gpsIfd, 'xy')] },
    });
    expect((await getHeicInfo(container(withTail(foreignType.block))))?.exif).toEqual({
      hasGps: false,
    });
  });

  it('lets the first matching tag win among duplicates', async () => {
    const built = buildExif({
      ifd0: {
        entries: [
          ASCII(EXIF_TAGS.make, 'First', 8),
          ASCII(EXIF_TAGS.make, 'Second', 8),
          POINTER(EXIF_TAGS.exifIfd, 'exif'),
        ],
      },
      exif: {
        entries: [
          RATIONAL(EXIF_TAGS.fNumber, [[1, 2]]),
          RATIONAL(EXIF_TAGS.fNumber, [[3, 4]]),
        ],
      },
    });
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toEqual({ make: 'First', fNumber: 0.5, hasGps: false });
  });

  it('withholds the summary when the buffer ends at the TIFF magic', async () => {
    // The signature check passes (i + 10 <= length) but the IFD0 offset field
    // itself falls outside the buffer.
    const tail = concat(ascii('Exif'), new Uint8Array([0, 0]), ascii('II'), u16b(42));
    const info = await getHeicInfo(container(withTail(tail)));
    expect(info?.exif).toBeUndefined();
    expect(info?.orientation).toBeUndefined();
  });

  it('withholds the summary when IFD0 is unparsable', async () => {
    const built = buildExif(richSpec());
    putU32(built.tiff, 4, 0xffff, built.le); // IFD0 offset past the block
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif).toBeUndefined();
    expect(info?.orientation).toBeUndefined();
  });

  it('cross-pins the stripped-output contract: a GPS-stripped conversion peeks hasGps false', async () => {
    // The EXIF strip zeroes the IFD0 GPSInfo pointer value; the peek reads
    // the same pointer back and must report false (the conversion-side
    // integration tests pin the bytes, this pins the peek agreement).
    const built = buildExif(richSpec());
    // Zero the pointer value field in place, exactly like the strip does.
    built.tiff.fill(0, gpsPointerAt(built), gpsPointerAt(built) + 4);
    const info = await getHeicInfo(container(withTail(built.block)));
    expect(info?.exif?.hasGps).toBe(false);
  });
});

describe('exif summary — bounded scan (review regressions)', () => {
  const withTail2 = (tail: Uint8Array): Spec => ({ ...HAPPY(), tail });
  // The summary reader runs inside the whole-buffer signature scan on
  // UNTRUSTED files (the peek is the documented pre-decode gate). Two
  // regressions are pinned here: the per-match work ceiling and the
  // first-valid-wins summary assignment.

  it('omits the summary when IFD0 declares more entries than the ceiling', async () => {
    // 2000 entries (> the 1024 ceiling): the count fails closed before any
    // walk, so the deep table costs O(1) per signature match.
    const deep = buildExif({
      ifd0: {
        entries: [
          ASCII(0x10f, 'DeepMake', 12),
          ASCII(0x110, 'DeepModel', 12),
        ],
      },
    });
    const ifd0 = 8; // buildExif places IFD0 at TIFF offset 8
    putU16(deep.tiff, ifd0, 2000, deep.le);
    const info = await getHeicInfo(container(withTail2(deep.block)));
    expect(info?.exif).toBeUndefined();
  });

  it('keeps the first valid summary when a later signature is malformed', async () => {
    // Signature 1 carries a valid summary; signature 2 passes the header
    // check but its IFD0 offset is out of bounds. The FIRST valid summary
    // must win — the pre-fix retry loop overwrote (erased) it.
    const good = buildExif({
      ifd0: { entries: [ASCII(0x10f, 'FirstMake', 12)] },
    });
    // NB: the magic must be written LITTLE-endian ([0x2a, 0x00]) to match
    // the 'II' endian marker — `u16b` is big-endian, and the mixed header
    // would fail both the le and be checks (the signature would be skipped
    // before the guard, covering nothing).
    const bad = concat(
      ascii('Exif'),
      new Uint8Array([0, 0]),
      ascii('II'),
      new Uint8Array([0x2a, 0x00]),
      u32b(0xfffffff0)
    );
    const info = await getHeicInfo(container(withTail2(concat(good.block, bad))));
    expect(info?.exif).toEqual({ make: 'FirstMake', hasGps: false });
  });

  it('omits an ASCII value whose declared count exceeds the ceiling', async () => {
    // count > MAX_ASCII_VALUE_BYTES (4096): the string build is skipped, so
    // a hostile count adds no O(n) work per signature match. The Make field
    // is omitted; the rest of the summary survives.
    const built = buildExif({
      ifd0: {
        entries: [
          { tag: 0x10f, type: 2, count: 5000, offset: 8 },
          ASCII(0x110, 'ModelHere', 12),
        ],
      },
    });
    const info = await getHeicInfo(container(withTail2(built.block)));
    expect(info?.exif).toEqual({ model: 'ModelHere', hasGps: false });
  });

  it('skips the Exif sub-IFD fields when its count exceeds the ceiling', async () => {
    // The same work-bound ceiling on the sub-IFD: an unreadable (or
    // ceiling-exceeding) sub-IFD omits the sub-IFD fields only — the IFD0
    // facts survive.
    const built = buildExif({
      ifd0: { entries: [ASCII(0x10f, 'CapMake', 12), POINTER(0x8769, 'exif')] },
      exif: { entries: [SHORT(0x8827, 100)] }, // ISO 34855
    });
    putU16(built.tiff, built.offsets.exif as number, 2000, built.le);
    const info = await getHeicInfo(container(withTail2(built.block)));
    expect(info?.exif).toEqual({ make: 'CapMake', hasGps: false });
  });

  it('completes a dense-signature buffer over a deep table in bounded time', async () => {
    // The perf review's crafted shape: fake `Exif\0\0` + valid-TIFF-header
    // signatures every 14 bytes, each pointing at one shared deep IFD table
    // over the summary ceiling. Pre-cap every match walked the O(20k-entry)
    // table (measured ~5 s on a 5 MB buffer); the ceiling makes each match
    // O(1) and the scan linear.
    const deepEntries = 20_000; // > the 1024 ceiling
    const deepTable = new Uint8Array(2 + deepEntries * 12 + 4);
    putU16(deepTable, 0, deepEntries, true); // entry count
    const blocks = 36_000;
    const prefix = container({ ...HAPPY(), tail: new Uint8Array(0) });
    // The table sits AFTER the payload so every signature's IFD0 offset is a
    // positive u32 pointing at the shared table.
    const payloadStart = prefix.length;
    const tableAbs = payloadStart + blocks * 14;
    const payload = new Uint8Array(blocks * 14);
    for (let i = 0; i < blocks; i++) {
      const at = i * 14;
      payload.set(ascii('Exif'), at);
      payload[at + 6] = 0x49; // 'II'
      payload[at + 7] = 0x49;
      payload[at + 8] = 0x2a; // magic 42, LE
      payload[at + 9] = 0;
      const tiffAbs = payloadStart + at + 6;
      putU32(payload, at + 10, (tableAbs - tiffAbs) >>> 0, true);
    }
    const buffer = concat(prefix, payload, deepTable);

    const start = Date.now();
    const info = await getHeicInfo(buffer);
    const elapsed = Date.now() - start;
    expect(info).not.toBeNull();
    expect(info?.exif).toBeUndefined(); // deep table over the ceiling: omitted
    expect(elapsed, `dense-signature scan took ${elapsed} ms`).toBeLessThan(1000);
  });
});


// --- depth-channel summaries (synthetic containers) ---

const auxCBox = (type: string): Uint8Array =>
  box('auxC', concat(new Uint8Array([0, 0, 0, 0]), ascii(type), new Uint8Array([0])));
const pixiBox = (bits: number[]): Uint8Array =>
  fullBox('pixi', 0, concat(new Uint8Array([bits.length]), new Uint8Array(bits)));
const HEVC_DEPTH = 'urn:mpeg:hevc:2015:auxid:2';
const MIAF_DEPTH = 'urn:mpeg:mpegB:cicp:systems:auxiliary:depth';

const writeN = (n: number, size: number): Uint8Array => {
  const out = new Uint8Array(size);
  // JS shift counts wrap at 32 bits; fill only the low 4 bytes and leave the
  // high word zero for 8-byte fields (a valid peek-sized offset).
  for (let i = 0; i < Math.min(size, 4); i++) out[size - 1 - i] = (n >>> (i * 8)) & 0xff;
  return out;
};

interface IlocItemSpec {
  id: number;
  baseOffset: number;
  extents: Array<{ offset: number; length: number }>;
  constructionMethod?: number;
}

function ilocBox(
  items: IlocItemSpec[],
  opts: {
    version?: number;
    offsetSize?: number;
    lengthSize?: number;
    baseOffsetSize?: number;
    indexSize?: number;
  } = {}
): Uint8Array {
  const version = opts.version ?? 0;
  const offsetSize = opts.offsetSize ?? 4;
  const lengthSize = opts.lengthSize ?? 4;
  const baseOffsetSize = opts.baseOffsetSize ?? 4;
  const indexSize = opts.indexSize ?? 0;
  const parts: Uint8Array[] = [
    new Uint8Array([
      (offsetSize << 4) | lengthSize,
      (baseOffsetSize << 4) | (version === 1 || version === 2 ? indexSize : 0),
    ]),
    version < 2 ? u16b(items.length) : u32b(items.length),
  ];
  for (const item of items) {
    parts.push(version < 2 ? u16b(item.id) : u32b(item.id));
    if (version >= 1) parts.push(u16b(item.constructionMethod ?? 0));
    parts.push(u16b(0)); // data_reference_index
    parts.push(writeN(item.baseOffset, baseOffsetSize));
    parts.push(u16b(item.extents.length));
    for (const extent of item.extents) {
      if (indexSize > 0) parts.push(writeN(0, indexSize));
      parts.push(writeN(extent.offset, offsetSize));
      parts.push(writeN(extent.length, lengthSize));
    }
  }
  // fullBox() prepends version/flags as 4 bytes (version is byte 0).
  return fullBox('iloc', version, concat(...parts));
}

function depthBaseSpec(
  overrides: {
    auxType?: string;
    includePixi?: boolean;
    includeAuxC?: boolean;
    primaryAssoc?: number[];
    depthAssoc?: number[];
    refs?: Spec['refs'];
    items?: Spec['items'];
    props?: Uint8Array[];
  } = {}
): Spec {
  const props = overrides.props ?? [
    ispeBox(100, 50),
    pixiBox([8, 8, 8]),
    ispeBox(20, 10),
    ...(overrides.includePixi === false ? [] : [pixiBox([8])]),
    ...(overrides.includeAuxC === false ? [] : [auxCBox(overrides.auxType ?? HEVC_DEPTH)]),
  ];
  const hasPixiDepth = overrides.includePixi !== false;
  const hasAux = overrides.includeAuxC !== false;
  const depthProps = [
    3,
    ...(hasPixiDepth ? [4] : []),
    ...(hasAux ? [hasPixiDepth ? 5 : 4] : []),
  ];
  return {
    pitm: 1,
    items: overrides.items ?? [
      { id: 1, format: 'hvc1' },
      { id: 2, format: 'hvc1' },
    ],
    props,
    assoc:
      overrides.depthAssoc !== undefined
        ? [
            { id: 1, props: overrides.primaryAssoc ?? [1, 2] },
            { id: 2, props: overrides.depthAssoc },
          ]
        : [
            { id: 1, props: overrides.primaryAssoc ?? [1, 2] },
            { id: 2, props: depthProps },
          ],
    refs: overrides.refs ?? [{ type: 'auxl', from: 2, tos: [1] }],
  };
}

function depthWithXmp(
  xmpText: string,
  opts: {
    xmpItemFormat?: string;
    cdscTos?: number[];
    iloc?: Parameters<typeof ilocBox>[1];
    baseOffset?: number | ((payloadStart: number) => number);
    extents?: Array<{ offset: number; length: number }>;
    constructionMethod?: number;
    ilocOverride?: Uint8Array;
    extraMetaChildren?: Uint8Array[];
  } = {}
): Uint8Array {
  const xmpBytes = new TextEncoder().encode(xmpText);
  const itemFormat = opts.xmpItemFormat ?? 'mime';
  const cdscTos = opts.cdscTos ?? [2];
  const build = (payloadStart: number): Uint8Array => {
    const base = opts.baseOffset ?? payloadStart;
    const spec = depthBaseSpec({
      items: [
        { id: 1, format: 'hvc1' },
        { id: 2, format: 'hvc1' },
        { id: 3, format: itemFormat },
      ],
      refs: [
        { type: 'auxl', from: 2, tos: [1] },
        { type: 'cdsc', from: 3, tos: cdscTos },
      ],
    });
    const loc =
      opts.ilocOverride ??
      ilocBox(
        [
          {
            id: 3,
            baseOffset: typeof base === 'function' ? base(payloadStart) : base,
            extents: opts.extents ?? [{ offset: 0, length: xmpBytes.length }],
            constructionMethod: opts.constructionMethod ?? 0,
          },
        ],
        opts.iloc ?? {}
      );
    return container({
      ...spec,
      extraChildren: [loc, ...(opts.extraMetaChildren ?? [])],
      tail: xmpBytes,
    });
  };
  const probe = build(0);
  const payloadStart = probe.length - xmpBytes.length;
  return build(payloadStart);
}

const FULL_XMP = `<x:xmpmeta>
  <apdi:FloatMinValue>0.348389</apdi:FloatMinValue>
  <apdi:FloatMaxValue>0.655762</apdi:FloatMaxValue>
  <depthData:Accuracy>relative</depthData:Accuracy>
  <depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>
</x:xmpmeta>`;

describe('depth summary parsing', () => {
  it('reports MIAF and HEVC depth aux items with ispe/pixi and optional XMP', async () => {
    expect(await getHeicInfo(container(depthBaseSpec()))).toEqual({
      width: 100,
      height: 50,
      hasTransform: false,
      imageCount: 1,
      hasGainMap: false,
      hasDepth: true,
      depth: { width: 20, height: 10, bitDepth: 8 },
      brand: 'heic',
    });
    const miaf = await getHeicInfo(container(depthBaseSpec({ auxType: MIAF_DEPTH })));
    expect(miaf).toMatchObject({ hasDepth: true, depth: { width: 20, height: 10 } });
    const noPixi = await getHeicInfo(
      container(depthBaseSpec({ includePixi: false }))
    );
    expect(noPixi).toMatchObject({ hasDepth: true, depth: { width: 20, height: 10 } });
    expect((noPixi?.depth as { bitDepth?: number }).bitDepth).toBeUndefined();
  });

  it('ignores aux items not linked to the primary, wrong auxC types, and missing auxC', async () => {
    for (const spec of [
      depthBaseSpec({ refs: [{ type: 'auxl', from: 2, tos: [99] }] }),
      depthBaseSpec({ auxType: 'urn:com:apple:photo:2020:aux:hdrgainmap' }),
      depthBaseSpec({ includeAuxC: false }),
      // depth item has no associated properties at all (no ispe / auxC)
      depthBaseSpec({ depthAssoc: [] }),
      // assoc points at a non-auxC property first, then auxC at index out of range
      depthBaseSpec({ depthAssoc: [3, 99] }),
      // primary ref is present but has no decls for depth item's assoc
      { ...depthBaseSpec(), assoc: [{ id: 1, props: [1, 2] }] },
    ]) {
      const info = await getHeicInfo(container(spec as Spec));
      expect(info?.hasDepth, JSON.stringify(spec.refs)).toBe(false);
      expect(info?.depth).toBeUndefined();
    }
  });

  it('reports hasDepth structurally but omits depth when no readable ispe exists', async () => {
    const noIspe = depthBaseSpec({ depthAssoc: [4, 5] });
    const noIspeInfo = await getHeicInfo(container(noIspe));
    expect(noIspeInfo?.hasDepth).toBe(true);
    expect(noIspeInfo?.depth).toBeUndefined();
    const zeroIspe = depthBaseSpec({
      props: [
        ispeBox(100, 50),
        pixiBox([8]),
        ispeBox(0, 0),
        auxCBox(HEVC_DEPTH),
      ],
      depthAssoc: [3, 4],
    });
    const zeroIspeInfo = await getHeicInfo(container(zeroIspe));
    expect(zeroIspeInfo?.hasDepth).toBe(true);
    expect(zeroIspeInfo?.depth).toBeUndefined();
  });

  it('matches parseDepthXmp on the shared boundary cases', async () => {
    for (const testCase of DEPTH_XMP_PARITY_CASES) {
      const info = await getHeicInfo(depthWithXmp(testCase.xmp));
      expect(pickDepthXmpFields(info?.depth), testCase.name).toEqual(testCase.expected);
    }
  });

  it('reads XMP only from the mime item whose cdsc targets the depth item', async () => {
    const info = await getHeicInfo(depthWithXmp(FULL_XMP));
    expect(info?.depth).toEqual({
      width: 20,
      height: 10,
      bitDepth: 8,
      floatMinValue: 0.348389,
      floatMaxValue: 0.655762,
      accuracy: 'relative',
      simulatedAperture: 2.8,
    });
    // decoy XMP attached to the primary is ignored
    const decoy = await getHeicInfo(depthWithXmp(FULL_XMP, { cdscTos: [1] }));
    expect(decoy?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
    // non-mime item referenced by cdsc is ignored
    const nonMime = await getHeicInfo(depthWithXmp(FULL_XMP, { xmpItemFormat: 'hvc1' }));
    expect(nonMime?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
  });

  it('omits malformed/empty/absent XMP fields fail-safe', async () => {
    const missingLocation = await getHeicInfo(depthWithXmp(FULL_XMP, { baseOffset: 0 }));
    expect(missingLocation?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const outOfBounds = await getHeicInfo(depthWithXmp(FULL_XMP, { baseOffset: 999999 }));
    expect(outOfBounds?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const zeroLength = await getHeicInfo(
      depthWithXmp(FULL_XMP, { extents: [{ offset: 0, length: 0 }] })
    );
    expect(zeroLength?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const tooBig = await getHeicInfo(
      depthWithXmp(FULL_XMP, { extents: [{ offset: 0, length: 64 * 1024 + 1 }] })
    );
    expect(tooBig?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const badFields = await getHeicInfo(
      depthWithXmp(`<apdi:FloatMinValue>abc</apdi:FloatMinValue>
        <apdi:FloatMaxValue></apdi:FloatMaxValue>
        <depthData:Accuracy></depthData:Accuracy>
        <depthBlurEffect:SimulatedAperture>0.1</depthBlurEffect:SimulatedAperture>
        <unclosed>${'x'.repeat(200)}`)
    );
    expect(badFields?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const overlong = await getHeicInfo(
      depthWithXmp(`<apdi:FloatMinValue>${'1'.repeat(200)}</apdi:FloatMinValue>
        <apdi:FloatMaxValue>0.9</apdi:FloatMaxValue>`)
    );
    expect(overlong?.depth).toEqual({
      width: 20,
      height: 10,
      bitDepth: 8,
      floatMaxValue: 0.9,
    });

    const noClose = await getHeicInfo(depthWithXmp('<apdi:FloatMinValue>0.5'));
    expect(noClose?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
  });

  it('supports iloc version 1/2, index fields, 8-byte offsets, multiple extents and method 0', async () => {
    const v1 = await getHeicInfo(
      depthWithXmp(FULL_XMP, { iloc: { version: 1, indexSize: 4 } })
    );
    expect(v1?.depth).toMatchObject({ floatMinValue: 0.348389, simulatedAperture: 2.8 });

    const v2 = await getHeicInfo(
      depthWithXmp(FULL_XMP, { iloc: { version: 2, offsetSize: 8, lengthSize: 8, baseOffsetSize: 8 } })
    );
    expect(v2?.depth).toMatchObject({ floatMinValue: 0.348389, simulatedAperture: 2.8 });

    const zeroSizes = await getHeicInfo(
      depthWithXmp(FULL_XMP, {
        iloc: { version: 0, offsetSize: 4, lengthSize: 4, baseOffsetSize: 0 },
      })
    );
    // baseOffsetSize 0 => baseOffset reads 0 => points at ftyp, not XMP:
    // fields omitted, structure still valid.
    expect(zeroSizes?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const method1 = await getHeicInfo(
      depthWithXmp(FULL_XMP, { constructionMethod: 1, iloc: { version: 1 } })
    );
    expect(method1?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });

    const badIndexSize = await getHeicInfo(
      depthWithXmp(FULL_XMP, { iloc: { version: 1, indexSize: 2 } })
    );
    expect(badIndexSize?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
  });

  it('splits multi-extent XMP items and ignores invalid iloc payloads fail-safe', async () => {
    const xmpBytes = new TextEncoder().encode(FULL_XMP);
    const half = Math.floor(xmpBytes.length / 2);
    const split = await getHeicInfo(
      depthWithXmp(FULL_XMP, {
        extents: [
          { offset: 0, length: half },
          { offset: half, length: xmpBytes.length - half },
        ],
      })
    );
    expect(split?.depth).toMatchObject({ floatMinValue: 0.348389, simulatedAperture: 2.8 });
  });

  it('treats malformed iloc boxes as absent locations without failing the peek', async () => {
    const malformedPayloads: Uint8Array[] = [
      box('iloc', new Uint8Array(0)), // payload shorter than the 8-byte header floor
      fullBox('iloc', 3, new Uint8Array(8)), // unsupported version > 2
      fullBox('iloc', 2, new Uint8Array([0x44, 0x40, 0, 0, 0])) as Uint8Array, // v2 item_count truncated
      fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0, 1])) as Uint8Array, // v0 item id truncated
      fullBox('iloc', 2, new Uint8Array([0x44, 0x40, 0, 0, 0, 1])) as Uint8Array, // v2 item id truncated
      fullBox('iloc', 1, new Uint8Array([0x44, 0x40, 0, 1, 0, 1])) as Uint8Array, // v1 construction method truncated
      fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0, 1, 0, 1])) as Uint8Array, // data_reference_index truncated
      fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0, 1, 0, 1, 0, 0])) as Uint8Array, // base offset truncated
      fullBox('iloc', 0, new Uint8Array([0x40, 0x00, 0, 1, 0, 1, 0, 0])) as Uint8Array, // extent count truncated
      fullBox('iloc', 1, new Uint8Array([0x44, 0x40, 0, 1, 0, 1, 0, 0, 0, 0])) as Uint8Array, // base offset truncated after method/data ref
      fullBox('iloc', 1, new Uint8Array([0x44, 0x42, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1])) as Uint8Array, // unsupported index width 2
      fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1])) as Uint8Array, // extent offset truncated
      fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0])) as Uint8Array, // extent length truncated
    ];
    for (const payload of malformedPayloads) {
      const info = await getHeicInfo(container({ ...HAPPY(), extraChildren: [payload] }));
      expect(info?.width, payload.toString()).toBe(100);
      expect(info?.hasDepth).toBe(false);
    }
    // iloc with item count over cap / extent count over cap / high 8-byte word
    const manyItems = fullBox('iloc', 0, new Uint8Array([0x44, 0x40, 0x10, 0x01]));
    expect((await getHeicInfo(container({ ...HAPPY(), extraChildren: [manyItems] })))?.width).toBe(100);
    const manyExtents = fullBox(
      'iloc',
      0,
      new Uint8Array([0x40, 0x00, 0, 1, 0, 1, 0, 0, 0, 65])
    );
    expect((await getHeicInfo(container({ ...HAPPY(), extraChildren: [manyExtents] })))?.width).toBe(100);
    const highWord = fullBox(
      'iloc',
      0,
      new Uint8Array([0x44, 0x80, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0])
    );
    expect((await getHeicInfo(container({ ...HAPPY(), extraChildren: [highWord] })))?.width).toBe(100);
    const badSize = fullBox(
      'iloc',
      0,
      new Uint8Array([0x24, 0x40, 0, 1, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0])
    );
    expect((await getHeicInfo(container({ ...HAPPY(), extraChildren: [badSize] })))?.width).toBe(100);
    const truncBase8 = fullBox(
      'iloc',
      0,
      new Uint8Array([0x44, 0x80, 0, 1, 0, 1, 0, 0, 0, 0, 1])
    );
    expect((await getHeicInfo(container({ ...HAPPY(), extraChildren: [truncBase8] })))?.width).toBe(100);

    // Malformed iloc alongside a structurally valid depth item: the depth
    // verdict survives without XMP-derived fields.
    const malformedDepth = await getHeicInfo(
      depthWithXmp(FULL_XMP, { ilocOverride: box('iloc', new Uint8Array(0)) })
    );
    expect(malformedDepth?.hasDepth).toBe(true);
    expect(malformedDepth?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
  });

  it('ignores duplicate iloc boxes and caps aggregate zero-width extents', async () => {
    // A second iloc pointing item 3 at ftyp must not overwrite the first
    // authoritative location (which reads the XMP tail).
    const overwrite = ilocBox([{ id: 3, baseOffset: 0, extents: [{ offset: 0, length: 4 }] }]);
    const firstWins = await getHeicInfo(
      depthWithXmp(FULL_XMP, { extraMetaChildren: [overwrite] })
    );
    expect(firstWins?.depth).toMatchObject({ floatMinValue: 0.348389, simulatedAperture: 2.8 });

    // 65 items x 64 zero-width extents = 4160 extents from a ~660-byte box:
    // over the aggregate budget, so the box is ignored fail-safe.
    const hugeExtents = ilocBox(
      Array.from({ length: 65 }, (_, i) => ({
        id: i + 1,
        baseOffset: 0,
        extents: Array.from({ length: 64 }, () => ({ offset: 0, length: 0 })),
      })),
      { version: 2, offsetSize: 0, lengthSize: 0, baseOffsetSize: 0 }
    );
    expect(hugeExtents.length).toBeLessThan(1024);
    const capped = await getHeicInfo(depthWithXmp(FULL_XMP, { ilocOverride: hugeExtents }));
    expect(capped?.hasDepth).toBe(true);
    expect(capped?.depth).toEqual({ width: 20, height: 10, bitDepth: 8 });
  });

  it('rejects malformed auxC and pixi property boxes by failing the peek', async () => {
    const badAuxShort = { ...HAPPY(), props: [ispeBox(100, 50), box('auxC', new Uint8Array(2))], assoc: [{ id: 1, props: [1] }] };
    expect(await getHeicInfo(container(badAuxShort))).toBeNull();
    const badAuxNoNul = { ...HAPPY(), props: [ispeBox(100, 50), box('auxC', concat(new Uint8Array(4), ascii('abc')))], assoc: [{ id: 1, props: [1] }] };
    expect(await getHeicInfo(container(badAuxNoNul))).toBeNull();
    const badPixiShort = { ...HAPPY(), props: [ispeBox(100, 50), box('pixi', new Uint8Array(2))], assoc: [{ id: 1, props: [1] }] };
    expect(await getHeicInfo(container(badPixiShort))).toBeNull();
    const badPixiZeroChannels = { ...HAPPY(), props: [ispeBox(100, 50), fullBox('pixi', 0, new Uint8Array([0]))], assoc: [{ id: 1, props: [1] }] };
    expect(await getHeicInfo(container(badPixiZeroChannels))).toBeNull();
    const badPixiOverrun = { ...HAPPY(), props: [ispeBox(100, 50), fullBox('pixi', 0, new Uint8Array([2, 8]))], assoc: [{ id: 1, props: [1] }] };
    expect(await getHeicInfo(container(badPixiOverrun))).toBeNull();
  });
});
