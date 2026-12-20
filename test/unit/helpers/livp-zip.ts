/**
 * Synthetic `.livp` (ZIP) and QuickTime MOV builders for the Live Photo tests.
 *
 * The ZIP assembly is the minimal well-formed shape the walker accepts:
 * local headers + central directory + EOCD, little-endian, no data
 * descriptors unless a spec asks for one. CRC fields are zero — the walker
 * deliberately does not verify CRCs (content validation is `isHeic`/decode's
 * job), so the fixtures stay honest about that contract.
 */
import { deflateRawSync } from 'node:zlib';

export interface LivpZipEntry {
  name: string;
  /** Raw (uncompressed) payload bytes. */
  data: Uint8Array;
  /** Deflate-compress the payload (method 8); stored (method 0) by default. */
  deflate?: boolean;
  /** Override the central-directory method (hostile-variant tests). */
  method?: number;
  /** General-purpose flags (0x0001 encrypted, 0x0008 data descriptor). */
  flags?: number;
  /** Override the DECLARED uncompressed size — the lying-size bomb tests. */
  declaredUncompSize?: number;
  /** Override the declared local-header offset (out-of-bounds tests). */
  localOffset?: number;
  /** Zero the local header's size/CRC fields (data-descriptor tolerance). */
  localSizesZeroed?: boolean;
  /** Override the local header's method field (contradiction tests). */
  localMethod?: number;
}

const u16 = (v: number): Uint8Array => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
const u32 = (v: number): Uint8Array =>
  new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
// QuickTime/ISO-BMFF atom fields are big-endian (network byte order); the ZIP
// writers above are little-endian. The two formats must not share writers —
// the walker reads every QT integer big-endian (u32be in src/livp-walker.ts),
// and the LE-negative control test in livp.test.ts pins the boundary.
const u16be = (v: number): Uint8Array => new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
const u32be = (v: number): Uint8Array =>
  new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/**
 * Builds a well-formed ZIP over the given entries. Entry order in the
 * central directory is preserved (first-wins classification depends on it).
 */
export function buildZip(entries: LivpZipEntry[], comment?: Uint8Array): Uint8Array {
  const locals: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;
  const offsets: number[] = [];
  for (const entry of entries) {
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.method ?? (entry.deflate ? 8 : 0);
    const flags = entry.flags ?? 0;
    const declaredUncomp = entry.declaredUncompSize ?? entry.data.length;
    const nameBytes = ascii(entry.name);

    const localSizesZero = entry.localSizesZeroed === true;
    locals.push(
      concat(
        u32(0x04034b50),
        u16(20),
        u16(flags),
        u16(entry.localMethod ?? method),
        u16(0), // mod time
        u16(0), // mod date
        u32(0), // crc — the walker does not verify it
        u32(localSizesZero ? 0 : compressed.length),
        u32(localSizesZero ? 0 : declaredUncomp),
        u16(nameBytes.length),
        u16(0), // extra len
        nameBytes,
        compressed
      )
    );
    offsets.push(offset);
    offset += 30 + nameBytes.length + compressed.length;

    cds.push(
      concat(
        u32(0x02014b50),
        u16(20), // version made by
        u16(20), // version needed
        u16(flags),
        u16(method),
        u16(0),
        u16(0),
        u32(0), // crc
        u32(compressed.length),
        u32(declaredUncomp),
        u16(nameBytes.length),
        u16(0), // extra
        u16(0), // comment
        u16(0), // disk
        u16(0), // internal attrs
        u32(0), // external attrs
        u32(entry.localOffset ?? offsets[offsets.length - 1]),
        nameBytes
      )
    );
  }

  const cdOffset = offset;
  const cd = concat(...cds);
  const eocd = concat(
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(cd.length),
    u32(cdOffset),
    u16(comment?.length ?? 0)
  );
  return concat(...locals, cd, eocd, comment ?? new Uint8Array(0));
}

/** Little-endian writers for hostile byte patches on a built archive. */
export const patchU16 = (bytes: Uint8Array, at: number, value: number): void => {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >> 8) & 0xff;
};
export const patchU32 = (bytes: Uint8Array, at: number, value: number): void => {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
  bytes[at + 2] = (value >>> 16) & 0xff;
  bytes[at + 3] = (value >>> 24) & 0xff;
};
// QuickTime atom fields are big-endian — patching one needs a BE writer (the
// LE patcher above is for ZIP fields; sharing the writers would pin the wrong
// endianness, which is exactly the failure the LE-negative control pins).
export const patchU32be = (bytes: Uint8Array, at: number, value: number): void => {
  bytes[at] = (value >>> 24) & 0xff;
  bytes[at + 1] = (value >>> 16) & 0xff;
  bytes[at + 2] = (value >>> 8) & 0xff;
  bytes[at + 3] = value & 0xff;
};

/** Offset of the EOCD signature (or -1). */
export function findEocdOffset(bytes: Uint8Array): number {
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      return i;
    }
  }
  return -1;
}

/** Offset of the first central-directory entry (or -1). */
export function findCdOffset(bytes: Uint8Array): number {
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) {
      return i;
    }
  }
  return -1;
}

// --- minimal QuickTime MOV with meta/keys/ilst -------------------------------

const CONTENT_IDENTIFIER_KEY = 'com.apple.quicktime.content.identifier';

function atom(type: string, payload: Uint8Array): Uint8Array {
  return concat(u32be(8 + payload.length), ascii(type), payload);
}

/**
 * Builds a minimal MOV carrying `com.apple.quicktime.content.identifier` in
 * the real `meta`/`keys`/`ilst` layout (keys: `[version/flags][count]` then
 * `[len]['mdta'][name]` entries; ilst keyed items: `[size][key index u32 AS
 * the type field][data atom]` — ExifTool's ProcessMOV resolves items via
 * `unpack('N', $tag)` and WriteKeys writes `Set32u($index)` as the atom tag;
 * there is no `'----'` and no in-content index). `nestMetaInMoov` produces
 * the real Apple Live Photo shape — `meta` nested inside `moov` (ExifTool's
 * Movie table + the forum14874 real-sample dump); the default is the
 * top-level ISO-BMFF placement (ExifTool's Main table). The walker accepts
 * both. All atom integers are written big-endian (network byte order), as in
 * real QuickTime files — the ZIP writers in this module stay little-endian;
 * the two formats must not share writers (see the boundary comment above).
 */
export function buildMov(
  contentIdentifier?: string,
  options?: { nestMetaInMoov?: boolean }
): Uint8Array {
  const ftyp = atom('ftyp', concat(ascii('qt  '), u32be(0), ascii('qt  ')));
  const metaChildren: Uint8Array[] = [atom('hdlr', concat(u32be(0), ascii('mdta'), new Uint8Array(8)))];
  if (contentIdentifier !== undefined) {
    const nameBytes = ascii(CONTENT_IDENTIFIER_KEY);
    const keys = atom(
      'keys',
      concat(u32be(0), u32be(1), u32be(8 + nameBytes.length), ascii('mdta'), nameBytes)
    );
    const valueBytes = ascii(contentIdentifier);
    // data atom payload: [format u32][locale u16][region u16][value]; the
    // atom wrapper adds the 16-byte header (size+type+those 8 bytes).
    const data = atom('data', concat(u32be(1), u16be(0), u16be(0), valueBytes));
    // Keyed item: the 1-based key index occupies the TYPE field; the
    // content begins directly with the data atom.
    const item = concat(u32be(8 + data.length), u32be(1), data);
    const ilst = atom('ilst', item);
    metaChildren.push(keys, ilst);
  }
  const meta = atom('meta', concat(u32be(0), ...metaChildren));
  if (options?.nestMetaInMoov === true) {
    return concat(ftyp, atom('moov', meta));
  }
  return concat(ftyp, meta);
}

/**
 * Hand-crafted MOV scaffolding for the hostile-metadata tests: `qtAtom`
 * wraps a payload like the QuickTime atoms above, and `handCraftedMov`
 * assembles `ftyp + meta(version/flags, children)` so a test can place
 * malformed `keys`/`ilst` children exactly.
 */
export const qtAtom = atom;
export const handCraftedMov = (children: Uint8Array[]): Uint8Array =>
  concat(
    qtAtom('ftyp', concat(ascii('qt  '), u32be(0), ascii('qt  '))),
    qtAtom('meta', concat(u32be(0), ...children))
  );
