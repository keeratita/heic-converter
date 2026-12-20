/**
 * Post-encode EXIF re-injection for JPEG (APP1 segment) and PNG (`eXIf`
 * chunk): canvas encoding drops all source metadata, so `preserveExif: true`
 * splices the decoded `DecodedImage.exif` block back into the encoded bytes.
 * Both injectors are fail-safe — any surprise while parsing the encoded
 * output (or a malformed EXIF block) returns the original bytes untouched:
 * losing metadata always beats emitting a corrupt image.
 */

import type { ExifEdits, ExifEditOptions } from '../types';

// The marker preceding the TIFF structure in JPEG APP1: "Exif\0\0".
const EXIF_MARKER = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * EXIF/TIFF tag numbers used by the editing machinery (TIFF 6.0 + EXIF 2.3),
 * kept in one named table so the numbers are verified here rather than
 * scattered as literals. `test/unit/exif-edit.test.ts` pins the table against
 * real and synthetic fixture blocks.
 */
export const EXIF_TAGS = {
  make: 0x010f, // 271
  model: 0x0110, // 272
  orientation: 0x0112, // 274
  exifIfd: 0x8769, // 34665
  gpsIfd: 0x8825, // 34853
  exposureTime: 0x829a, // 33434
  fNumber: 0x829d, // 33437
  isoSpeedRatings: 0x8827, // 34855
  dateTimeOriginal: 0x9003, // 36867
  focalLength: 0x920a, // 37386
  imageUniqueId: 0xa420, // 42016
  cameraOwnerName: 0xa430, // 42032
  bodySerialNumber: 0xa431, // 42033
  lensModel: 0xa434, // 42036
  lensSerialNumber: 0xa435, // 42037
} as const;

function hasExifMarker(block: Uint8Array): boolean {
  if (block.length < EXIF_MARKER.length + 8) {
    return false;
  }
  for (let i = 0; i < EXIF_MARKER.length; i++) {
    if (block[i] !== EXIF_MARKER[i]) {
      return false;
    }
  }
  return isTiffHeader(block, EXIF_MARKER.length);
}

function isTiffHeader(bytes: Uint8Array, at: number): boolean {
  /* v8 ignore next 2 -- the sole caller (hasExifMarker) pre-checks block.length >= marker + 8 before invoking; bounds guard is defence in depth */
  if (at + 8 > bytes.length) {
    return false;
  }
  const le = bytes[at] === 0x49 && bytes[at + 1] === 0x49; // 'II'
  const be = bytes[at] === 0x4d && bytes[at + 1] === 0x4d; // 'MM'
  if (!le && !be) {
    return false;
  }
  const magic = le
    ? bytes[at + 2] | (bytes[at + 3] << 8)
    : (bytes[at + 2] << 8) | bytes[at + 3];
  return magic === 42;
}

function readU16BE(bytes: Uint8Array, at: number): number {
  return (bytes[at] << 8) | bytes[at + 1];
}

function readU32BE(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

/**
 * Rewrite the TIFF orientation tag (274) in a `"Exif\0\0" + TIFF` block to
 * `1` (normal), returning a modified copy. The converted raster is already
 * upright — the orientation transform was applied at render, or by libheif
 * for `irot`/`imir` files — so the source tag would tell EXIF-respecting
 * consumers to rotate a second time. Fail-safe: anything malformed returns
 * the block untouched; the input is never mutated.
 */
export function normalizeOrientationTag(block: Uint8Array): Uint8Array {
  try {
    if (!hasExifMarker(block)) {
      return block;
    }
    const tiff = EXIF_MARKER.length;
    const littleEndian = block[tiff] === 0x49; // 'II' (`MM` handled by `hasExifMarker`)
    const u16 = (at: number): number =>
      littleEndian
        ? block[at] | (block[at + 1] << 8)
        : (block[at] << 8) | block[at + 1];
    const u32 = (at: number): number =>
      littleEndian
        ? ((block[at + 3] << 24) | (block[at + 2] << 16) | (block[at + 1] << 8) | block[at]) >>> 0
        : ((block[at] << 24) | (block[at + 1] << 16) | (block[at + 2] << 8) | block[at + 3]) >>> 0;

    const ifd0Off = u32(tiff + 4);
    // IFD0 must sit inside the block; entry count is its first field.
    if (ifd0Off < 8 || tiff + ifd0Off + 2 > block.length) {
      return block;
    }
    const ifd0 = tiff + ifd0Off;
    const entries = u16(ifd0);
    for (let i = 0; i < entries; i++) {
      const entry = ifd0 + 2 + i * 12;
      if (entry + 12 > block.length) {
        return block; // truncated entry table — do not touch
      }
      if (u16(entry) !== EXIF_TAGS.orientation) {
        continue;
      }
      const type = u16(entry + 2);
      const count = u32(entry + 4);
      if (type !== 3 || count !== 1) {
        return block; // non-standard encoding of orientation — leave as-is
      }
      const value = littleEndian
        ? block[entry + 8] | (block[entry + 9] << 8)
        : (block[entry + 8] << 8) | block[entry + 9];
      if (value === 1) {
        return block; // already normal
      }
      const out = block.slice();
      out[entry + 8] = littleEndian ? 1 : 0;
      out[entry + 9] = littleEndian ? 0 : 1;
      out[entry + 10] = 0;
      out[entry + 11] = 0;
      return out;
    }
    return block; // no orientation entry
  } catch {
    return block;
  }
}

/**
 * Insert the EXIF block as a JPEG APP1 segment after SOI and any leading
 * APPn/COM segments (the conventional slot right after the JFIF APP0).
 * Returns the original bytes when the JPEG does not parse, the block is
 * malformed, or it exceeds the 16-bit segment length field: >64 KB EXIF
 * payloads are rare in HEIC items, and splitting across multiple APP1
 * segments is out of scope.
 */
export function injectExifIntoJpeg(jpeg: Uint8Array, exifBlock: Uint8Array): Uint8Array {
  try {
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
      return jpeg;
    }
    if (!hasExifMarker(exifBlock)) {
      return jpeg;
    }
    const segmentLength = exifBlock.length + 2; // length field covers itself
    if (segmentLength > 0xffff) {
      return jpeg;
    }

    // Walk over the leading APPn/COM segments; insert before everything else
    // (SOF/DHT/DQT/SOS/EOI all act as the stop marker).
    let pos = 2;
    while (pos < jpeg.length) {
      if (pos + 4 > jpeg.length) {
        return jpeg; // truncated segment header
      }
      if (jpeg[pos] !== 0xff) {
        return jpeg; // desynchronized segment stream — do not touch
      }
      const marker = jpeg[pos + 1];
      if (marker === 0xff) {
        pos += 1; // fill/stuff byte between markers
        continue;
      }
      const isSkippable = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe;
      if (!isSkippable) {
        break;
      }
      const length = readU16BE(jpeg, pos + 2);
      if (length < 2 || pos + 2 + length > jpeg.length) {
        return jpeg;
      }
      pos += 2 + length;
    }

    const out = new Uint8Array(jpeg.length + 4 + exifBlock.length);
    out.set(jpeg.subarray(0, pos), 0);
    out[pos] = 0xff;
    out[pos + 1] = 0xe1;
    out[pos + 2] = (segmentLength >> 8) & 0xff;
    out[pos + 3] = segmentLength & 0xff;
    out.set(exifBlock, pos + 4);
    out.set(jpeg.subarray(pos), pos + 4 + exifBlock.length);
    return out;
  } catch {
    return jpeg;
  }
}

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  return crcTable;
}

// CRC-32 (PNG polynomial), computed over the chunk's `type`+`data` as the spec requires.
function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunkTypeEquals(bytes: Uint8Array, at: number, type: string): boolean {
  return (
    bytes[at] === type.charCodeAt(0) &&
    bytes[at + 1] === type.charCodeAt(1) &&
    bytes[at + 2] === type.charCodeAt(2) &&
    bytes[at + 3] === type.charCodeAt(3)
  );
}

/**
 * Insert the EXIF TIFF structure as a PNG `eXIf` chunk (PNG Extensions
 * registry: chunk data is the raw TIFF without the "Exif\0\0" JPEG marker),
 * after IHDR and before the first IDAT (or IEND when there is no IDAT). An
 * existing `eXIf` chunk wins untouched; unparsable PNG is returned unchanged.
 */
export function injectExifIntoPng(png: Uint8Array, exifBlock: Uint8Array): Uint8Array {
  try {
    // 8-byte signature + minimal IHDR chunk (12 overhead + 13 data).
    if (png.length < 33) {
      return png;
    }
    for (let i = 0; i < PNG_SIGNATURE.length; i++) {
      if (png[i] !== PNG_SIGNATURE[i]) {
        return png;
      }
    }
    if (readU32BE(png, 8) !== 13 || !chunkTypeEquals(png, 12, 'IHDR')) {
      return png;
    }
    if (!hasExifMarker(exifBlock)) {
      return png;
    }
    const tiff = exifBlock.subarray(EXIF_MARKER.length);

    // Walk chunks from after IHDR to the insertion point.
    let pos = 8 + 12 + 13;
    while (pos + 8 <= png.length) {
      const length = readU32BE(png, pos);
      if (length > png.length || pos + 12 + length > png.length) {
        return png; // chunk data runs past the buffer — not a chunk boundary, bail out
      }
      if (chunkTypeEquals(png, pos + 4, 'IDAT') || chunkTypeEquals(png, pos + 4, 'IEND')) {
        break;
      }
      if (chunkTypeEquals(png, pos + 4, 'eXIf')) {
        return png; // already carries EXIF — never duplicate
      }
      pos += 12 + length;
    }

    const chunk = new Uint8Array(12 + tiff.length);
    chunk[0] = (tiff.length >>> 24) & 0xff;
    chunk[1] = (tiff.length >>> 16) & 0xff;
    chunk[2] = (tiff.length >>> 8) & 0xff;
    chunk[3] = tiff.length & 0xff;
    chunk.set([0x65, 0x58, 0x49, 0x66], 4); // 'eXIf'
    chunk.set(tiff, 8);
    const crc = crc32(chunk.subarray(4, 8 + tiff.length));
    chunk[8 + tiff.length] = (crc >>> 24) & 0xff;
    chunk[9 + tiff.length] = (crc >>> 16) & 0xff;
    chunk[10 + tiff.length] = (crc >>> 8) & 0xff;
    chunk[11 + tiff.length] = crc & 0xff;

    const out = new Uint8Array(png.length + chunk.length);
    out.set(png.subarray(0, pos), 0);
    out.set(chunk, pos);
    out.set(png.subarray(pos), pos + chunk.length);
    return out;
  } catch {
    return png;
  }
}

// --- EXIF editing/stripping --------------------------------------------------
// Rewrites happen in place at the TIFF level (fixed-size fields only); tag
// creation and relayout are out of scope. Every failure path returns or skips
// without throwing, matching the injectors' metadata-is-best-effort contract.

/** Strip targets recognised by {@link ExifEditSpec.strip}. */
export type ExifStripTarget = 'gps' | 'serial';

/** Resolved edit request consumed by {@link editExifBlock}. */
export interface ExifEditSpec {
  set?: ExifEdits;
  strip?: ExifStripTarget[];
}

/**
 * Merges the user's `exif` option with the `'safe'` preserveExif preset into
 * one edit spec. The strip list is the union of the preset and explicit
 * targets; `set` is passed through. Pure: the input options are never mutated.
 */
export function resolveExifEdits(options: {
  exif?: ExifEditOptions;
  preserveExif?: boolean | 'safe';
}): ExifEditSpec {
  const set = options.exif?.set ?? {};
  const strip = new Set<ExifStripTarget>();
  if (options.preserveExif === 'safe') {
    strip.add('gps');
    strip.add('serial');
  }
  for (const target of options.exif?.strip ?? []) {
    strip.add(target);
  }
  return { set, strip: [...strip] };
}

// Byte width of one TIFF type value; holes/unknown types are undefined.
const TIFF_TYPE_SIZES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

const SERIAL_TAGS: readonly number[] = [
  EXIF_TAGS.imageUniqueId,
  EXIF_TAGS.cameraOwnerName,
  EXIF_TAGS.bodySerialNumber,
  EXIF_TAGS.lensSerialNumber,
];

const MAX_RATIONAL = 0xffffffff;

interface TiffEntry {
  tag: number;
  type: number;
  count: number;
  /** TIFF-relative offset of the entry's 4-byte value field. */
  valueAt: number;
}

interface TiffIfd {
  /** TIFF-relative offset of the entry count. */
  offset: number;
  /** TIFF-relative offset just past the next-IFD pointer. */
  tableEnd: number;
  entries: TiffEntry[];
  next: number;
}

interface TiffRegion {
  start: number;
  end: number;
}

interface TiffDataRegion extends TiffRegion {
  entry: TiffEntry;
}

interface TiffScan {
  tiffStart: number;
  tiffLen: number;
  le: boolean;
  ifd0: TiffIfd;
  exifIfd?: TiffIfd;
  /** The full linked Exif sub-IFD chain (first = `exifIfd`). SET edits target
   *  the first sub-IFD only (the documented first-wins contract); the serial
   *  STRIP covers the whole chain — identifier tags in a linked IFD must not
   *  evade the privacy claim. */
  exifChain: TiffIfd[];
  gpsPointer?: TiffEntry;
  gpsChain: TiffIfd[];
  nonGpsRegions: TiffDataRegion[];
  gpsRegions: TiffDataRegion[];
  /** Every IFD table encountered, including GPS ones. */
  tables: TiffRegion[];
  /** IFD tables outside the GPS chain. */
  nonGpsTables: TiffRegion[];
  /** False when a chain, pointer or tag type could not be resolved safely. */
  complete: boolean;
}

function readU16(bytes: Uint8Array, at: number, le: boolean): number {
  return le ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
}

function readU32(bytes: Uint8Array, at: number, le: boolean): number {
  return le
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function writeU16(bytes: Uint8Array, at: number, value: number, le: boolean): void {
  if (le) {
    bytes[at] = value & 0xff;
    bytes[at + 1] = (value >>> 8) & 0xff;
  } else {
    bytes[at] = (value >>> 8) & 0xff;
    bytes[at + 1] = value & 0xff;
  }
}

function writeU32(bytes: Uint8Array, at: number, value: number, le: boolean): void {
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
}

function parseIfd(
  block: Uint8Array,
  tiffStart: number,
  tiffLen: number,
  le: boolean,
  offset: number
): TiffIfd | null {
  if (offset < 8 || offset + 2 > tiffLen) {
    return null;
  }
  const count = readU16(block, tiffStart + offset, le);
  const tableEnd = offset + 2 + count * 12 + 4;
  if (tableEnd > tiffLen) {
    return null;
  }
  const entries: TiffEntry[] = [];
  for (let i = 0; i < count; i++) {
    const rel = offset + 2 + i * 12;
    const at = tiffStart + rel;
    entries.push({
      tag: readU16(block, at, le),
      type: readU16(block, at + 2, le),
      count: readU32(block, at + 4, le),
      valueAt: rel + 8,
    });
  }
  const next = readU32(block, tiffStart + offset + 2 + count * 12, le);
  return { offset, tableEnd, entries, next };
}

function findEntry(ifd: TiffIfd, tag: number): TiffEntry | undefined {
  for (const entry of ifd.entries) {
    if (entry.tag === tag) {
      return entry;
    }
  }
  return undefined;
}

function walkIfdChain(
  block: Uint8Array,
  tiffStart: number,
  tiffLen: number,
  le: boolean,
  first: TiffIfd
): { ifds: TiffIfd[]; complete: boolean } {
  const ifds = [first];
  const seen = new Set<number>([first.offset]);
  let next = first.next;
  while (next !== 0) {
    if (seen.has(next)) {
      return { ifds, complete: false };
    }
    seen.add(next);
    const ifd = parseIfd(block, tiffStart, tiffLen, le, next);
    if (!ifd) {
      return { ifds, complete: false };
    }
    ifds.push(ifd);
    next = ifd.next;
  }
  return { ifds, complete: true };
}

function readPointerOffset(
  block: Uint8Array,
  tiffStart: number,
  le: boolean,
  entry: TiffEntry
): number | null {
  if (entry.count !== 1) {
    return null;
  }
  if (entry.type === 4) {
    return readU32(block, tiffStart + entry.valueAt, le);
  }
  if (entry.type === 3) {
    return readU16(block, tiffStart + entry.valueAt, le);
  }
  return null;
}

function scanTiff(
  block: Uint8Array,
  tiffStart: number,
  tiffLen: number,
  le: boolean
): TiffScan | null {
  const ifd0 = parseIfd(block, tiffStart, tiffLen, le, readU32(block, tiffStart + 4, le));
  if (!ifd0) {
    return null;
  }
  let complete = true;
  const tables: TiffRegion[] = [];
  const nonGpsTables: TiffRegion[] = [];
  const nonGpsRegions: TiffDataRegion[] = [];
  const gpsRegions: TiffDataRegion[] = [];
  let exifIfd: TiffIfd | undefined;
  let exifChain: TiffIfd[] = [];
  let gpsChain: TiffIfd[] = [];

  const collectData = (ifds: TiffIfd[], target: TiffDataRegion[]): void => {
    for (const ifd of ifds) {
      for (const entry of ifd.entries) {
        const unit: number | undefined = TIFF_TYPE_SIZES[entry.type];
        if (!unit) {
          complete = false;
          continue;
        }
        const total = unit * entry.count;
        if (total > 4) {
          const start = readU32(block, tiffStart + entry.valueAt, le);
          target.push({ entry, start, end: start + total });
        }
      }
    }
  };
  const addNonGpsChain = (ifds: TiffIfd[]): void => {
    for (const ifd of ifds) {
      const table = { start: ifd.offset, end: ifd.tableEnd };
      tables.push(table);
      nonGpsTables.push(table);
    }
    collectData(ifds, nonGpsRegions);
  };

  const ifd0Walk = walkIfdChain(block, tiffStart, tiffLen, le, ifd0);
  if (!ifd0Walk.complete) {
    complete = false;
  }
  addNonGpsChain(ifd0Walk.ifds);

  const exifPointer = findEntry(ifd0, EXIF_TAGS.exifIfd);
  if (exifPointer) {
    const offset = readPointerOffset(block, tiffStart, le, exifPointer);
    if (offset === null) {
      complete = false;
    } else if (offset !== 0) {
      const first = parseIfd(block, tiffStart, tiffLen, le, offset);
      if (!first) {
        complete = false;
      } else {
        exifIfd = first;
        const walk = walkIfdChain(block, tiffStart, tiffLen, le, first);
        if (!walk.complete) {
          complete = false;
        }
        exifChain = walk.ifds;
        addNonGpsChain(walk.ifds);
      }
    }
  }

  const gpsPointer = findEntry(ifd0, EXIF_TAGS.gpsIfd);
  if (gpsPointer) {
    const offset = readPointerOffset(block, tiffStart, le, gpsPointer);
    if (offset === null) {
      complete = false;
    } else if (offset !== 0) {
      const first = parseIfd(block, tiffStart, tiffLen, le, offset);
      if (!first) {
        complete = false;
      } else {
        const walk = walkIfdChain(block, tiffStart, tiffLen, le, first);
        if (!walk.complete) {
          complete = false;
        }
        gpsChain = walk.ifds;
        for (const ifd of gpsChain) {
          tables.push({ start: ifd.offset, end: ifd.tableEnd });
        }
        collectData(gpsChain, gpsRegions);
      }
    }
  }

  return {
    tiffStart,
    tiffLen,
    le,
    ifd0,
    exifIfd,
    exifChain,
    gpsPointer,
    gpsChain,
    nonGpsRegions,
    gpsRegions,
    tables,
    nonGpsTables,
    complete,
  };
}

function regionsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

// Resolves the external data region for `entry` and refuses anything that
// leaves the block or overlaps a table or another tag's data — a hostile
// offset must never let an edit corrupt an unrelated field.
function safeTargetRegion(
  block: Uint8Array,
  scan: TiffScan,
  entry: TiffEntry,
  size: number
): TiffRegion | null {
  const start = readU32(block, scan.tiffStart + entry.valueAt, scan.le);
  const end = start + size;
  if (start < 8 || end > scan.tiffLen) {
    return null;
  }
  for (const table of scan.tables) {
    if (regionsOverlap(start, end, table.start, table.end)) {
      return null;
    }
  }
  for (const region of scan.nonGpsRegions) {
    if (region.entry === entry) {
      continue;
    }
    if (regionsOverlap(start, end, region.start, region.end)) {
      return null;
    }
  }
  for (const region of scan.gpsRegions) {
    if (regionsOverlap(start, end, region.start, region.end)) {
      return null;
    }
  }
  return { start, end };
}

function toRational(value: unknown): { num: number; den: number } | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    const num = Math.round(value * 10000);
    if (num < 1 || num > MAX_RATIONAL) {
      return null;
    }
    return { num, den: 10000 };
  }
  if (typeof value === 'string') {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
    if (!match) {
      return null;
    }
    const num = Number(match[1]);
    const den = Number(match[2]);
    if (num > MAX_RATIONAL || den > MAX_RATIONAL) {
      return null;
    }
    return { num, den };
  }
  return null;
}

function applyRationalEdit(
  out: Uint8Array,
  block: Uint8Array,
  scan: TiffScan,
  ifd: TiffIfd | undefined,
  tag: number,
  value: unknown
): boolean {
  if (!ifd) {
    return false;
  }
  const entry = findEntry(ifd, tag);
  if (!entry || entry.type !== 5 || entry.count !== 1) {
    return false;
  }
  const rational = toRational(value);
  if (!rational) {
    return false;
  }
  const region = safeTargetRegion(block, scan, entry, 8);
  if (!region) {
    return false;
  }
  const at = scan.tiffStart + region.start;
  writeU32(out, at, rational.num, scan.le);
  writeU32(out, at + 4, rational.den, scan.le);
  return true;
}

function applyAsciiEdit(
  out: Uint8Array,
  block: Uint8Array,
  scan: TiffScan,
  ifd: TiffIfd | undefined,
  tag: number,
  value: unknown
): boolean {
  if (!ifd || typeof value !== 'string') {
    return false;
  }
  const entry = findEntry(ifd, tag);
  if (!entry || entry.type !== 2) {
    return false;
  }
  const length = value.length;
  if (length > entry.count - 1) {
    return false;
  }
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0x7f) {
      return false;
    }
    bytes[i] = code;
  }
  let start: number;
  if (entry.count <= 4) {
    start = entry.valueAt;
  } else {
    const region = safeTargetRegion(block, scan, entry, entry.count);
    if (!region) {
      return false;
    }
    start = region.start;
  }
  const at = scan.tiffStart + start;
  out.fill(0, at, at + entry.count);
  out.set(bytes, at);
  return true;
}

function applyIsoEdit(
  out: Uint8Array,
  scan: TiffScan,
  ifd: TiffIfd | undefined,
  value: unknown
): boolean {
  if (!ifd) {
    return false;
  }
  const entry = findEntry(ifd, EXIF_TAGS.isoSpeedRatings);
  if (!entry || (entry.type !== 3 && entry.type !== 4) || entry.count !== 1) {
    return false;
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > MAX_RATIONAL
  ) {
    return false;
  }
  const at = scan.tiffStart + entry.valueAt;
  if (entry.type === 3) {
    if (value > 0xffff) {
      return false;
    }
    writeU16(out, at, value, scan.le);
    out[at + 2] = 0;
    out[at + 3] = 0;
  } else {
    writeU32(out, at, value, scan.le);
  }
  return true;
}

function isAsciiAt(block: Uint8Array, absoluteAt: number, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (block[absoluteAt + i] > 0x7f) {
      return false;
    }
  }
  return true;
}

function applySerialStrip(
  out: Uint8Array,
  block: Uint8Array,
  scan: TiffScan
): { changed: boolean; verified: boolean } {
  if (!scan.complete) {
    // The scan could not resolve every structure — a serial tag anywhere in
    // the block might survive. Unverified: the caller withholds injection.
    return { changed: false, verified: false };
  }
  let changed = false;
  let verified = true;
  // The whole linked Exif chain: identifier tags in a linked IFD are still
  // identifier tags — the strip's coverage matches its stated claim.
  for (const ifd of scan.exifChain) {
    for (const entry of ifd.entries) {
      if (!SERIAL_TAGS.includes(entry.tag)) {
        continue;
      }
      if (entry.type !== 2) {
        // An identifier tag in a foreign TIFF type cannot be zeroed safely;
        // its payload may still carry the identifier — refuse to claim the
        // strip.
        verified = false;
        continue;
      }
      if (entry.count <= 4) {
        const at = scan.tiffStart + entry.valueAt;
        if (!isAsciiAt(block, at, entry.count)) {
          verified = false;
          continue;
        }
        out.fill(0, at, at + 4);
        changed = true;
        continue;
      }
      const region = safeTargetRegion(block, scan, entry, entry.count);
      if (!region) {
        verified = false;
        continue;
      }
      const at = scan.tiffStart + region.start;
      if (!isAsciiAt(block, at, entry.count)) {
        verified = false;
        continue;
      }
      out.fill(0, at, scan.tiffStart + region.end);
      changed = true;
    }
  }
  return { changed, verified };
}

function applyGpsStrip(
  out: Uint8Array,
  block: Uint8Array,
  scan: TiffScan
): { changed: boolean; verified: boolean } {
  if (!scan.complete) {
    return { changed: false, verified: false };
  }
  if (!scan.gpsPointer || scan.gpsChain.length === 0) {
    // Absent or zeroed pointer: verifiably no GPS to strip.
    return { changed: false, verified: true };
  }
  // Zeroing the GPS table chain must not erase non-GPS tables or tag data.
  for (const ifd of scan.gpsChain) {
    for (const table of scan.nonGpsTables) {
      if (regionsOverlap(ifd.offset, ifd.tableEnd, table.start, table.end)) {
        return { changed: false, verified: false };
      }
    }
    for (const region of scan.nonGpsRegions) {
      if (regionsOverlap(ifd.offset, ifd.tableEnd, region.start, region.end)) {
        return { changed: false, verified: false };
      }
    }
  }
  const dataRegions: TiffRegion[] = [];
  for (const ifd of scan.gpsChain) {
    for (const entry of ifd.entries) {
      const unit = TIFF_TYPE_SIZES[entry.type] as number;
      const total = unit * entry.count;
      if (total <= 4) {
        continue;
      }
      const start = readU32(block, scan.tiffStart + entry.valueAt, scan.le);
      const end = start + total;
      if (start < 8 || end > scan.tiffLen) {
        return { changed: false, verified: false };
      }
      for (const table of scan.tables) {
        if (regionsOverlap(start, end, table.start, table.end)) {
          return { changed: false, verified: false };
        }
      }
      for (const region of scan.nonGpsRegions) {
        if (regionsOverlap(start, end, region.start, region.end)) {
          return { changed: false, verified: false };
        }
      }
      dataRegions.push({ start, end });
    }
  }
  for (const ifd of scan.gpsChain) {
    out.fill(0, scan.tiffStart + ifd.offset, scan.tiffStart + ifd.tableEnd);
  }
  out.fill(0, scan.tiffStart + scan.gpsPointer.valueAt, scan.tiffStart + scan.gpsPointer.valueAt + 4);
  for (const region of dataRegions) {
    out.fill(0, scan.tiffStart + region.start, scan.tiffStart + region.end);
  }
  return { changed: true, verified: true };
}

/**
 * The result of {@link editExifBlock}: the edited block (or the original
 * reference when nothing changed), plus `stripVerified` — true only when
 * every requested strip target was fully applied or verifiably absent. A
 * false `stripVerified` means the strip silently refused (malformed
 * structure, hostile overlap, incomplete scan): the caller must NOT treat
 * the block as stripped, and the privacy contract is to withhold the
 * injection entirely rather than ship unstripped metadata.
 */
export interface ExifEditResult {
  block: Uint8Array;
  stripVerified: boolean;
}

/**
 * Applies resolved EXIF edits/strips to a `"Exif\0\0" + TIFF` block; the
 * input block is never mutated. A no-op spec, an inapplicable tag, or a
 * malformed/overlapping structure leaves the original reference (fail-safe:
 * losing metadata beats corrupting an image) — and `stripVerified` reports
 * whether every requested strip actually ran, so the caller can fail closed
 * instead of shipping unstripped metadata.
 */
export function editExifBlock(block: Uint8Array, spec: ExifEditSpec): ExifEditResult {
  const strip = spec.strip ?? [];
  const vacuous = strip.length === 0;
  try {
    const set = spec.set ?? {};
    if (Object.keys(set).length === 0 && vacuous) {
      return { block, stripVerified: true };
    }
    if (!hasExifMarker(block)) {
      // No Exif block at all: verifiably nothing to strip.
      return { block, stripVerified: true };
    }
    const tiffStart = EXIF_MARKER.length;
    const tiffLen = block.length - tiffStart;
    const le = block[tiffStart] === 0x49; // 'II' (`MM` already validated)
    const scan = scanTiff(block, tiffStart, tiffLen, le);
    if (!scan) {
      // Unparsable TIFF: a strip request cannot be verified.
      return { block, stripVerified: vacuous };
    }
    const out = block.slice();
    let changed = false;
    if (scan.complete) {
      if (
        set.make !== undefined &&
        applyAsciiEdit(out, block, scan, scan.ifd0, EXIF_TAGS.make, set.make)
      ) {
        changed = true;
      }
      if (
        set.model !== undefined &&
        applyAsciiEdit(out, block, scan, scan.ifd0, EXIF_TAGS.model, set.model)
      ) {
        changed = true;
      }
      if (
        set.exposureTime !== undefined &&
        applyRationalEdit(out, block, scan, scan.exifIfd, EXIF_TAGS.exposureTime, set.exposureTime)
      ) {
        changed = true;
      }
      if (
        set.fNumber !== undefined &&
        applyRationalEdit(out, block, scan, scan.exifIfd, EXIF_TAGS.fNumber, set.fNumber)
      ) {
        changed = true;
      }
      if (
        set.focalLength !== undefined &&
        applyRationalEdit(out, block, scan, scan.exifIfd, EXIF_TAGS.focalLength, set.focalLength)
      ) {
        changed = true;
      }
      if (set.iso !== undefined && applyIsoEdit(out, scan, scan.exifIfd, set.iso)) {
        changed = true;
      }
      if (
        set.dateTimeOriginal !== undefined &&
        applyAsciiEdit(
          out,
          block,
          scan,
          scan.exifIfd,
          EXIF_TAGS.dateTimeOriginal,
          set.dateTimeOriginal
        )
      ) {
        changed = true;
      }
      if (
        set.lensModel !== undefined &&
        applyAsciiEdit(out, block, scan, scan.exifIfd, EXIF_TAGS.lensModel, set.lensModel)
      ) {
        changed = true;
      }
    }
    // The strips run even on an incomplete scan so each function can report
    // WHY it refused — `verified: false` is the caller's withhold signal.
    let stripVerified = true;
    if (strip.includes('serial')) {
      const serial = applySerialStrip(out, block, scan);
      if (serial.changed) {
        changed = true;
      }
      stripVerified = serial.verified;
    }
    if (strip.includes('gps')) {
      const gps = applyGpsStrip(out, block, scan);
      if (gps.changed) {
        changed = true;
      }
      stripVerified = stripVerified && gps.verified;
    }
    return { block: changed ? out : block, stripVerified };
  } catch {
    // Unexpected throw: a strip request cannot be verified afterwards.
    return { block, stripVerified: vacuous };
  }
}
