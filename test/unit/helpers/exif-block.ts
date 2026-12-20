// Shared test-local TIFF builder + reader used by EXIF edit tests.
// Edits are verified with an independent reader rather than the production
// parser, so a symmetric misread cannot make the suite green.

export type Endian = 'II' | 'MM';

export interface EntrySpec {
  tag: number;
  type: number;
  count: number;
  /** Inline numeric value for SHORT/LONG/BYTE. */
  value?: number;
  /** Raw payload bytes for any type (inline when <= 4 bytes, external otherwise). */
  bytes?: Uint8Array;
  /** RATIONAL (type 5) payload. */
  rationals?: Array<[number, number]>;
  /** Explicit TIFF-relative offset in the value field (malformed/overlap tests). */
  offset?: number;
  /** Explicit 4-byte value field content. */
  raw?: Uint8Array;
  /** Placeholder patched to the layout offset of the named IFD. */
  pointer?: 'exif' | 'gps';
}

export interface IfdSpec {
  entries: EntrySpec[];
  next?: number;
}

export interface TiffSpec {
  endian?: Endian;
  ifd0: IfdSpec;
  exif?: IfdSpec;
  gps?: IfdSpec;
  /** Bytes appended after tables and data; allows hand-crafted trailing IFDs. */
  tail?: Uint8Array;
}

export interface BuiltExif {
  /** Full `"Exif\0\0" + TIFF` block. */
  block: Uint8Array;
  /** Live TIFF view (`block.subarray(6)`) for post-build mutations. */
  tiff: Uint8Array;
  le: boolean;
  offsets: { ifd0: number; exif?: number; gps?: number };
  dataOffsets: Map<EntrySpec, number>;
  tailOffset?: number;
}

export const EXIF_MARKER = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
export const TYPE_SIZES: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};

export const putU16 = (bytes: Uint8Array, at: number, value: number, le: boolean): void => {
  if (le) {
    bytes[at] = value & 0xff;
    bytes[at + 1] = (value >>> 8) & 0xff;
  } else {
    bytes[at] = (value >>> 8) & 0xff;
    bytes[at + 1] = value & 0xff;
  }
};

export const putU32 = (bytes: Uint8Array, at: number, value: number, le: boolean): void => {
  if (le) {
    bytes[at] = value & 0xff;
    bytes[at + 1] = (value >>> 8) & 0xff;
    bytes[at + 2] = (value >>> 16) & 0xff;
    bytes[at + 3] = (value >>> 24) & 0xff;
  } else {
    bytes[at] = (value >>> 24) & 0xff;
    bytes[at + 1] = (value >>> 16) & 0xff;
    bytes[at + 2] = (value >>> 8) & 0xff;
    bytes[at + 3] = value & 0xff;
  }
};

export const getU16 = (bytes: Uint8Array, at: number, le: boolean): number =>
  le ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];

export const getU32 = (bytes: Uint8Array, at: number, le: boolean): number =>
  le
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

export const ASCII = (tag: number, text: string, count = text.length + 1): EntrySpec => {
  const bytes = new Uint8Array(count);
  for (let i = 0; i < text.length && i < count; i++) {
    bytes[i] = text.charCodeAt(i);
  }
  return { tag, type: 2, count, bytes };
};

export const RATIONAL = (tag: number, pairs: Array<[number, number]>): EntrySpec => ({
  tag,
  type: 5,
  count: pairs.length,
  rationals: pairs,
});

export const SHORT = (tag: number, value: number, count = 1): EntrySpec => ({
  tag,
  type: 3,
  count,
  value,
});

export const LONG = (tag: number, value: number, count = 1): EntrySpec => ({
  tag,
  type: 4,
  count,
  value,
});

export const POINTER = (
  tag: number,
  target: 'exif' | 'gps',
  type: 3 | 4 = 4,
  count = 1
): EntrySpec => ({ tag, type, count, pointer: target });

export const payloadFor = (entry: EntrySpec, le: boolean): Uint8Array => {
  if (entry.bytes) {
    return entry.bytes;
  }
  if (entry.rationals) {
    const bytes = new Uint8Array(entry.rationals.length * 8);
    entry.rationals.forEach(([num, den], i) => {
      putU32(bytes, i * 8, num, le);
      putU32(bytes, i * 8 + 4, den, le);
    });
    return bytes;
  }
  if (entry.value !== undefined) {
    const bytes = new Uint8Array(4);
    if (entry.type === 1) bytes[0] = entry.value & 0xff;
    else if (entry.type === 3) putU16(bytes, 0, entry.value, le);
    else if (entry.type === 4) putU32(bytes, 0, entry.value, le);
    return bytes;
  }
  return new Uint8Array(0);
};

export const buildExif = (spec: TiffSpec): BuiltExif => {
  const le = (spec.endian ?? 'II') === 'II';
  const ifds: Array<{ name: 'ifd0' | 'exif' | 'gps'; def: IfdSpec; offset: number }> = [];
  const offsets: { ifd0: number; exif?: number; gps?: number } = { ifd0: 8 };
  let cursor = 8;
  const addIfd = (name: 'ifd0' | 'exif' | 'gps', def: IfdSpec | undefined): void => {
    if (!def) return;
    offsets[name] = cursor;
    ifds.push({ name, def, offset: cursor });
    cursor += 2 + def.entries.length * 12 + 4;
  };
  addIfd('ifd0', spec.ifd0);
  addIfd('exif', spec.exif);
  addIfd('gps', spec.gps);

  interface Payload {
    bytes: Uint8Array;
    total: number;
    offset?: number;
  }
  const payloads = new Map<EntrySpec, Payload>();
  const dataOffsets = new Map<EntrySpec, number>();
  for (const ifd of ifds) {
    for (const entry of ifd.def.entries) {
      const unit = TYPE_SIZES[entry.type] ?? 0;
      const total = unit * entry.count;
      const raw = payloadFor(entry, le);
      const automatic =
        total > 4 &&
        entry.pointer === undefined &&
        entry.offset === undefined &&
        entry.raw === undefined;
      if (automatic) {
        cursor = (cursor + 1) & ~1;
        const bytes = new Uint8Array(total);
        bytes.set(raw.subarray(0, Math.min(raw.length, total)));
        payloads.set(entry, { bytes, total, offset: cursor });
        dataOffsets.set(entry, cursor);
        cursor += total;
      } else {
        payloads.set(entry, { bytes: raw, total });
      }
    }
  }
  const tailOffset = spec.tail ? cursor : undefined;
  const tiffLength = cursor + (spec.tail?.length ?? 0);
  const tiff = new Uint8Array(tiffLength);
  if (le) {
    tiff[0] = 0x49;
    tiff[1] = 0x49;
  } else {
    tiff[0] = 0x4d;
    tiff[1] = 0x4d;
  }
  putU16(tiff, 2, 42, le);
  putU32(tiff, 4, offsets.ifd0, le);

  for (const ifd of ifds) {
    putU16(tiff, ifd.offset, ifd.def.entries.length, le);
    ifd.def.entries.forEach((entry, i) => {
      const at = ifd.offset + 2 + i * 12;
      putU16(tiff, at, entry.tag, le);
      putU16(tiff, at + 2, entry.type, le);
      putU32(tiff, at + 4, entry.count, le);
      const field = at + 8;
      if (entry.pointer) {
        const target = entry.pointer === 'exif' ? offsets.exif : offsets.gps;
        if (entry.type === 3) putU16(tiff, field, target ?? 0, le);
        else putU32(tiff, field, target ?? 0, le);
      } else if (entry.raw) {
        tiff.set(entry.raw.subarray(0, 4), field);
      } else if (entry.offset !== undefined) {
        putU32(tiff, field, entry.offset, le);
      } else {
        const payload = payloads.get(entry) as Payload;
        if (payload.total > 4) {
          putU32(tiff, field, payload.offset as number, le);
          tiff.set(payload.bytes, payload.offset as number);
        } else {
          tiff.set(payload.bytes.subarray(0, 4), field);
        }
      }
    });
    putU32(tiff, ifd.offset + 2 + ifd.def.entries.length * 12, ifd.def.next ?? 0, le);
  }
  if (spec.tail) {
    tiff.set(spec.tail, cursor);
  }

  const block = new Uint8Array(EXIF_MARKER.length + tiff.length);
  block.set(EXIF_MARKER, 0);
  block.set(tiff, EXIF_MARKER.length);
  return { block, tiff: block.subarray(EXIF_MARKER.length), le, offsets, dataOffsets, tailOffset };
};

export interface EntryView {
  tag: number;
  type: number;
  count: number;
  fieldAt: number;
  offset: number;
}

export const entriesOf = (tiff: Uint8Array, le: boolean, ifdOffset: number): EntryView[] => {
  const count = getU16(tiff, ifdOffset, le);
  const entries: EntryView[] = [];
  for (let i = 0; i < count; i++) {
    const at = ifdOffset + 2 + i * 12;
    entries.push({
      tag: getU16(tiff, at, le),
      type: getU16(tiff, at + 2, le),
      count: getU32(tiff, at + 4, le),
      fieldAt: at + 8,
      offset: getU32(tiff, at + 8, le),
    });
  }
  return entries;
};

export const entryOf = (
  tiff: Uint8Array,
  le: boolean,
  ifdOffset: number,
  tag: number,
  index = 0
): EntryView => {
  const matches = entriesOf(tiff, le, ifdOffset).filter((entry) => entry.tag === tag);
  if (!matches[index]) {
    throw new Error(`tag ${tag} index ${index} not found`);
  }
  return matches[index];
};

export const asciiBytes = (tiff: Uint8Array, entry: EntryView): Uint8Array => {
  const start = entry.count <= 4 ? entry.fieldAt : entry.offset;
  return tiff.subarray(start, start + entry.count);
};

export const asciiText = (tiff: Uint8Array, entry: EntryView): string => {
  const bytes = asciiBytes(tiff, entry);
  const nul = bytes.indexOf(0);
  return String.fromCharCode(...bytes.subarray(0, nul === -1 ? bytes.length : nul));
};

export const rationalOf = (tiff: Uint8Array, le: boolean, entry: EntryView): [number, number] => [
  getU32(tiff, entry.offset, le),
  getU32(tiff, entry.offset + 4, le),
];

