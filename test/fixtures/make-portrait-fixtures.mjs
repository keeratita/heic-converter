/**
 * One-shot generator for the committed synthetic Portrait fixture
 * (`test/fixtures/portrait-depth.heic`).
 *
 * Run with `node test/fixtures/make-portrait-fixtures.mjs` from the repo root.
 * Requires the host `heif-enc` (libheif 1.23.x, as with `multi-image.heic`).
 * The fixture is synthetic and privacy-free: a 128x128 RGB primary, a 64x64
 * 8-bit monochrome depth aux item (`urn:mpeg:hevc:2015:auxid:2`), and a hidden
 * `mime` XMP item linked to the depth item carrying Apple's `apdi` disparity
 * scale (`FloatMinValue 0.348389`, `FloatMaxValue 0.655762`) plus a
 * `depthBlurEffect:SimulatedAperture` of 2.8.
 *
 * The depth HEVC bitstream is produced by `heif-enc` from a grayscale PNG and
 * spliced into the primary container by this script: libheif's encoder cannot
 * write auxiliary images itself. Boxes are assembled explicitly (ftyp, meta
 * with pitm/iloc/iinf/iref/iprp, mdat) rather than by patching offsets in
 * place, so the generator is reproducible and auditable.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, 'portrait-depth.heic');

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
    .filter((p) => ['hvcC', 'colr', 'ispe', 'pixi'].includes(p.type))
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

const tmp = mkdtempSync(join(tmpdir(), 'portrait-fixture-'));
try {
  const primaryPng = join(tmp, 'primary.png');
  const depthPng = join(tmp, 'depth.png');
  const primaryHeic = join(tmp, 'primary.heic');
  const depthHeic = join(tmp, 'depth.heic');

  // RGB primary: four colored quadrants with a high-frequency stripe pattern
  // so the primary is unambiguously color (4:2:0) and non-flat.
  writeFileSync(
    primaryPng,
    png(128, 128, 2, (x, y) => {
      const qx = x < 64 ? 0 : 1;
      const qy = y < 64 ? 0 : 1;
      const stripe = (x + y) & 16 ? 230 : 25;
      const base = qx === qy ? [220, 80, 40] : [40, 150, 220];
      return base.map((v) => Math.round((v + stripe) / 2));
    })
  );
  // 8-bit grayscale depth: top (far, disparity 0) to bottom (near, 255).
  writeFileSync(depthPng, png(64, 64, 0, (_x, y) => Math.round((y / 63) * 255)));

  execFileSync('heif-enc', ['-q', '50', primaryPng, '-o', primaryHeic], { stdio: 'ignore' });
  execFileSync('heif-enc', ['-q', '50', depthPng, '-o', depthHeic], { stdio: 'ignore' });

  const primary = sourceParts(primaryHeic);
  const depth = sourceParts(depthHeic);

  const xmp = Buffer.from(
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

  // Properties: primary [hvcC, colr, ispe, pixi], depth
  // [hvcC, colr, ispe, pixi, auxC(SEI depth_representation_info)]. The SEI
  // bytes encode uniform disparity with d-min 0.348389 / d-max 0.655762.
  const sei = Buffer.from(
    '000000110000000d4e01b109351d7b2600f3d3f020',
    'hex'
  );
  const auxC = fullBox(
    'auxC',
    0,
    0,
    Buffer.concat([Buffer.from('urn:mpeg:hevc:2015:auxid:2\0', 'ascii'), sei])
  );
  const props = [...primary.props, ...depth.props, auxC];
  const propIndex = (from, count, type) => {
    for (let i = from; i < from + count; i++) {
      if (props[i].toString('ascii', 4, 8) === type) return i + 1;
    }
    throw new Error(`missing property ${type}`);
  };
  const pIdx = ['hvcC', 'colr', 'ispe', 'pixi'].map((t) => propIndex(0, primary.props.length, t));
  const dIdx = ['hvcC', 'colr', 'ispe', 'pixi'].map((t) =>
    propIndex(primary.props.length, depth.props.length, t)
  );
  const auxIdx = props.length; // 1-based index of auxC
  const ipco = box('ipco', Buffer.concat(props));
  const assoc = (id, entries) =>
    Buffer.concat([
      BE.u16(id),
      Buffer.from([entries.length]),
      Buffer.from(entries.map(([idx, essential]) => idx | (essential ? 0x80 : 0))),
    ]);
  const ipma = fullBox(
    'ipma',
    0,
    0,
    Buffer.concat([
      BE.u32(2),
      assoc(1, [
        [pIdx[0], true],
        [pIdx[1], false],
        [pIdx[2], false],
        [pIdx[3], false],
      ]),
      assoc(2, [
        [dIdx[0], true],
        [dIdx[1], false],
        [dIdx[2], false],
        [dIdx[3], false],
        [auxIdx, true],
      ]),
    ])
  );
  const iprp = box('iprp', Buffer.concat([ipco, ipma]));

  const pitm = fullBox('pitm', 0, 0, BE.u16(1));

  const infeItem = (src, id, flags) => {
    const b = Buffer.from(src);
    b.writeUInt16BE(id, 12); // box 8 + fullbox 4 + item_ID u16 at 12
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
  const iinf = fullBox(
    'iinf',
    0,
    0,
    Buffer.concat([BE.u16(3), infePrimary, infeDepth, infeXmp])
  );

  const refEntry = (type, from, to) =>
    Buffer.concat([BE.u32(12 + 2 * to.length), BE.ident(type), BE.u16(from), BE.u16(to.length), ...to.map(BE.u16)]);
  const iref = fullBox(
    'iref',
    0,
    0,
    Buffer.concat([refEntry('auxl', 2, [1]), refEntry('cdsc', 3, [2])])
  );

  const buildIloc = (offsets) => {
    const items = [1, 2, 3].map((id, i) => {
      const len = [primary.payload.length, depth.payload.length, xmp.length][i];
      return Buffer.concat([
        BE.u16(id),
        BE.u16(0), // data_reference_index
        BE.u32(offsets[i]), // base_offset (4-byte base_offset_size)
        BE.u16(1), // extent_count
        BE.u32(0), // extent_offset
        BE.u32(len), // extent_length
      ]);
    });
    return fullBox('iloc', 0, 0, Buffer.concat([Buffer.from([0x44, 0x40]), BE.u16(3), ...items]));
  };
  const buildMeta = (offsets) =>
    fullBox(
      'meta',
      0,
      0,
      Buffer.concat([primary.hdlr, pitm, buildIloc(offsets), iinf, iref, iprp])
    );

  const ftyp = box('ftyp', Buffer.concat([BE.ident('heic'), BE.u32(0), BE.ident('mif1heicmiaf')]));
  const metaProbe = buildMeta([0, 0, 0]);
  const payloadStart = ftyp.length + metaProbe.length + 8;
  const offsets = [payloadStart, payloadStart + primary.payload.length, payloadStart + primary.payload.length + depth.payload.length];
  const meta = buildMeta(offsets);
  if (meta.length !== metaProbe.length) throw new Error('meta size drifted');
  const mdat = box('mdat', Buffer.concat([primary.payload, depth.payload, xmp]));
  const out = Buffer.concat([ftyp, meta, mdat]);
  writeFileSync(outPath, out);
  console.log(`wrote ${outPath} (${out.length} bytes)`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
