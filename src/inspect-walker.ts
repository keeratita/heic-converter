/**
 * The container walker behind `getHeicInfo` — deliberately a lazy chunk.
 *
 * The eager `src/inspect.ts` keeps only the magic-byte verdict (`isHeic`) and
 * the throw/peek decision, so the entry chunk stays inside its budget; this
 * module (the ISO-BMFF walk, the EXIF orientation scan, the metadata-summary
 * scan, the fourcc transform scan) ships as `dist/inspect-walker-*.mjs` and is fetched on the first peek.
 * It never imports the WASM glue: the whole point of the peek is answering
 * before the decoder boots. Type-only imports are erased, so this chunk has no
 * static runtime edges — it shares no code with the other lazy chunks.
 *
 * Fail-safe posture: a HEIC-branded but malformed container yields `null`
 * rather than throwing (the verdict-level `invalid_input` throw lives in the
 * eager wrapper). Boxes are walked iteratively — no recursion, so no
 * depth-bomb surface — and every read is clamped to the buffer.
 */
import type { HeicExifSummary, HeicInfo } from './inspect';

// `iinf` content formats counted as images for {@link HeicInfo.imageCount}.
// Metadata items (`Exif`, `mime`, `url`, `tmap`) are not images and never
// counted.
const IMAGE_ITEM_FORMATS = new Set(['hvc1', 'avc1', 'av01', 'grid']);

interface BoxRef {
  off: number;
  type: string;
  /** First content byte (after the 8- or 16-byte header). */
  content: number;
  /** Exclusive end of the box. */
  end: number;
}

/** One entry per `ipco` child, in declaration order; ipma property numbers are 1-based. */
interface Property {
  kind: 'ispe' | 'other';
  width: number;
  height: number;
}

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function fourcc(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

/**
 * Reads the box at `off`, clamped so a hostile size never escapes `limit`.
 * `null` marks anything unreadable or structurally impossible (header
 * truncated, size below the header, declared extent past the buffer, 64-bit
 * `largesize` beyond 4 GiB — out of scope for a peek).
 */
function readBox(b: Uint8Array, off: number, limit: number): BoxRef | null {
  if (off + 8 > limit) return null;
  let header = 8;
  let size = u32(b, off);
  if (size === 1) {
    // 64-bit largesize: [size=1][hi u32][lo u32][type 4cc][payload]; the high
    // word must be 0 — extents beyond 4 GiB are out of scope for a peek.
    if (off + 16 > limit || u32(b, off + 4) !== 0) return null;
    size = u32(b, off + 8);
    header = 16;
  } else if (size === 0) {
    size = limit - off; // ISO: a zero size runs to the end of the scope
  }
  if (size < header || off + size > limit) return null;
  // The type follows the size field — or, for largesize, the 8-byte extent.
  const typeOff = header === 16 ? off + 12 : off + 4;
  return { off, type: fourcc(b, typeOff), content: off + header, end: off + size };
}

/** Walks sibling boxes; the callback returns false (or a read fails) to abort. */
function eachBox(
  b: Uint8Array,
  start: number,
  end: number,
  cb: (box: BoxRef) => boolean | void
): boolean {
  let off = start;
  while (off < end) {
    const box = readBox(b, off, end);
    if (box === null) return false;
    if (cb(box) === false) return false;
    off = box.end;
  }
  return true;
}

/**
 * Peeks a HEIC-branded container (the eager wrapper has already established
 * the brand verdict): coded dimensions, orientation policy, transform
 * presence, top-level image count, gain-map presence, and the Exif metadata
 * summary. `brand` is the `ftyp` major brand the wrapper parsed; returns
 * `null` for anything structurally unreadable.
 */
export function peekContainer(b: Uint8Array, brand: string): HeicInfo | null {
  // Collected through one holder object: the box callbacks are closures, and
  // plain `let` captures would fight TypeScript's narrowing at the use sites.
  const state = {
    meta: null as BoxRef | null,
    pitmId: null as number | null,
    hasGainMap: false,
  };
  const items = new Map<number, string>();
  const order: number[] = [];
  // Parallel to `order` — the two are written together, so format lookups by
  // index never need a fallback branch (a `?? ''` here would be dead code that
  // the 100%-coverage gate rightly rejects).
  const formats: string[] = [];
  const props: Property[] = [];
  const assoc = new Map<number, Set<number>>();
  const excluded = new Set<number>();
  const irefEntries: Array<{ type: string; from: number; tos: number[] }> = [];

  eachBox(b, 0, b.length, (box) => {
    if (box.type === 'meta') {
      state.meta = box;
      return false; // stop at the first meta box
    }
    return true;
  });
  if (state.meta === null || state.meta.content + 4 > state.meta.end) return null; // meta is a FullBox

  const ok = eachBox(b, state.meta.content + 4, state.meta.end, (box) => {
    switch (box.type) {
      case 'pitm': {
        // FullBox: version+flags, then the item ID (u16 v0, u32 v1+).
        if (box.content + 4 > box.end) return false;
        if (b[box.content] >= 1) {
          if (box.content + 8 > box.end) return false;
          state.pitmId = u32(b, box.content + 4);
        } else {
          state.pitmId = u16(b, box.content + 4);
        }
        return true;
      }
      case 'iinf': {
        // FullBox: version+flags, then entry_count — u16 for version 0, u32
        // for version 1+ (libheif's Box_iinf::parse switches on version > 0) —
        // then the `infe` boxes.
        if (box.content + 5 > box.end) return false;
        const countSize = b[box.content] > 0 ? 4 : 2;
        if (box.content + 4 + countSize > box.end) return false;
        return eachBox(b, box.content + 4 + countSize, box.end, (entry) => {
          if (entry.type !== 'infe') return true;
          if (entry.content + 1 > entry.end) return false;
          const version = b[entry.content];
          let id: number;
          let format: string;
          if (version >= 3) {
            if (entry.content + 14 > entry.end) return false;
            id = u32(b, entry.content + 4);
            format = fourcc(b, entry.content + 10);
          } else {
            if (entry.content + 12 > entry.end) return false;
            id = u16(b, entry.content + 4);
            format = fourcc(b, entry.content + 8);
          }
          if (items.has(id)) return false; // duplicate item IDs are malformed
          items.set(id, format);
          order.push(id);
          formats.push(format);
          // Apple's UDR gain map is an `iinf` item of type `tmap`; the
          // count loop below never counts it (`tmap` is not an
          // `IMAGE_ITEM_FORMATS` member) — record its presence during this
          // walk, before the reference classification pass runs.
          if (format === 'tmap') state.hasGainMap = true;
          return true;
        });
      }
      case 'iprp': {
        return eachBox(b, box.content, box.end, (inner) => {
          if (inner.type === 'ipco') {
            return eachBox(b, inner.content, inner.end, (prop) => {
              if (prop.type === 'ispe') {
                // FullBox: version+flags, then width/height u32.
                if (prop.content + 12 > prop.end) return false;
                props.push({
                  kind: 'ispe',
                  width: u32(b, prop.content + 4),
                  height: u32(b, prop.content + 8),
                });
                return true;
              }
              props.push({ kind: 'other', width: 0, height: 0 });
              return true;
            });
          }
          if (inner.type === 'ipma') {
            // FullBox: version+flags, entry_count u32, then per-item
            // associations (1-based property numbers; essential bit ignored).
            if (inner.content + 8 > inner.end) return false;
            const version = b[inner.content];
            const idSize = version >= 1 ? 4 : 2;
            const count = u32(b, inner.content + 4);
            let o = inner.content + 8;
            for (let i = 0; i < count; i++) {
              if (o + idSize + 1 > inner.end) return false;
              const id = idSize === 4 ? u32(b, o) : u16(b, o);
              const assocCount = b[o + idSize];
              o += idSize + 1;
              if (o + assocCount > inner.end) return false;
              const set = assoc.get(id) ?? new Set<number>();
              for (let j = 0; j < assocCount; j++) set.add(b[o + j] & 0x7f);
              assoc.set(id, set);
              o += assocCount;
            }
            return o === inner.end; // trailing bytes are malformed
          }
          return true; // unknown iprp siblings are skipped
        });
      }
      case 'iref': {
        // FullBox, then bare entries: [size u32][type 4cc][from][count u16]
        // [to × count]. Sizes are 16-bit for version 0, 32-bit for version 1.
        // Entries are collected and classified after the walk: a `dimg`
        // exclusion depends on the `from` item's format (iinf), and spec box
        // order is not something the parser should bet correctness on.
        if (box.content + 1 > box.end) return false;
        const version = b[box.content];
        const idSize = version === 0 ? 2 : 4;
        let o = box.content + 4;
        while (o < box.end) {
          if (o + 12 > box.end) return false;
          const entrySize = u32(b, o);
          const entryType = fourcc(b, o + 4);
          if (entrySize < 12 || o + entrySize > box.end) return false;
          const from = idSize === 4 ? u32(b, o + 8) : u16(b, o + 8);
          const count = u16(b, o + 8 + idSize);
          // libheif rejects zero-reference entries; mirror the strictness.
          if (count === 0 || entrySize !== 8 + idSize + 2 + count * idSize) return false;
          const tos: number[] = [];
          const toOff = o + 10 + idSize;
          for (let k = 0; k < count; k++) {
            tos.push(idSize === 4 ? u32(b, toOff + k * idSize) : u16(b, toOff + k * idSize));
          }
          irefEntries.push({ type: entryType, from, tos });
          o += entrySize;
        }
        return true;
      }
      default:
        return true; // hdlr/dinf/idat/uuid siblings are skipped
    }
  });
  if (!ok) return null;

  // Classify references now that `iinf` is fully known. A `dimg` exclusion
  // only fires when the referencing item is itself an image — Apple's gain
  // map (`tmap` item) derives from the photo via `dimg`, and excluding its
  // `to` side blindly would zero imageCount on real-device files.
  for (const entry of irefEntries) {
    if (entry.type === 'dimg') {
      if (IMAGE_ITEM_FORMATS.has(items.get(entry.from) ?? '')) {
        for (const to of entry.tos) excluded.add(to);
      }
    } else if (entry.type === 'auxl' || entry.type === 'thmb') {
      // Auxiliary sources (gain maps, masks) and thumbnails live in the
      // `from` slot; the `to` side is the item they attach to.
      excluded.add(entry.from);
    }
  }

  // Primary item: `pitm` when present (it must name a real item), otherwise
  // the first image-format entry — libheif's own fallback shape.
  let primaryId: number | null;
  if (state.pitmId !== null) {
    if (!items.has(state.pitmId)) return null;
    primaryId = state.pitmId;
  } else {
    primaryId = order.find((_id, i) => IMAGE_ITEM_FORMATS.has(formats[i])) ?? null;
  }
  if (primaryId === null) return null;

  // Dimensions: the primary item's `ispe` via its property associations; a
  // file with no associations is tolerated only when the whole ipco holds a
  // single `ispe` (unambiguous).
  let dims: Property | null = null;
  const assocProps = assoc.get(primaryId);
  if (assocProps) {
    for (const n of assocProps) {
      const prop = props[n - 1];
      if (prop?.kind === 'ispe') {
        dims = prop;
        break;
      }
    }
  } else {
    const ispes = props.filter((p) => p.kind === 'ispe');
    if (ispes.length === 1) dims = ispes[0];
  }
  if (dims === null || dims.width === 0 || dims.height === 0) return null;

  let imageCount = 0;
  for (let i = 0; i < order.length; i++) {
    if (IMAGE_ITEM_FORMATS.has(formats[i]) && !excluded.has(order[i])) imageCount++;
  }

  // One pass over the container collects the transform verdict (the same
  // whole-file fourcc scan the C++ wrapper runs, so peek and decode agree by
  // construction), the EXIF orientation candidate, and the metadata summary
  // from the first valid `Exif\0\0` + TIFF signature.
  let hasTransform = false;
  let orientation: number | undefined;
  let exifSummary: HeicExifSummary | undefined;
  for (let i = 0; i + 4 <= b.length; i++) {
    const c = b[i];
    if (c === 0x69 /* i */) {
      if (b[i + 1] === 0x72 && b[i + 2] === 0x6f && b[i + 3] === 0x74) hasTransform = true;
      else if (b[i + 1] === 0x6d && b[i + 2] === 0x69 && b[i + 3] === 0x72) hasTransform = true;
    } else if (
      c === 0x45 /* E */ &&
      orientation === undefined &&
      i + 10 <= b.length &&
      b[i + 1] === 0x78 &&
      b[i + 2] === 0x69 &&
      b[i + 3] === 0x66 &&
      b[i + 4] === 0 &&
      b[i + 5] === 0
    ) {
      const le = b[i + 6] === 0x49 && b[i + 7] === 0x49 && b[i + 8] === 0x2a && b[i + 9] === 0;
      const be = b[i + 6] === 0x4d && b[i + 7] === 0x4d && b[i + 8] === 0 && b[i + 9] === 0x2a;
      if (le || be) {
        orientation = readOrientation(b, i + 6, le);
        // The FIRST valid summary wins: a later incidental signature must not
        // overwrite — or erase, when its IFD0 fails the extent check — the
        // summary read from an earlier valid signature (the comment above has
        // always claimed this; the retry loop made it last-write-wins). Once a
        // summary is found the attempts stop, keeping the scan linear in the
        // number of matches.
        if (exifSummary === undefined) {
          exifSummary = readExifSummary(b, i + 6, le);
        }
      }
    }
  }

  return {
    width: dims.width,
    height: dims.height,
    // 1 and out-of-range values are withheld for decoder parity (the wrapper
    // clamps to 1–8 and only exposes >1).
    ...(orientation !== undefined && !hasTransform ? { orientation } : {}),
    ...(exifSummary !== undefined ? { exif: exifSummary } : {}),
    hasTransform,
    imageCount,
    hasGainMap: state.hasGainMap,
    brand,
  };
}

/**
 * Reads EXIF tag 274 from the first `Exif\0\0` + TIFF signature that yields a
 * parsable IFD0. A signature scan is deliberate: the Exif item's location
 * lives in `iloc`, and walking that (chunked extents, 64-bit offsets) buys
 * nothing over validating the TIFF header and IFD inline. Returns undefined
 * unless the tag is a SHORT/LONG in 2–8 (1 and out-of-range are withheld for
 * decoder parity — see {@link HeicInfo.orientation}).
 */
function readOrientation(b: Uint8Array, tiff: number, le: boolean): number | undefined {
  const r16 = (o: number): number => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const r32 = (o: number): number =>
    le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : u32(b, o);
  if (tiff + 8 > b.length) return undefined;
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > b.length) return undefined;
  const count = r16(ifd);
  if (count === 0 || count > 64) return undefined;
  for (let i = 0; i < count; i++) {
    const base = ifd + 2 + i * 12;
    if (base + 12 > b.length) return undefined;
    if (r16(base) === 274) {
      const type = r16(base + 2);
      if (type === 3) {
        const v = r16(base + 8);
        return v >= 2 && v <= 8 ? v : undefined;
      }
      if (type === 4) {
        const v = r32(base + 8);
        return v >= 2 && v <= 8 ? v : undefined;
      }
      return undefined;
    }
  }
  return undefined;
}

// Summary-reader ceilings: real IFDs run < 64 entries and real
// Make/Model/timestamp strings are far smaller than 4 KB. The caps bound the
// per-signature WORK — a bounds-driven extent check alone bounds the reads
// but not the walk, so a crafted file with dense signatures over one deep
// table would turn the whole-buffer scan quadratic (measured: 380 KB → 227 ms,
// 5 MB → ~4.9 s pre-cap). Failing closed omits the summary (the module's
// fail-safe contract); the peek still answers the structural facts.
const MAX_IFD_ENTRIES = 1024;
const MAX_ASCII_VALUE_BYTES = 4096;

/**
 * Reads the {@link HeicExifSummary} shooting-metadata fields from the same
 * signature's IFD0 + Exif sub-IFD. Self-contained on purpose: a shared
 * reader with `render/exif.ts` would either be a chunk-to-chunk edge (lazy
 * chunks share no code) or get pulled into the eager graph (no headroom), so
 * this mini-reader deliberately duplicates the tag knowledge. Fail-safe:
 * only an unparsable IFD0 withholds the whole summary; every unreadable
 * value omits its field.
 */
function readExifSummary(
  b: Uint8Array,
  tiff: number,
  le: boolean
): HeicExifSummary | undefined {
  const r16 = (o: number): number => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1]);
  const r32 = (o: number): number =>
    le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : u32(b, o);
  if (tiff + 8 > b.length) return undefined;
  const ifd0 = tiff + r32(tiff + 4);
  if (ifd0 + 2 > b.length) return undefined;
  const count0 = r16(ifd0);
  if (count0 > MAX_IFD_ENTRIES) return undefined;
  if (ifd0 + 2 + count0 * 12 + 4 > b.length) return undefined;

  const readAscii = (base: number): string | undefined => {
    if (r16(base + 2) !== 2) return undefined;
    const count = r32(base + 4);
    if (count > MAX_ASCII_VALUE_BYTES) return undefined;
    // count includes the NUL terminator; values ≤ 4 bytes live inline in the
    // entry's value field, longer ones at an external offset.
    const at = count <= 4 ? base + 8 : tiff + r32(base + 8);
    if (at + count > b.length) return undefined;
    let end = at + count;
    while (end > at && b[end - 1] === 0) end--;
    let text = '';
    for (let i = at; i < end; i++) text += String.fromCharCode(b[i]);
    return text;
  };
  const readRational = (base: number): number | undefined => {
    if (r16(base + 2) !== 5 || r32(base + 4) < 1) return undefined;
    // RATIONAL is 8 bytes per component — never inline, always external.
    const at = tiff + r32(base + 8);
    if (at + 8 > b.length) return undefined;
    const numerator = r32(at);
    const denominator = r32(at + 4);
    return denominator === 0 ? undefined : numerator / denominator;
  };
  const readIso = (base: number): number | undefined => {
    if (r32(base + 4) !== 1) return undefined;
    const type = r16(base + 2);
    if (type === 3) return r16(base + 8);
    if (type === 4) return r32(base + 8);
    return undefined;
  };

  const summary: HeicExifSummary = { hasGps: false };
  let make: string | undefined;
  let model: string | undefined;
  let exifIfd: number | null = null;
  let gpsSeen = false;
  for (let i = 0; i < count0; i++) {
    const base = ifd0 + 2 + i * 12;
    const tag = r16(base);
    // First matching tag wins; later duplicates are ignored.
    if (tag === 271 && make === undefined) {
      make = readAscii(base);
    } else if (tag === 272 && model === undefined) {
      model = readAscii(base);
    } else if (tag === 34665 && exifIfd === null) {
      const type = r16(base + 2);
      if (type === 4) exifIfd = r32(base + 8);
      else if (type === 3) exifIfd = r16(base + 8);
    } else if (tag === 34853 && !gpsSeen) {
      gpsSeen = true;
      const type = r16(base + 2);
      const pointer = type === 4 ? r32(base + 8) : type === 3 ? r16(base + 8) : 0;
      // A stripped pointer is 0; ≥ 8 skips the TIFF header itself. The
      // pointed-at table must be in bounds and readable.
      if (pointer >= 8) {
        const gpsIfd = tiff + pointer;
        if (gpsIfd + 2 <= b.length) {
          const gpsCount = r16(gpsIfd);
          if (gpsIfd + 2 + gpsCount * 12 + 4 <= b.length) summary.hasGps = true;
        }
      }
    }
  }

  if (exifIfd !== null) {
    const sub = tiff + exifIfd;
    if (sub + 2 <= b.length) {
      const count = r16(sub);
      // The same work-bound ceiling as IFD0: an unreadable (or ceiling-exceeding)
      // sub-IFD omits the sub-IFD fields only — the IFD0 facts survive.
      if (count <= MAX_IFD_ENTRIES && sub + 2 + count * 12 + 4 <= b.length) {
        let fNumber: number | undefined;
        let iso: number | undefined;
        let focalLength: number | undefined;
        let dateTimeOriginal: string | undefined;
        let lensModel: string | undefined;
        for (let i = 0; i < count; i++) {
          const base = sub + 2 + i * 12;
          const tag = r16(base);
          if (tag === 33437 && fNumber === undefined) fNumber = readRational(base);
          else if (tag === 34855 && iso === undefined) iso = readIso(base);
          else if (tag === 37386 && focalLength === undefined) focalLength = readRational(base);
          else if (tag === 36867 && dateTimeOriginal === undefined) {
            dateTimeOriginal = readAscii(base);
          } else if (tag === 42036 && lensModel === undefined) lensModel = readAscii(base);
        }
        if (fNumber !== undefined) summary.fNumber = fNumber;
        if (iso !== undefined) summary.iso = iso;
        if (focalLength !== undefined) summary.focalLength = focalLength;
        if (dateTimeOriginal !== undefined) summary.dateTimeOriginal = dateTimeOriginal;
        if (lensModel !== undefined) summary.lensModel = lensModel;
      }
    }
  }

  if (make !== undefined) summary.make = make;
  if (model !== undefined) summary.model = model;
  return summary;
}
