/**
 * One-shot generator for the committed synthetic Portrait fixtures:
 *
 * - `portrait-depth.heic` — 128x128 RGB primary + 64x64 8-bit monochrome
 *   depth aux item (`urn:mpeg:hevc:2015:auxid:2`) + hidden `mime` XMP item
 *   linked to the depth item (`apdi` disparity scale, SimulatedAperture 2.8).
 * - `portrait-depth-exif6.heic` — 128x96 stored primary with an EXIF item
 *   (Orientation 6, Make/Model) + 64x48 depth aux; exercises EXIF-only
 *   orientation and EXIF composition with portrait blur.
 * - `portrait-depth-irot90.heic` — 128x96 stored primary and 64x48 depth item
 *   both associated with one `irot` (90° CCW) property; exercises container
 *   rotation alignment (decoded primary 96x128, depth 48x64).
 * - `portrait-depth-imir.heic` — 128x96 primary and 64x48 depth item both
 *   associated with one vertical `imir` property; exercises mirror alignment.
 * - `portrait-depth-matte.heic` — 128x128 primary + 64x64 depth aux + 64x64
 *   Apple portrait effects matte (`urn:com:apple:photo:2018:aux:portraiteffectsmatte`,
 *   left half foreground 255 / right half background 0).
 *
 * Run with `node test/fixtures/make-portrait-fixtures.mjs` from the repo root.
 * Requires the host `heif-enc` (libheif 1.23.x, as with `multi-image.heic`).
 * Every fixture is synthetic and privacy-free: the depth HEVC bitstream is
 * produced by `heif-enc` from a grayscale PNG and spliced into the primary
 * container by this script: libheif's encoder cannot write auxiliary images
 * itself. Boxes are assembled explicitly (ftyp, meta with pitm/iloc/iinf/iref/
 * iprp, mdat) rather than by patching offsets in place, so the generator is
 * reproducible and auditable.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));

// --- minimal PNG writer (8-bit RGB or grayscale) -------------------------
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1);
  crcTable[n] = c >>> 0;
}
const crc32 = (bytes) => {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
};
function png(width, height, colorType, pixelAt) {
  const channels = colorType === 2 ? 3 : 1;
  const rowBytes = 1 + width * channels;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const px = pixelAt(x, y);
      const off = y * rowBytes + 1 + x * channels;
      if (channels === 3) {
        raw[off] = px[0];
        raw[off + 1] = px[1];
        raw[off + 2] = px[2];
      } else {
        raw[off] = px;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- tiny ISO-BMFF helpers ------------------------------------------------
const BE = {
  u16: (v) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(v);
    return b;
  },
  u32: (v) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(v);
    return b;
  },
  ident: (s) => Buffer.from(s, 'ascii'),
};
const box = (type, payload) => Buffer.concat([BE.u32(8 + payload.length), BE.ident(type), payload]);
const fullBox = (type, version, flags, payload) =>
  box(type, Buffer.concat([Buffer.from([version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]), payload]));

function parseBoxes(bytes, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    const size = bytes.readUInt32BE(off);
    const type = bytes.toString('ascii', off + 4, off + 8);
    if (size < 8 || off + size > end) throw new Error(`bad box ${type} at ${off}`);
    out.push({ off, size, type, content: off + 8, end: off + size });
    off += size;
  }
  return out;
}

function findMetaChild(bytes, meta, type) {
  return parseBoxes(bytes, meta.content + 4, meta.end).find((b) => b.type === type);
}

function sourceParts(file) {
  const bytes = readFileSync(file);
  const top = parseBoxes(bytes, 0, bytes.length);
  const meta = top.find((b) => b.type === 'meta');
  const mdat = top.find((b) => b.type === 'mdat');
  if (!meta || !mdat) throw new Error(`${file}: missing meta/mdat`);
  const hdlr = findMetaChild(bytes, meta, 'hdlr');
  const iprp = findMetaChild(bytes, meta, 'iprp');
  const ipco = parseBoxes(bytes, iprp.content, iprp.end).find((b) => b.type === 'ipco');
  const props = parseBoxes(bytes, ipco.content, ipco.end)
    .filter((p) => ['hvcC', 'colr', 'ispe', 'clap', 'pixi'].includes(p.type))
    .map((p) => bytes.subarray(p.off, p.end));
  const iinf = findMetaChild(bytes, meta, 'iinf');
  // The source is a single-item file; its infe carries the hvc1 item shape.
  const infeBox = parseBoxes(bytes, iinf.content + 4 + 2, iinf.end).find((b) => b.type === 'infe');
  return {
    bytes,
    hdlr: bytes.subarray(hdlr.off, hdlr.end),
    props,
    infe: bytes.subarray(infeBox.off, infeBox.end),
    payload: bytes.subarray(mdat.content, mdat.end),
  };
}

const XMP = Buffer.from(
  `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:apdi="http://ns.apple.com/pixeldatainfo/1.0/"
    xmlns:depthData="http://ns.apple.com/depthData/1.0/"
    xmlns:depthBlurEffect="http://ns.apple.com/depthBlurEffect/1.0/">
   <apdi:AuxiliaryImageType>disparity</apdi:AuxiliaryImageType>
   <apdi:NativeFormat>1751411059</apdi:NativeFormat>
   <apdi:IntMinValue>0</apdi:IntMinValue>
   <apdi:StoredFormat>1278226488</apdi:StoredFormat>
   <apdi:FloatMinValue>0.348389</apdi:FloatMinValue>
   <apdi:FloatMaxValue>0.655762</apdi:FloatMaxValue>
   <apdi:IntMaxValue>255</apdi:IntMaxValue>
   <depthData:Filtered>True</depthData:Filtered>
   <depthData:Accuracy>relative</depthData:Accuracy>
   <depthData:Quality>high</depthData:Quality>
   <depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`,
  'utf8'
);

// SEI bytes encode uniform disparity with d-min 0.348389 / d-max 0.655762.
const SEI = Buffer.from('000000110000000d4e01b109351d7b2600f3d3f020', 'hex');

// HEIF Exif item payload: [BE offset to TIFF][Exif\0\0][TIFF]. Little-endian
// TIFF IFD0 with Orientation, Make, and Model; used to exercise EXIF-only
// orientation and metadata composition.
function exifPayload(orientation, make, model) {
  const makeB = Buffer.from(`${make}\0`, 'ascii');
  const modelB = Buffer.from(`${model}\0`, 'ascii');
  const entryCount = 3;
  const ifdSize = 2 + entryCount * 12 + 4;
  const dataStart = 8 + ifdSize;
  const LE = {
    u16: (v) => {
      const b = Buffer.alloc(2);
      b.writeUInt16LE(v);
      return b;
    },
    u32: (v) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(v);
      return b;
    },
  };
  const entry = (tag, type, count, value) =>
    Buffer.concat([LE.u16(tag), LE.u16(type), LE.u32(count), value]);
  const inlineShort = (v) => Buffer.from([v & 0xff, (v >>> 8) & 0xff, 0, 0]);
  const tiff = Buffer.concat([
    Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]),
    LE.u16(entryCount),
    entry(0x010f, 2, makeB.length, LE.u32(dataStart)),
    entry(0x0110, 2, modelB.length, LE.u32(dataStart + makeB.length)),
    entry(0x0112, 3, 1, inlineShort(orientation)),
    LE.u32(0),
    makeB,
    modelB,
  ]);
  return Buffer.concat([BE.u32(6), Buffer.from('Exif\0\0', 'ascii'), tiff]);
}

const tmp = mkdtempSync(join(tmpdir(), 'portrait-fixture-'));
try {
  let seq = 0;
  function buildFixture({
    outPath,
    primaryWidth,
    primaryHeight,
    depthWidth,
    depthHeight,
    transform,
    exif,
    matte,
  }) {
    const id = seq++;
    const primaryPng = join(tmp, `${id}-primary.png`);
    const depthPng = join(tmp, `${id}-depth.png`);
    const mattePng = join(tmp, `${id}-matte.png`);
    const primaryHeic = join(tmp, `${id}-primary.heic`);
    const depthHeic = join(tmp, `${id}-depth.heic`);
    const matteHeic = join(tmp, `${id}-matte.heic`);

    // RGB primary: four colored quadrants with a high-frequency stripe
    // pattern so the primary is unambiguously color (4:2:0) and non-flat.
    writeFileSync(
      primaryPng,
      png(primaryWidth, primaryHeight, 2, (x, y) => {
        const qx = x < primaryWidth / 2 ? 0 : 1;
        const qy = y < primaryHeight / 2 ? 0 : 1;
        const stripe = (x + y) & 16 ? 230 : 25;
        const base = qx === qy ? [220, 80, 40] : [40, 150, 220];
        return base.map((v) => Math.round((v + stripe) / 2));
      })
    );
    // 8-bit grayscale depth: top (far, disparity 0) to bottom (near, 255).
    writeFileSync(
      depthPng,
      png(depthWidth, depthHeight, 0, (_x, y) =>
        Math.round((y / (depthHeight - 1)) * 255)
      )
    );

    execFileSync('heif-enc', ['-q', '50', primaryPng, '-o', primaryHeic], { stdio: 'ignore' });
    execFileSync('heif-enc', ['-q', '50', depthPng, '-o', depthHeic], { stdio: 'ignore' });

    const primary = sourceParts(primaryHeic);
    const depth = sourceParts(depthHeic);
    let mattePart = null;
    if (matte) {
      // Apple portrait effects matte polarity: 255 = foreground (sharp), 0 = background.
      writeFileSync(
        mattePng,
        png(matte.width, matte.height, 0, (x) => (x < matte.width / 2 ? 255 : 0))
      );
      execFileSync('heif-enc', ['-q', '90', mattePng, '-o', matteHeic], { stdio: 'ignore' });
      mattePart = sourceParts(matteHeic);
    }
    const xmp = XMP;
    const exifBytes = exif ? exifPayload(exif.orientation, exif.make, exif.model) : null;

    const auxC = fullBox(
      'auxC',
      0,
      0,
      Buffer.concat([Buffer.from('urn:mpeg:hevc:2015:auxid:2\0', 'ascii'), SEI])
    );
    const matteAuxC = mattePart
      ? fullBox(
          'auxC',
          0,
          0,
          Buffer.from('urn:com:apple:photo:2018:aux:portraiteffectsmatte\0', 'ascii')
        )
      : null;
    const props = [
      ...primary.props,
      ...depth.props,
      auxC,
      ...(mattePart ? [...mattePart.props, matteAuxC] : []),
    ];
    const sharedAssoc = [];
    if (transform) {
      const payload = transform.type === 'irot' ? Buffer.from([transform.rotationCCW / 90]) : Buffer.from([transform.axis]);
      props.push(box(transform.type, payload));
      sharedAssoc.push([props.length, true]);
    }
    const pIdx = primary.props.map((prop, i) => [i + 1, prop.toString('ascii', 4, 8) === 'hvcC']);
    const dIdx = depth.props.map((prop, i) => [
      primary.props.length + i + 1,
      prop.toString('ascii', 4, 8) === 'hvcC',
    ]);
    const auxIdx = primary.props.length + depth.props.length + 1; // 1-based auxC index
    const mBase = auxIdx;
    const mIdx = mattePart
      ? mattePart.props.map((prop, i) => [
          mBase + i + 1,
          prop.toString('ascii', 4, 8) === 'hvcC',
        ])
      : [];
    const matteAuxIdx = mattePart ? mBase + mattePart.props.length + 1 : 0;
    const ipco = box('ipco', Buffer.concat(props));
    const assoc = (id2, entries) =>
      Buffer.concat([
        BE.u16(id2),
        Buffer.from([entries.length]),
        Buffer.from(entries.map(([idx, essential]) => idx | (essential ? 0x80 : 0))),
      ]);
    const ipmaEntries = [
      assoc(1, [...pIdx, ...sharedAssoc]),
      assoc(2, [...dIdx, [auxIdx, true], ...sharedAssoc]),
      ...(mattePart ? [assoc(5, [...mIdx, [matteAuxIdx, true], ...sharedAssoc])] : []),
    ];
    const ipma = fullBox('ipma', 0, 0, Buffer.concat([BE.u32(ipmaEntries.length), ...ipmaEntries]));
    const iprp = box('iprp', Buffer.concat([ipco, ipma]));

    const pitm = fullBox('pitm', 0, 0, BE.u16(1));

    const infeItem = (src, itemId, flags) => {
      const b = Buffer.from(src);
      b.writeUInt16BE(itemId, 12); // box 8 + fullbox 4 + item_ID u16 at 12
      b[11] = flags & 0xff; // version 2 stays at byte 8; hidden = bit 0 of flags
      return b;
    };
    const infePrimary = infeItem(primary.infe, 1, 0);
    const infeDepth = infeItem(depth.infe, 2, 1);
    const mimeName = Buffer.from('application/rdf+xml\0', 'ascii');
    const infeXmp = box(
      'infe',
      Buffer.concat([
        Buffer.from([2, 0, 0, 1]),
        BE.u16(3),
        BE.u16(0),
        BE.ident('mime'),
        Buffer.from([0]),
        mimeName,
      ])
    );
    const infeExif = exifBytes
      ? box(
          'infe',
          Buffer.concat([
            Buffer.from([2, 0, 0, 1]),
            BE.u16(4),
            BE.u16(0),
            BE.ident('Exif'),
            Buffer.from([0]),
          ])
        )
      : null;
    const infeMatte = mattePart ? infeItem(mattePart.infe, 5, 1) : null;
    const infeList = [
      infePrimary,
      infeDepth,
      infeXmp,
      ...(infeExif ? [infeExif] : []),
      ...(infeMatte ? [infeMatte] : []),
    ];
    const iinf = fullBox('iinf', 0, 0, Buffer.concat([BE.u16(infeList.length), ...infeList]));

    const refEntry = (type, from, to) =>
      Buffer.concat([BE.u32(12 + 2 * to.length), BE.ident(type), BE.u16(from), BE.u16(to.length), ...to.map(BE.u16)]);
    const iref = fullBox(
      'iref',
      0,
      0,
      Buffer.concat([
        refEntry('auxl', 2, [1]),
        refEntry('cdsc', 3, [2]),
        ...(exifBytes ? [refEntry('cdsc', 4, [1])] : []),
        ...(mattePart ? [refEntry('auxl', 5, [1])] : []),
      ])
    );

    const itemsWithPayloads = [
      [1, primary.payload],
      [2, depth.payload],
      [3, xmp],
      ...(exifBytes ? [[4, exifBytes]] : []),
      ...(mattePart ? [[5, mattePart.payload]] : []),
    ];
    const payloads = itemsWithPayloads.map(([, p]) => p);
    const buildIloc = (offsets) => {
      const items = itemsWithPayloads.map(([itemId, payload], i) =>
        Buffer.concat([
          BE.u16(itemId),
          BE.u16(0), // data_reference_index
          BE.u32(offsets[i]), // base_offset (4-byte base_offset_size)
          BE.u16(1), // extent_count
          BE.u32(0), // extent_offset
          BE.u32(payload.length), // extent_length
        ])
      );
      return fullBox('iloc', 0, 0, Buffer.concat([Buffer.from([0x44, 0x40]), BE.u16(items.length), ...items]));
    };
    const buildMeta = (offsets) =>
      fullBox(
        'meta',
        0,
        0,
        Buffer.concat([primary.hdlr, pitm, buildIloc(offsets), iinf, iref, iprp])
      );

    const ftyp = box('ftyp', Buffer.concat([BE.ident('heic'), BE.u32(0), BE.ident('mif1heicmiaf')]));
    const metaProbe = buildMeta(payloads.map(() => 0));
    const payloadStart = ftyp.length + metaProbe.length + 8;
    const offsets = [];
    let cursor = payloadStart;
    for (const payload of payloads) {
      offsets.push(cursor);
      cursor += payload.length;
    }
    const meta = buildMeta(offsets);
    if (meta.length !== metaProbe.length) throw new Error('meta size drifted');
    const mdat = box('mdat', Buffer.concat(payloads));
    const out = Buffer.concat([ftyp, meta, mdat]);
    writeFileSync(outPath, out);
    console.log(`wrote ${outPath} (${out.length} bytes)`);
  }

  buildFixture({
    outPath: join(here, 'portrait-depth.heic'),
    primaryWidth: 128,
    primaryHeight: 128,
    depthWidth: 64,
    depthHeight: 64,
  });
  buildFixture({
    outPath: join(here, 'portrait-depth-exif6.heic'),
    primaryWidth: 128,
    primaryHeight: 96,
    depthWidth: 64,
    depthHeight: 48,
    exif: { orientation: 6, make: 'Synthetic', model: 'PortraitFixture' },
  });
  buildFixture({
    outPath: join(here, 'portrait-depth-irot90.heic'),
    primaryWidth: 128,
    primaryHeight: 96,
    depthWidth: 64,
    depthHeight: 48,
    transform: { type: 'irot', rotationCCW: 90 },
  });
  buildFixture({
    outPath: join(here, 'portrait-depth-imir.heic'),
    primaryWidth: 128,
    primaryHeight: 96,
    depthWidth: 64,
    depthHeight: 48,
    transform: { type: 'imir', axis: 0 }, // vertical mirror
  });
  buildFixture({
    outPath: join(here, 'portrait-depth-matte.heic'),
    primaryWidth: 128,
    primaryHeight: 128,
    depthWidth: 64,
    depthHeight: 64,
    matte: { width: 64, height: 64 },
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
