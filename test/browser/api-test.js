import {
  convertHeic,
  convertMany,
  convertHeicInWorker,
  convertManyInWorker,
  getHeicInfo,
  decodeHeicDepth,
} from '/dist/index.mjs';

const results = {};
const cspViolations = [];
document.addEventListener('securitypolicyviolation', (event) => {
  cspViolations.push(`${event.violatedDirective}: ${event.blockedURI}`);
});

async function fetchFixture(name) {
  const res = await fetch(`/test/fixtures/${name}`);
  return res.blob();
}

async function loadImageSize(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('image failed to load'));
      img.src = url;
    });
    return { width: img.naturalWidth, height: img.naturalHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function runResizeTest() {
  const blob = await fetchFixture('example.heic');
  const out = await convertHeic(blob, { to: 'png', maxWidth: 100 });
  results.resize = await loadImageSize(out);
}

async function runBatchTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  const outs = await convertMany([blob, blob], { to: 'png', concurrency: 2 });
  results.batch = outs.length;
}

async function runWorkerTest() {
  const blob = await fetchFixture('example.heic');
  const out = await convertHeicInWorker(blob, {
    workerUrl: new URL('./worker.js', import.meta.url),
    workerType: 'module',
    to: 'png',
  });
  results.worker = out.size > 0;
}

// The checks below cover the 0.5.0 feature set.

async function runAvifTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  try {
    const out = await convertHeic(blob, { to: 'avif' });
    if (out.type !== 'image/avif') {
      throw new Error(`avif output mistyped as ${out.type}`);
    }
    results.avif = 'supported';
  } catch (error) {
    if (error && error.code === 'format_unsupported') {
      // Graceful degradation (e.g. Safari): unsupported is an expected
      // alternative, not a failure.
      results.avif = 'unsupported';
    } else {
      throw error;
    }
  }
}

async function runOutputShapeTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  const dataUrl = await convertHeic(blob, { to: 'png', output: 'dataUrl' });
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) {
    throw new Error(`dataUrl output malformed: ${String(dataUrl).slice(0, 40)}`);
  }
  const buffer = await convertHeic(blob, { to: 'png', output: 'arrayBuffer' });
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
    throw new Error('arrayBuffer output empty');
  }
  results.outputShapes = true;
}

async function runContinueOnErrorTest() {
  const good = await fetchFixture('colors-with-alpha.heic');
  const corrupt = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const outs = await convertMany([good, corrupt, good], {
    to: 'png',
    continueOnError: true,
    concurrency: 3,
  });
  if (outs.length !== 3) {
    throw new Error(`continueOnError: expected 3 entries, got ${outs.length}`);
  }
  const okFlags = outs.map((entry) => entry.ok);
  if (!(outs[0].ok && outs[2].ok) || outs[1].ok !== false || outs[1].index !== 1) {
    throw new Error(`continueOnError: wrong ok pattern ${JSON.stringify(okFlags)}`);
  }
  if (!outs[1].error || !('code' in outs[1].error)) {
    throw new Error('continueOnError: failure entry lacks a coded error');
  }
  results.continueOnError = outs[1].error.code;
}

async function runAbortTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  const controller = new AbortController();
  controller.abort();
  try {
    await convertHeic(blob, { signal: controller.signal });
    throw new Error('aborted signal did not reject');
  } catch (error) {
    if (!error || error.code !== 'aborted') throw error;
  }
  results.abort = true;
}

async function runCropTest() {
  const blob = await fetchFixture('colors-with-alpha.heic'); // 64x64
  const out = await convertHeic(blob, { to: 'png', crop: { x: 8, y: 8, width: 40, height: 32 } });
  const size = await loadImageSize(out);
  if (size.width !== 40 || size.height !== 32) {
    throw new Error(`crop produced ${size.width}x${size.height}, expected 40x32`);
  }
  results.crop = size;
}

async function runPreserveExifTest() {
  const blob = await fetchFixture('exif-orientation-6.heic');
  const WITH = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
  const containsExifMarker = (bytes) =>
    bytes.some((_, i) => WITH.every((b, j) => bytes[i + j] === b));

  const kept = await convertHeic(blob, { to: 'jpeg', preserveExif: true });
  const keptBytes = new Uint8Array(await kept.arrayBuffer());
  if (keptBytes[0] !== 0xff || keptBytes[1] !== 0xd8) {
    throw new Error('preserveExif: output is not a JPEG');
  }
  if (!containsExifMarker(keptBytes)) {
    throw new Error('preserveExif: APP1 Exif segment missing');
  }

  // The fixture is EXIF-orientation-6 rendered upright: the injected tag
  // must read 1, not the source's 6 — otherwise EXIF-respecting consumers
  // would rotate the output a second time.
  const markerAt = keptBytes.findIndex((_, i) => WITH.every((b, j) => keptBytes[i + j] === b));
  const le = keptBytes[markerAt + 6] === 0x49;
  const u16 = (at) => (le ? keptBytes[at] | (keptBytes[at + 1] << 8) : (keptBytes[at] << 8) | keptBytes[at + 1]);
  const u32 = (at) =>
    le
      ? ((keptBytes[at + 3] << 24) | (keptBytes[at + 2] << 16) | (keptBytes[at + 1] << 8) | keptBytes[at]) >>> 0
      : ((keptBytes[at] << 24) | (keptBytes[at + 1] << 16) | (keptBytes[at + 2] << 8) | keptBytes[at + 3]) >>> 0;
  const ifd0 = markerAt + 6 + u32(markerAt + 10);
  const entryCount = u16(ifd0);
  let orientation;
  for (let i = 0; i < entryCount; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (u16(entry) === 0x0112) {
      orientation = le
        ? keptBytes[entry + 8] | (keptBytes[entry + 9] << 8)
        : (keptBytes[entry + 8] << 8) | keptBytes[entry + 9];
    }
  }
  if (orientation !== 1) {
    throw new Error(`preserveExif: injected orientation tag is ${orientation}, expected 1`);
  }

  const dropped = await convertHeic(blob, { to: 'jpeg' });
  const droppedBytes = new Uint8Array(await dropped.arrayBuffer());
  if (containsExifMarker(droppedBytes)) {
    throw new Error('preserveExif default leaked metadata');
  }
  results.preserveExif = true;
}

async function runWorkerBatchTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  const progress = [];
  const outs = await convertManyInWorker([blob, blob], {
    workerUrl: new URL('./worker.js', import.meta.url),
    workerType: 'module',
    to: 'webp',
    maxConcurrentWorkers: 2,
    onProgress: (index, percent) => progress.push([index, percent]),
  });
  if (outs.length !== 2 || !outs.every((b) => b.size > 0)) {
    throw new Error('worker batch: missing outputs');
  }
  if (!progress.some(([index, percent]) => index === 0 && percent === 100) ||
      !progress.some(([index, percent]) => index === 1 && percent === 100)) {
    throw new Error(`worker batch: per-item progress missing ${JSON.stringify(progress)}`);
  }
  results.workerBatch = true;
}

async function runWorkerReuseTest() {
  // Sequential items behind one slot must adopt the live worker, not boot
  // one per item — and the request-`id` protocol must survive real
  // park/adopt cycles. A unique `workerUrl` keeps earlier cases from
  // sharing this pool.
  const blob = await fetchFixture('colors-with-alpha.heic');
  const RealWorker = Worker;
  let booted = 0;
  window.Worker = function PooledWorkerCounter(url, options) {
    booted += 1;
    return new RealWorker(url, options);
  };
  try {
    const outs = await convertManyInWorker([blob, blob, blob], {
      workerUrl: new URL('./worker.js?reuse=1', import.meta.url),
      workerType: 'module',
      to: 'jpeg',
      maxConcurrentWorkers: 1,
    });
    if (outs.length !== 3 || !outs.every((b) => b.size > 0)) {
      throw new Error('worker reuse: missing outputs');
    }
  } finally {
    window.Worker = RealWorker;
  }
  if (booted !== 1) {
    throw new Error(`worker reuse: expected 1 worker boot for 3 sequential items, got ${booted}`);
  }
  results.workerReuse = booted;
}

async function runPooledBatchTest() {
  const blob = await fetchFixture('colors-with-alpha.heic');
  const outs = await convertMany([blob, blob, blob], {
    to: 'png',
    concurrency: 2,
    reuseDecoders: true,
  });
  if (outs.length !== 3 || !outs.every((b) => b.size > 0)) {
    throw new Error('pooled batch: missing outputs');
  }
  results.pooledBatch = true;
}

async function loadPixels(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('image failed to load'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function pixelDiff(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`pixel dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  let changed = 0;
  let total = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    let pixelChanged = false;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a.data[i + c] - b.data[i + c]);
      if (d !== 0) pixelChanged = true;
      total += d;
    }
    if (pixelChanged) changed++;
  }
  return { changed, total };
}

function regionTotalDiff(a, b, predicate) {
  let total = 0;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      if (!predicate(x, y)) continue;
      const o = (y * a.width + x) * 4;
      for (let c = 0; c < 3; c++) total += Math.abs(a.data[o + c] - b.data[o + c]);
    }
  }
  return total;
}

function jpegExifOrientation(bytes) {
  const marker = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
  const at = bytes.findIndex((_, i) => marker.every((b, j) => bytes[i + j] === b));
  if (at < 0) throw new Error('JPEG output is missing the APP1 Exif marker');
  const le = bytes[at + 6] === 0x49;
  const u16 = (o) => (le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1]);
  const u32 = (o) =>
    le
      ? ((bytes[o + 3] << 24) | (bytes[o + 2] << 16) | (bytes[o + 1] << 8) | bytes[o]) >>> 0
      : ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  const ifd0 = at + 6 + u32(at + 10);
  const count = u16(ifd0);
  for (let i = 0; i < count; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (u16(entry) === 0x0112) return u16(entry + 8);
  }
  throw new Error('JPEG output EXIF has no orientation tag');
}

async function runPortraitTest() {
  const portraitChunksBefore = performance
    .getEntriesByType('resource')
    .filter((entry) => /\/dist\/portrait-[^/]+\.mjs$/.test(entry.name)).length;
  const portraitBlob = await fetchFixture('portrait-depth.heic');
  const exampleBlob = await fetchFixture('example.heic');

  const info = await getHeicInfo(portraitBlob);
  if (
    !info ||
    info.hasDepth !== true ||
    info.depth?.width !== 64 ||
    info.depth?.height !== 64 ||
    info.depth?.bitDepth !== 8 ||
    info.depth?.floatMinValue !== 0.348389 ||
    info.depth?.floatMaxValue !== 0.655762 ||
    info.depth?.simulatedAperture !== 2.8
  ) {
    throw new Error(`portrait peek malformed: ${JSON.stringify(info?.depth)}`);
  }
  const plainInfo = await getHeicInfo(exampleBlob);
  if (plainInfo?.hasDepth !== false || plainInfo?.depth !== undefined) {
    throw new Error(`non-depth peek should report hasDepth false: ${JSON.stringify(plainInfo)}`);
  }

  const depth = await decodeHeicDepth(portraitBlob);
  if (
    !depth ||
    depth.width !== 64 ||
    depth.height !== 64 ||
    depth.bitDepth !== 8 ||
    depth.data.length !== 64 * 64 ||
    depth.representation !== 'uniform-disparity' ||
    depth.simulatedAperture !== 2.8 ||
    depth.scale?.storedFormat !== 'L008' ||
    depth.scale?.nativeFormat !== 'hdis'
  ) {
    throw new Error(`raw depth decode malformed: ${JSON.stringify(depth)}`);
  }
  if ((await decodeHeicDepth(exampleBlob)) !== null) {
    throw new Error('decodeHeicDepth should resolve null for a no-depth file');
  }

  // Default conversion unchanged: explicit libheif reference and the f/16
  // endpoint must both match the default (native-first falls back on Chromium).
  const reference = await loadPixels(
    await convertHeic(portraitBlob, { to: 'png', nativeDecode: false })
  );
  const dflt = await loadPixels(await convertHeic(portraitBlob, { to: 'png' }));
  if (reference.width !== 128 || reference.height !== 128) {
    throw new Error(`portrait primary output ${reference.width}x${reference.height}, expected 128x128`);
  }
  const defaultDiff = pixelDiff(reference, dflt);
  if (defaultDiff.total !== 0 || defaultDiff.changed !== 0) {
    throw new Error(`default conversion changed: ${defaultDiff.changed} pixels differ`);
  }
  const at16 = await loadPixels(
    await convertHeic(portraitBlob, { to: 'png', portrait: { aperture: 16 } })
  );
  const diff16 = pixelDiff(reference, at16);
  if (diff16.total !== 0 || diff16.changed !== 0) {
    throw new Error(`f/16 portrait must be the stored raster, but ${diff16.changed} pixels differ`);
  }

  const at2 = await loadPixels(
    await convertHeic(portraitBlob, { to: 'png', portrait: { aperture: 2 } })
  );
  const at14 = await loadPixels(
    await convertHeic(portraitBlob, { to: 'png', portrait: { aperture: 1.4 } })
  );
  const diff2 = pixelDiff(reference, at2);
  const diff14 = pixelDiff(reference, at14);
  if (diff2.total === 0 || diff2.changed === 0) {
    throw new Error('portrait aperture 2 did not change the raster');
  }
  if (diff14.total < diff2.total) {
    throw new Error(`stronger blur should not reduce difference: f/1.4 ${diff14.total} < f/2 ${diff2.total}`);
  }

  // EXIF-only orientation: stored 128x96 + orientation 6 => display 96x128.
  // Crop (display pixels) -> 64x32, maxWidth 40 -> 40x20; portrait blur and
  // EXIF injection compose with the transform; orientation tag normalizes 1.
  const exifBlob = await fetchFixture('portrait-depth-exif6.heic');
  const exifOut = await convertHeic(exifBlob, {
    to: 'jpeg',
    quality: 1,
    portrait: { aperture: 1.4 },
    preserveExif: true,
    crop: { x: 0, y: 0, width: 64, height: 32 },
    maxWidth: 40,
    background: '#000000',
  });
  const exifSize = await loadImageSize(exifOut);
  if (exifSize.width !== 40 || exifSize.height !== 20) {
    throw new Error(`EXIF portrait crop/resize dims: got ${exifSize.width}x${exifSize.height}, expected 40x20`);
  }
  const exifOutBytes = new Uint8Array(await exifOut.arrayBuffer());
  if (exifOutBytes[0] !== 0xff || exifOutBytes[1] !== 0xd8) {
    throw new Error('EXIF portrait output is not a JPEG');
  }
  if (jpegExifOrientation(exifOutBytes) !== 1) {
    throw new Error('EXIF portrait output did not normalize orientation to 1');
  }

  // Container irot 90: libheif rotates primary (96x128) and depth (48x64)
  // together; the rotated far band is the left side, so blur must change the
  // left columns far more than the near right columns.
  const irotBlob = await fetchFixture('portrait-depth-irot90.heic');
  const irotBase = await loadPixels(await convertHeic(irotBlob, { to: 'png', nativeDecode: false }));
  if (irotBase.width !== 96 || irotBase.height !== 128) {
    throw new Error(`irot portrait default dims: got ${irotBase.width}x${irotBase.height}, expected 96x128`);
  }
  const irot16 = await loadPixels(
    await convertHeic(irotBlob, { to: 'png', portrait: { aperture: 16 } })
  );
  const irot16Diff = pixelDiff(irotBase, irot16);
  if (irot16Diff.total !== 0) {
    throw new Error(`irot portrait f/16 changed the raster (${irot16Diff.total})`);
  }
  const irotBlur = await loadPixels(
    await convertHeic(irotBlob, { to: 'png', portrait: { aperture: 1.4 } })
  );
  const irotLeft = regionTotalDiff(irotBase, irotBlur, (x) => x < 24);
  const irotRight = regionTotalDiff(irotBase, irotBlur, (x) => x >= 72);
  if (!(irotLeft > 0 && irotLeft > irotRight * 2)) {
    throw new Error(`irot portrait blur misaligned: left ${irotLeft}, right ${irotRight}`);
  }

  // Vertical imir: both primary and depth flip; the far band is the bottom.
  const imirBlob = await fetchFixture('portrait-depth-imir.heic');
  const imirBase = await loadPixels(await convertHeic(imirBlob, { to: 'png', nativeDecode: false }));
  if (imirBase.width !== 128 || imirBase.height !== 96) {
    throw new Error(`imir portrait default dims: got ${imirBase.width}x${imirBase.height}, expected 128x96`);
  }
  const imirBlur = await loadPixels(
    await convertHeic(imirBlob, { to: 'png', portrait: { aperture: 1.4 } })
  );
  const imirTop = regionTotalDiff(imirBase, imirBlur, (_x, y) => y < 24);
  const imirBottom = regionTotalDiff(imirBase, imirBlur, (_x, y) => y >= 63);
  if (!(imirBottom > 0 && imirBottom > imirTop * 2)) {
    throw new Error(`imir portrait blur misaligned: top ${imirTop}, bottom ${imirBottom}`);
  }

  const noDepthError = await convertHeic(exampleBlob, {
    to: 'png',
    portrait: { aperture: 2 },
  }).then(
    () => null,
    (error) => error
  );
  if (!noDepthError || noDepthError.code !== 'no_depth') {
    throw new Error(`no-depth portrait should reject no_depth, got ${noDepthError && noDepthError.code}`);
  }
  const badOption = await convertHeic(portraitBlob, {
    to: 'png',
    portrait: { aperture: 0.5 },
  }).then(
    () => null,
    (error) => error
  );
  if (!badOption || badOption.code !== 'invalid_input') {
    throw new Error(`invalid aperture should reject invalid_input, got ${badOption && badOption.code}`);
  }

  results.portrait = {
    defaultUnchanged: true,
    portraitChunksBefore,
    changedAt2: diff2.changed,
    totalDiffAt2: diff2.total,
    totalDiffAt14: diff14.total,
    orientationComposed: true,
    irotLeft,
    irotRight,
    imirTop,
    imirBottom,
  };
}

Promise.all([
  runResizeTest(),
  runBatchTest(),
  runWorkerTest(),
  runAvifTest(),
  runOutputShapeTest(),
  runContinueOnErrorTest(),
  runAbortTest(),
  runCropTest(),
  runPreserveExifTest(),
  runWorkerBatchTest(),
  runPooledBatchTest(),
])
  // Last: `runWorkerReuseTest` patches `window.Worker`, so no other
  // conversion may be in flight while it counts boots.
  .then(() => runWorkerReuseTest())
  // Last: exercises the lazy `portrait-*` chunk and must run sequentially so
  // the harness can attribute the chunk request to this leg.
  .then(() => runPortraitTest())
  .then(() => {
    results.cspViolations = cspViolations;
    document.getElementById('results').textContent = JSON.stringify(results);
  })
  .catch((error) => {
    document.getElementById('results').textContent = JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
    });
  });
