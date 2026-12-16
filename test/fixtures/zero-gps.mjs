/**
 * Neutralizes the GPS IFD of a real-camera HEIC **in place** before the file
 * enters `test/fixtures/` as a public-repo fixture.
 *
 * The neutralization: overwrite the value bytes of every GPS IFD entry with
 * zeros and change nothing else — same file length, same container structure,
 * same `iloc` offsets, so the bytes stay byte-for-byte authentic for every
 * decode except the coordinates themselves (they read as Null Island).
 * Removing the IFD instead would shift the Exif item length and invalidate
 * the container offsets.
 *
 * Usage: `node test/fixtures/zero-gps.mjs <file.heic>`
 *
 * Exits non-zero without touching the file if the container is not shaped as
 * expected (no `Exif\0\0` + TIFF signature, no IFD0, no GPS pointer) — this
 * is a provenance tool for committed fixtures, not a general EXIF library,
 * so it fails loudly rather than guessing. Run `npm run wasm-golden`'s suite
 * (`npm test`) afterwards: the pinned `rgbaSha256` is the durable proof that
 * the surgery did not move a pixel.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const SHA256 = (buf) => createHash('sha256').update(buf).digest('hex');

const target = process.argv[2];
if (!target) {
  console.error('usage: node test/fixtures/zero-gps.mjs <file.heic>');
  process.exit(1);
}
const bytes = Buffer.from(readFileSync(target));
const before = SHA256(bytes);

// The Exif item payload starts with the ASCII prefix `Exif\0\0` followed
// directly by the TIFF header (`II*\0` / `MM\0*`); scanning for that two-part
// signature is how the payload is located without a full `iloc` walk.
const EXIF_PREFIX = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
let payloadStart = -1;
for (let i = bytes.indexOf(EXIF_PREFIX); i >= 0; i = bytes.indexOf(EXIF_PREFIX, i + 1)) {
  const le = bytes[i + 6] === 0x49 && bytes[i + 7] === 0x49;
  const be = bytes[i + 6] === 0x4d && bytes[i + 7] === 0x4d;
  const magicOk = le ? bytes[i + 8] === 0x2a && bytes[i + 9] === 0x00 : bytes[i + 8] === 0x00 && bytes[i + 9] === 0x2a;
  if (le || be) {
    if (!magicOk) {
      console.error('Exif prefix found but TIFF magic is malformed.');
      process.exit(1);
    }
    payloadStart = i;
    break;
  }
}
if (payloadStart < 0) {
  console.error('No `Exif\\0\\0` + TIFF payload found — refusing to touch this file.');
  process.exit(1);
}
const tiff = payloadStart + 6;
const le = bytes[tiff] === 0x49;
const u16 = (o) => (le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1]);
const u32 = (o) =>
  le
    ? (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0
    : ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;

const TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
const ifd0 = tiff + u32(tiff + 4);
const ifd0Count = u16(ifd0);
if (ifd0 < tiff || ifd0Count === 0 || ifd0Count > 64) {
  console.error('IFD0 does not parse — refusing to touch this file.');
  process.exit(1);
}
let gpsPtr = -1;
for (let i = 0; i < ifd0Count; i++) {
  const base = ifd0 + 2 + i * 12;
  if (u16(base) === 34853) {
    gpsPtr = tiff + u32(base + 8);
    break;
  }
}
if (gpsPtr < 0) {
  console.log('No GPS IFD — nothing to do.');
  process.exit(0);
}

const gpsCount = u16(gpsPtr);
if (gpsCount === 0 || gpsCount > 64) {
  console.error('GPS IFD entry count is implausible — refusing to touch this file.');
  process.exit(1);
}
const touched = [];
const zero = (offset, length) => {
  if (offset < payloadStart || offset + length > bytes.length) {
    console.error('A GPS value pointed outside the payload — refusing to touch this file.');
    process.exit(1);
  }
  for (let o = offset; o < offset + length; o++) {
    if (bytes[o] !== 0) {
      touched.push(o);
      bytes[o] = 0;
    }
  }
};
for (let i = 0; i < gpsCount; i++) {
  const base = gpsPtr + 2 + i * 12;
  const type = u16(base + 2);
  const count = u32(base + 4);
  const size = (TYPE_SIZES[type] ?? 1) * count;
  if (!Number.isFinite(size) || size < 0 || size > bytes.length) {
    console.error('A GPS entry size is implausible — refusing to touch this file.');
    process.exit(1);
  }
  if (size <= 4) {
    zero(base + 8, size);
  } else {
    zero(tiff + u32(base + 8), size);
  }
}

if (touched.length === 0) {
  console.log('GPS IFD already neutralized.');
  process.exit(0);
}
writeFileSync(target, bytes);
console.log(`Zeroed ${touched.length} byte(s) in the GPS IFD (offsets ${Math.min(...touched)}..${Math.max(...touched)}).`);
console.log(`size unchanged: ${bytes.length} bytes`);
console.log(`sha256 before: ${before}`);
console.log(`sha256 after:  ${SHA256(bytes)}`);
