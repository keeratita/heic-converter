/**
 * The Live Photo walker behind `isLivp`/`heicFromLivp` — deliberately a lazy
 * chunk. The eager `src/livp.ts` keeps only the input-type check and the
 * chunk-fetch mapping, so no ZIP or MOV parsing ships to consumers who never
 * touch Live Photos; this module (the EOCD/central-directory parser, the
 * per-entry extraction, the QuickTime metadata reader) ships as
 * `dist/livp-walker-*.mjs` and is fetched on the first Live Photo call.
 * It never imports the WASM glue and shares no code with the other lazy
 * chunks — type-only imports are erased.
 *
 * Hostile-input posture: this is a ZIP parser, so every field is clamped to
 * the buffer before use, entry counts and payload sizes are capped, ZIP64 /
 * encrypted / multi-disk archives are rejected rather than misread, and
 * deflate extraction streams through a counting reader that cancels the
 * moment a lying declared size would blow the per-entry cap. In-memory only —
 * no filesystem, no zip-slip surface, no recursion.
 */
import { HeicConverterError } from './errors';
import { LivpMessages } from './messages/livp';
import type { LivePhotoParts } from './types';

// Entry-count cap: a real Live Photo is two entries; 64 is generous headroom
// and bounds the central-directory walk.
const MAX_LIVP_ENTRIES = 64;
// Per-entry decompressed cap: a Live Photo video is a few seconds of 1080p,
// nowhere near 256 MiB; the cap bounds a lying declared size or a deflate
// bomb before memory does it for us.
const MAX_LIVP_ENTRY_BYTES = 256 * 1024 * 1024;
// Total-payload cap across the extracted parts. Reachable with a single
// oversized declared entry (the per-entry 256 MiB pre-check lives inside
// `extractEntry`, which runs AFTER this gate), so it is tested, not ignored.
const MAX_LIVP_TOTAL_BYTES = 512 * 1024 * 1024;
// EOCD scan window: the 22-byte EOCD record plus the maximum 65,535-byte
// comment — anything older is not a ZIP this parser will read.
const EOCD_SCAN_BYTES = 22 + 65_535;
// QuickTime metadata caps: a hostile keys count fails the extent checks
// instead of being clamped into a wrong verdict. (The ilst walk needs no
// count cap — each item advances `pos` by ≥ 8 bytes, so the bounded walk
// terminates on its own.)
const MAX_QT_KEYS = 256;

const EOCD_SIG = [0x50, 0x4b, 0x05, 0x06];
const EOCD64_LOCATOR_SIG = [0x50, 0x4b, 0x06, 0x07];
const CD_SIG = [0x50, 0x4b, 0x01, 0x02];
const LOCAL_SIG = [0x50, 0x4b, 0x03, 0x04];
const ZIP64_U32 = 0xffffffff;
const ZIP64_U16 = 0xffff;

/** The still-image / video entry names this walker recognizes. */
const HEIC_EXTENSIONS = ['.heic', '.heif'];
const MOV_EXTENSIONS = ['.mov', '.mp4'];

interface CdEntry {
  flags: number;
  method: number;
  /** Compressed size as declared by the central directory. */
  compSize: number;
  /** Uncompressed size as declared by the central directory. */
  uncompSize: number;
  name: string;
  isHeic: boolean;
  isMov: boolean;
  localHeaderOffset: number;
}

function u16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}

function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

// QuickTime/ISO-BMFF atom fields are big-endian (network byte order) — the
// ZIP parser above is little-endian, and the two formats must not share
// readers. The QuickTime section below reads every integer through this one;
// the LE-negative control test in livp.test.ts pins the boundary (an
// LE-constructed MOV resolves to nothing — the pre-fix state shipped a DOA
// contentIdentifier because the QT section reused the ZIP's LE readers).
function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function fourcc(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

function sigAt(b: Uint8Array, o: number, sig: readonly number[]): boolean {
  return (
    o + 4 <= b.length &&
    b[o] === sig[0] &&
    b[o + 1] === sig[1] &&
    b[o + 2] === sig[2] &&
    b[o + 3] === sig[3]
  );
}

function invalid(detail: string): never {
  throw new HeicConverterError('invalid_livp', LivpMessages.InvalidLivp(detail));
}

// ZIP entry names are attacker-controlled bytes decoded byte-wise (any
// 0x00–0xFF, up to 65,535 bytes) and this is the one place a container
// string reaches `error.message` — strip control characters and clamp
// before they get there, the same shape as `sanitizeDecoderDetail` in
// `src/wasm/wrapper.ts` (a shared module would be a forbidden chunk-to-
// chunk edge; the walker stays self-contained).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

function sanitizeEntryName(name: string): string {
  const cleaned = name.replace(CONTROL_CHARS, ' ').trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

function unsupportedDecompression(): never {
  throw new HeicConverterError('unsupported_environment', LivpMessages.DecompressionUnsupported);
}

/** Lowercase extension match; names are decoded byte-wise (ASCII in practice). */
function hasExtension(name: string, extensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return extensions.some((ext) => lower.endsWith(ext));
}

/**
 * Finds the end-of-central-directory record by scanning backwards from the
 * tail, bounded to {@link EOCD_SCAN_BYTES} (22-byte EOCD + max comment) and
 * requiring comment-length consistency. Rejects ZIP64 records/locators and
 * multi-disk markers rather than misreading 64-bit fields as 32-bit.
 */
function findEocd(b: Uint8Array): number {
  if (b.length < 22) {
    invalid('too small to contain an end-of-central-directory record');
  }
  const start = Math.max(0, b.length - EOCD_SCAN_BYTES);
  for (let i = b.length - 22; i >= start; i--) {
    if (!sigAt(b, i, EOCD_SIG)) continue;
    const commentLen = u16(b, i + 20);
    if (i + 22 + commentLen !== b.length) continue; // comment-length consistency
    // The ZIP64 locator sits IMMEDIATELY before the EOCD by spec. Checking
    // the standard position — not scanning the window for `PK\x06\x07` — is
    // deliberate: compressed entry data can contain those four bytes by
    // chance, and a window scan would reject valid archives over a collision.
    // Spec-compliant ZIP64 archives always carry the locator here; anything
    // else is rejected by the 0xFFFF/0xFFFFFFFF sentinels below.
    if (i >= 20 && sigAt(b, i - 20, EOCD64_LOCATOR_SIG)) {
      invalid('ZIP64 archives are out of scope');
    }
    return i;
  }
  invalid('no end-of-central-directory record found');
}

/**
 * Parses and validates the central directory. Throws `invalid_livp` for
 * anything malformed, oversized, encrypted, ZIP64, or multi-disk; returns
 * the entries in central-directory order (first-wins classification lives
 * with the callers).
 */
function parseCentralDirectory(b: Uint8Array): CdEntry[] {
  const eocd = findEocd(b);
  const diskNum = u16(b, eocd + 4);
  const diskStart = u16(b, eocd + 6);
  const entriesOnDisk = u16(b, eocd + 8);
  const totalEntries = u16(b, eocd + 10);
  const cdSize = u32(b, eocd + 12);
  const cdOffset = u32(b, eocd + 16);
  if (cdSize === ZIP64_U32 || cdOffset === ZIP64_U32) {
    invalid('ZIP64 archives are out of scope');
  }
  if (entriesOnDisk === ZIP64_U16 || totalEntries === ZIP64_U16) {
    invalid('ZIP64 archives are out of scope');
  }
  if (diskNum !== 0 || diskStart !== 0) {
    invalid('multi-disk archives are out of scope');
  }
  if (entriesOnDisk !== totalEntries) {
    invalid('central-directory entry counts disagree (split archive?)');
  }
  if (totalEntries > MAX_LIVP_ENTRIES) {
    invalid(`entry count ${totalEntries} exceeds the ${MAX_LIVP_ENTRIES}-entry cap`);
  }
  if (cdOffset + cdSize > b.length) {
    invalid('central directory extends past the buffer');
  }

  const entries: CdEntry[] = [];
  let pos = cdOffset;
  while (entries.length < totalEntries) {
    if (pos + 46 > b.length) {
      invalid('truncated central-directory entry');
    }
    if (!sigAt(b, pos, CD_SIG)) {
      invalid('bad central-directory entry signature');
    }
    const flags = u16(b, pos + 8);
    const method = u16(b, pos + 10);
    const compSize = u32(b, pos + 20);
    const uncompSize = u32(b, pos + 24);
    const nameLen = u16(b, pos + 28);
    const extraLen = u16(b, pos + 30);
    const commentLen = u16(b, pos + 32);
    const entryDisk = u16(b, pos + 34);
    const localHeaderOffset = u32(b, pos + 42);
    if (compSize === ZIP64_U32 || uncompSize === ZIP64_U32 || localHeaderOffset === ZIP64_U32) {
      invalid('ZIP64 archives are out of scope');
    }
    if (entryDisk === ZIP64_U16) {
      invalid('multi-disk archives are out of scope');
    }
    if (flags & 0x0001) {
      invalid('encrypted entries are out of scope');
    }
    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > b.length) {
      invalid('central-directory entry extends past the buffer');
    }
    let name = '';
    for (let i = pos + 46; i < pos + 46 + nameLen; i++) {
      name += String.fromCharCode(b[i]);
    }
    entries.push({
      flags,
      method,
      compSize,
      uncompSize,
      name,
      isHeic: hasExtension(name, HEIC_EXTENSIONS),
      isMov: hasExtension(name, MOV_EXTENSIONS),
      localHeaderOffset,
    });
    pos = entryEnd;
  }
  if (pos !== cdOffset + cdSize) {
    // The walk stopped exactly at the declared count, so a mismatch means
    // the declared size overruns (or underruns) the walked entries — a
    // hidden-entry surface, rejected rather than trusted.
    invalid('central-directory size disagrees with the walked entries');
  }
  return entries;
}

/**
 * Structural verdict for `isLivp`: does `input` parse as a ZIP whose central
 * directory lists at least one `.heic`/`.heif` entry? Name-based over a
 * VALIDATED central directory — content checking would require decompressing
 * deflate entries and would make the verdict `DecompressionStream`-dependent;
 * validate content with `isHeic((await heicFromLivp(input)).heic)`. Never
 * throws for content or malformed archives (false).
 */
export function sniffLivp(bytes: Uint8Array): boolean {
  try {
    return parseCentralDirectory(bytes).some((entry) => entry.isHeic);
  } catch {
    return false;
  }
}

/**
 * Unpacks a `.livp` into its parts. The first `.heic`/`.heif` entry in
 * central-directory order is the still (required — a missing still rejects
 * with `invalid_livp`); the first `.mov`/`.mp4` entry is the video (`null`
 * when absent). Deflate entries stream through `DecompressionStream('deflate-raw')`
 * under a counting reader that cancels at the per-entry cap.
 */
export async function extractLivp(bytes: Uint8Array): Promise<LivePhotoParts> {
  const entries = parseCentralDirectory(bytes);
  const heicEntry = entries.find((entry) => entry.isHeic);
  if (!heicEntry) {
    invalid('no .heic/.heif entry in the central directory');
  }
  const movEntry = entries.find((entry) => entry.isMov) ?? null;

  // Declared-payload gate before any extraction pays for it. Reachable with
  // a single oversized entry: the per-entry 256 MiB pre-check lives inside
  // `extractEntry`, which runs after this gate.
  const declaredTotal = heicEntry.uncompSize + (movEntry?.uncompSize ?? 0);
  if (declaredTotal > MAX_LIVP_TOTAL_BYTES) {
    invalid('total declared payload exceeds the 512 MiB cap');
  }

  const heic = await extractEntry(bytes, heicEntry);
  const mov = movEntry ? await extractEntry(bytes, movEntry) : null;
  const contentIdentifier = mov !== null ? readContentIdentifier(mov) : undefined;
  const parts: LivePhotoParts = { heic, mov };
  if (contentIdentifier !== undefined) {
    parts.contentIdentifier = contentIdentifier;
  }
  return parts;
}

/**
 * Extracts one central-directory entry. Sizes come from the CD (the local
 * header's may be zero when general-purpose flag bit 3 / a data descriptor
 * is set — that is not rejected). The per-entry cap is enforced BEFORE the
 * slice for stored entries and DURING the stream for deflate, so a lying
 * declared size cannot blow memory.
 */
async function extractEntry(bytes: Uint8Array, entry: CdEntry): Promise<Uint8Array> {
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.length) {
    invalid('local file header extends past the buffer');
  }
  if (!sigAt(bytes, local, LOCAL_SIG)) {
    invalid('bad local file header signature');
  }
  const localMethod = u16(bytes, local + 8);
  const localNameLen = u16(bytes, local + 26);
  const localExtraLen = u16(bytes, local + 28);
  const dataStart = local + 30 + localNameLen + localExtraLen;
  if (dataStart > bytes.length) {
    invalid('entry data extends past the buffer');
  }
  // The local method must not contradict the CD; a data descriptor (flag bit
  // 3) may zero the local fields, which is tolerated.
  if (localMethod !== entry.method && !((entry.flags & 0x0008) !== 0 && localMethod === 0)) {
    invalid('local file header method contradicts the central directory');
  }
  if (entry.uncompSize > MAX_LIVP_ENTRY_BYTES) {
    invalid(
      `entry "${sanitizeEntryName(entry.name)}" declares ${entry.uncompSize} bytes, over the ${MAX_LIVP_ENTRY_BYTES}-byte cap`
    );
  }

  if (entry.method === 0) {
    // Stored: the CD-declared uncompressed size is the payload size.
    if (dataStart + entry.uncompSize > bytes.length) {
      invalid('entry data extends past the buffer');
    }
    return bytes.slice(dataStart, dataStart + entry.uncompSize);
  }
  if (entry.method === 8) {
    return await inflateEntry(bytes, dataStart, entry.compSize);
  }
  invalid(`unsupported compression method ${entry.method}`);
}

/**
 * Deflate-extracts one entry through a counting reader: output bytes are
 * summed as they arrive and the reader is cancelled the moment the per-entry
 * cap is crossed — `new Response(stream).arrayBuffer()` would bypass the cap,
 * which is why the loop is explicit.
 */
async function inflateEntry(
  bytes: Uint8Array,
  dataStart: number,
  compSize: number
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    unsupportedDecompression();
  }
  let stream: DecompressionStream;
  try {
    // A realm may HAVE DecompressionStream yet refuse the format (TypeError
    // from the constructor), so the probe constructs, not just typeofs.
    stream = new DecompressionStream('deflate-raw');
  } catch {
    unsupportedDecompression();
  }
  if (dataStart + compSize > bytes.length) {
    invalid('entry data extends past the buffer');
  }
  // Copy into an owned ArrayBuffer-backed view: the DOM lib's stream surface
  // rejects ArrayBufferLike-backed views, and the compressed payload is
  // buffer-bounded (the caps apply to the decompressed output).
  const compressed = new Uint8Array(bytes.subarray(dataStart, dataStart + compSize));
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const reader = source.pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let result: ReadableStreamReadResult<Uint8Array>;
    try {
      result = await reader.read();
    } catch (cause) {
      // A corrupt deflate payload errors the stream mid-read; that is a
      // malformed container, not an environment problem. The per-entry cap
      // throw below lives OUTSIDE this try so its specific detail survives.
      throw new HeicConverterError(
        'invalid_livp',
        LivpMessages.InvalidLivp('deflate entry could not be decompressed (corrupt payload)'),
        { cause }
      );
    }
    const { done, value } = result;
    if (done) break;
    total += value.byteLength;
    if (total > MAX_LIVP_ENTRY_BYTES) {
      // Cancel before throwing: a lying declared size must not keep the
      // decompressor running after the verdict is in.
      await reader.cancel();
      invalid('entry exceeds the 256 MiB decompressed cap');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

// --- QuickTime metadata reader (contentIdentifier) --------------------------

interface AtomRef {
  content: number;
  end: number;
}

/** Bounded walk of sibling atoms; the first `type` match wins. A zero size
 *  (ISO: "runs to end of file") fails the extent check — fail-safe. */
function findAtom(b: Uint8Array, start: number, end: number, type: string): AtomRef | null {
  let pos = start;
  while (pos + 8 <= end) {
    const size = u32be(b, pos);
    if (size < 8 || pos + size > end) return null;
    if (fourcc(b, pos + 4) === type) {
      return { content: pos + 8, end: pos + size };
    }
    pos += size;
  }
  return null;
}

/**
 * Reads the QuickTime key list: `[version/flags u32][count u32]` then
 * `count` entries of `[len u32][namespace 4cc][name bytes]` (len includes
 * the len field; names are NUL-terminated within len). Returns the full key
 * names in index order (index 0 = 1-based key index 1).
 */
function parseQKeys(b: Uint8Array, atom: AtomRef): string[] | null {
  if (atom.content + 8 > atom.end) return null;
  const count = u32be(b, atom.content + 4);
  if (count > MAX_QT_KEYS) return null;
  const names: string[] = [];
  let pos = atom.content + 8;
  for (let i = 0; i < count; i++) {
    if (pos + 8 > atom.end) return null;
    const len = u32be(b, pos);
    if (len < 8 || pos + len > atom.end) return null;
    let name = '';
    for (let o = pos + 8; o < pos + len; o++) {
      if (b[o] === 0) break;
      name += String.fromCharCode(b[o]);
    }
    names.push(name);
    pos += len;
  }
  return names;
}

const CONTENT_IDENTIFIER_KEY = 'com.apple.quicktime.content.identifier';

/**
 * Reads `contentIdentifier` from a `.mov`/`.mp4`: the QuickTime metadata key
 * `com.apple.quicktime.content.identifier` via the `meta`/`keys`/`ilst`
 * layout. Bounded and fail-safe — any malformed structure returns undefined
 * (the field is simply absent), never an exception. The still-image
 * MakerNote ContentIdentifier is deliberately not read here.
 */
function readContentIdentifier(mov: Uint8Array): string | undefined {
  // `meta` lives top-level in ISO-BMFF-style files AND nested inside `moov`
  // in Apple's QuickTime MOVs — ExifTool carries it in both its Main and
  // Movie tables, and a real iPhone Live Photo dump (forum topic 14874)
  // nests it under `moov`. Search both placements; the first found wins.
  let meta = findAtom(mov, 0, mov.length, 'meta');
  if (meta === null) {
    const moov = findAtom(mov, 0, mov.length, 'moov');
    if (moov !== null) meta = findAtom(mov, moov.content, moov.end, 'meta');
  }
  if (meta === null) return undefined;
  // `meta` is a FullBox: version/flags precede its children.
  const children = meta.content + 4;
  if (children > meta.end) return undefined;
  const keys = findAtom(mov, children, meta.end, 'keys');
  const ilst = findAtom(mov, children, meta.end, 'ilst');
  if (keys === null || ilst === null) return undefined;
  const names = parseQKeys(mov, keys);
  if (names === null) return undefined;
  const targetIndex = names.indexOf(CONTENT_IDENTIFIER_KEY);
  if (targetIndex < 0) return undefined;

  // Walk the item list. A keyed item carries the 1-based key index in its
  // TYPE field (`[size][keyIndex u32][data atom]` — ExifTool's ProcessMOV
  // resolves items via `unpack('N', $tag)` and WriteKeys writes
  // `Set32u($index)` as the atom tag; there is no `'----'` and no
  // in-content index). Items whose type field is a real fourcc read as a
  // huge index and never match; the walk is self-bounding (each iteration
  // advances `pos` by ≥ 8 bytes).
  let pos = ilst.content;
  while (pos + 8 <= ilst.end) {
    const size = u32be(mov, pos);
    if (size < 8 || pos + size > ilst.end) return undefined;
    const keyIndex = u32be(mov, pos + 4);
    if (keyIndex === targetIndex + 1) {
      const data = findDataAtom(mov, pos + 8, pos + size);
      if (data !== undefined) return data;
    }
    pos += size;
  }
  return undefined;
}

/**
 * Parses the `data` atom that follows an item's key index:
 * `[size][type 'data'][format u32][locale u16][region u16][payload]`. The
 * format/locale/region fields are ignored — a UUID string decodes as UTF-8
 * regardless — and any malformation returns undefined.
 */
function findDataAtom(b: Uint8Array, start: number, limit: number): string | undefined {
  if (start + 16 > limit) return undefined;
  const size = u32be(b, start);
  // The extent check subsumes the payload-end check below (payloadEnd is
  // exactly start + size), so one guard covers both.
  if (size < 16 || start + size > limit) return undefined;
  if (fourcc(b, start + 4) !== 'data') return undefined;
  const payloadStart = start + 16;
  return new TextDecoder().decode(b.subarray(payloadStart, start + size));
}
