/**
 * One-shot generator for the committed synthetic `.livp` fixtures
 * (test/fixtures/livp-*.livp). Run with `node test/fixtures/make-livp-fixtures.mjs`
 * from the repo root; it reads `test/fixtures/example.heic`, assembles the
 * ZIPs with node:zlib's `deflateRawSync` (the walker's `DecompressionStream('deflate-raw')`
 * reads exactly this format), and writes the binaries. The fixtures are the
 * committed baseline; a real `.livp` is an optional future regression
 * add-on, never a dependency.
 *
 * The MOV mirrors the REAL Apple Live Photo shape verified against
 * ExifTool's ProcessMOV/WriteKeys and the forum14874 real-sample dump:
 * `meta` nested inside `moov`; `keys` = `[version/flags][count]` then
 * `[len]['mdta'][name]` entries; keyed `ilst` items = `[size][key index u32
 * AS the type field][data atom]` (no `'----'`, no in-content index).
 */
import { deflateRawSync } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const still = new Uint8Array(readFileSync(join(here, 'example.heic')));

const u16 = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff]);
const u32 = (v) => new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
// QuickTime/ISO-BMFF atom fields are big-endian (network byte order); the ZIP
// writers above are little-endian. The walker reads every QT integer
// big-endian (u32be in src/livp-walker.ts) — the MOV writers below must
// match or the fixture would pin the wrong shape again.
const u16be = (v) => new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
const u32be = (v) =>
  new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
const ascii = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const atom = (type, payload) => concat(u32be(8 + payload.length), ascii(type), payload);

/**
 * Minimal well-formed ZIP: local headers + central directory + EOCD.
 * `entries`: [{ name, data, deflate? }].
 */
function buildZip(entries) {
  const locals = [];
  const cds = [];
  let offset = 0;
  for (const entry of entries) {
    const compressed = entry.deflate ? deflateRawSync(entry.data, { level: 9 }) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const nameBytes = ascii(entry.name);
    locals.push(
      concat(
        u32(0x04034b50),
        u16(20),
        u16(0),
        u16(method),
        u16(0),
        u16(0),
        u32(0),
        u32(compressed.length),
        u32(entry.data.length),
        u16(nameBytes.length),
        u16(0),
        nameBytes,
        compressed
      )
    );
    cds.push(
      concat(
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(method),
        u16(0),
        u16(0),
        u32(0),
        u32(compressed.length),
        u32(entry.data.length),
        u16(nameBytes.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        nameBytes
      )
    );
    offset += 30 + nameBytes.length + compressed.length;
  }
  const cd = concat(...cds);
  const eocd = concat(
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(cd.length),
    u32(offset),
    u16(0)
  );
  return concat(...locals, cd, eocd);
}

/** Minimal MOV carrying the ContentIdentifier key — the real Apple shape:
 *  `meta` nested inside `moov`, keyed ilst items with the index as type. */
function buildMov(contentIdentifier) {
  const ftyp = atom('ftyp', concat(ascii('qt  '), u32be(0), ascii('qt  ')));
  const nameBytes = ascii('com.apple.quicktime.content.identifier');
  const keys = atom('keys', concat(u32be(0), u32be(1), u32be(8 + nameBytes.length), ascii('mdta'), nameBytes));
  const valueBytes = ascii(contentIdentifier);
  const data = atom('data', concat(u32be(1), u16be(0), u16be(0), valueBytes));
  const item = concat(u32be(8 + data.length), u32be(1), data);
  const ilst = atom('ilst', item);
  const hdlr = atom('hdlr', concat(u32be(0), ascii('mdta'), new Uint8Array(8)));
  const meta = atom('meta', concat(u32be(0), hdlr, keys, ilst));
  return concat(ftyp, atom('moov', meta));
}

// The pairing UUID is fixed so the committed fixture is reproducible; the
// integration test pins this exact value.
const CONTENT_IDENTIFIER = 'E3B1C6F2-4A5D-11EE-9C49-001CF3A2B1C3';

const fixtures = {
  'livp-stored.livp': buildZip([{ name: 'image.HEIC', data: still }]),
  'livp-deflate.livp': buildZip([{ name: 'image.heic', data: still, deflate: true }]),
  'livp-contentid.livp': buildZip([
    { name: 'image.heic', data: still },
    { name: 'movie.mov', data: buildMov(CONTENT_IDENTIFIER) },
  ]),
};

for (const [name, bytes] of Object.entries(fixtures)) {
  writeFileSync(join(here, name), bytes);
  console.log(`wrote test/fixtures/${name} (${bytes.length} bytes)`);
}
console.log(`content identifier pinned in livp-contentid.livp: ${CONTENT_IDENTIFIER}`);
