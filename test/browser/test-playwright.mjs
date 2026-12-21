import { chromium } from 'playwright';
import path from 'path';
import { fileURLToPath } from 'url';
import { BASE_URL, startServerIfAbsent } from './server-bootstrap.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');

function fail(message) {
  throw new Error(`E2E assertion failed: ${message}`);
}

// The standalone legacy sandbox page was removed: the server root and the
// retired index path both redirect to the demo, which is still served under the
// strict CSP. Check the redirect contract directly (no redirect following).
async function assertRouteRedirects() {
  for (const route of ['/', '/index.html']) {
    const res = await fetch(`${BASE_URL}${route}`, { redirect: 'manual' });
    if (res.status !== 302) {
      fail(`${route}: expected 302 redirect, got ${res.status}`);
    }
    const location = res.headers.get('location');
    if (location !== '/demo') {
      fail(`${route}: expected Location /demo, got ${location}`);
    }
  }
  const legacyJs = await fetch(`${BASE_URL}/sandbox.js`, { redirect: 'manual' });
  if (legacyJs.status !== 404) {
    fail(`/sandbox.js: legacy sandbox asset should be gone, got ${legacyJs.status}`);
  }
}

function pixelDiff(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    fail(`pixel dimensions differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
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

async function selectDemoFixture(page, fileName) {
  await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', fileName));
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('File ready'),
  { timeout: 10000 });
}

async function readPreviewPixels(page) {
  return page.locator('#previewImg').evaluate((img) => {
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d canvas unavailable');
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    return { width: canvas.width, height: canvas.height, data: Array.from(data) };
  });
}

async function demoOutFormat(page) {
  return (await page.locator('#outFormat').textContent())?.trim().toUpperCase();
}

// Run one conversion on the GitHub Pages demo and wait for it to settle.
// Returns the rendered preview dimensions for follow-up assertions.
async function convertOnDemo(page, { format, quality, maxWidth, worker } = {}) {
  if (format !== undefined) {
    await page.selectOption('#format', format);
  }
  if (quality !== undefined) {
    await page.fill('#quality', String(quality));
    await page.dispatchEvent('#quality', 'input');
  }
  if (maxWidth !== undefined) {
    await page.selectOption('#maxWidth', String(maxWidth));
  }
  if (worker !== undefined) {
    await page.selectOption('#worker', worker);
  }
  const previousHref = await page.locator('#download').getAttribute('href');
  await page.click('#convert');

  // The output download link changes for every run (reset to `#`, then a new
  // blob URL on success), so a stale "Conversion complete." from a previous
  // run can never satisfy this wait.
  await page.waitForFunction(
    (oldHref) => {
      const status = document.querySelector('#status')?.textContent || '';
      const href = document.querySelector('#download')?.getAttribute('href') || '';
      return (
        status.includes('Conversion complete.') &&
        href.startsWith('blob:') &&
        href !== oldHref
      );
    },
    previousHref,
    { timeout: 30000 }
  );
  // The preview `<img>` loads its blob URL asynchronously.
  await page.waitForFunction(() => {
    const img = document.querySelector('#previewImg');
    return img && img.naturalWidth > 0;
  }, { timeout: 10000 });
  return page.locator('#previewImg').evaluate((img) => ({
    width: img.naturalWidth,
    height: img.naturalHeight,
  }));
}

// GitHub Pages demo (`docs/`, the deployed asset set): asserts a real
// conversion end-to-end (preview, output meta, download link), the non-HEIC
// rejection path, and stale-state clearing.
async function runDemoConversions(page) {
  console.log('\n--- Demo (docs/): PNG conversion + rejection path ---');

  // Trailing slash: the page resolves `./demo.js` relative to its directory.
  await page.goto(`${BASE_URL}/demo/`);

  // Main-thread PNG (the select defaults to Web Worker; that path runs later).
  await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', 'example.heic'));
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('File ready'));
  await convertOnDemo(page, { format: 'png', worker: 'main' });

  const previewWidth = await page.locator('#previewImg').evaluate((img) => img.naturalWidth);
  if (previewWidth <= 0) {
    fail('preview image did not render');
  }

  const outFormat = (await page.locator('#outFormat').textContent())?.trim().toUpperCase();
  if (outFormat !== 'PNG') {
    fail(`output meta format: expected PNG, got ${outFormat}`);
  }

  const downloadAttr = await page.locator('#download').getAttribute('download');
  if (downloadAttr !== 'example.png') {
    fail(`download attribute: expected example.png, got ${downloadAttr}`);
  }
  const href = await page.locator('#download').getAttribute('href');
  if (!href || !href.startsWith('blob:')) {
    fail(`download href: expected blob: URL, got ${href}`);
  }

  if (!(await page.locator('#portraitMode').isDisabled())) {
    fail('portrait mode must be disabled for a file without a depth map');
  }
  const noDepthNote = (await page.locator('#portraitNote').textContent())?.trim() || '';
  if (!noDepthNote.includes('No depth map')) {
    fail(`portrait note for no-depth file: got "${noDepthNote}"`);
  }
  console.log('✅ Demo PNG conversion OK: preview rendered, output meta + download wired');

  // Error path: dropping a non-HEIC file must clear the previous selection.
  await page.locator('#fileInput').setInputFiles({
    name: 'not-an-image.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('this is not an image'),
  });
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('Please select a .heic or .heif file.'));

  if (!(await page.locator('#convert').isDisabled())) {
    fail('convert button must be disabled after a rejected file');
  }
  if (!(await page.locator('#fileMeta').isHidden())) {
    fail('file meta must be hidden after a rejected file');
  }

  // Content sniffing: a `.heic` name over non-HEIC bytes must be rejected by
  // the ftyp/HEIF brand check, not just the file name.
  await page.locator('#fileInput').setInputFiles({
    name: 'fake.heic',
    mimeType: 'image/heic',
    buffer: Buffer.from('this has a .heic name but no HEIF header at all'),
  });
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('does not look like a HEIC/HEIF image'));
  if (!(await page.locator('#convert').isDisabled())) {
    fail('convert button must be disabled after a fake .heic file');
  }

  // Re-selecting a valid file must still work after a rejection.
  await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', 'example.heic'));
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('File ready'));
  if (await page.locator('#convert').isDisabled()) {
    fail('convert button must be enabled after selecting a valid file');
  }

  console.log('✅ Demo rejection path OK: stale state cleared, re-selection works');

  await convertOnDemo(page, { format: 'webp', quality: 0.5 });

  const webpDownloadAttr = await page.locator('#download').getAttribute('download');
  if (webpDownloadAttr !== 'example.webp') {
    fail(`webp download attribute: expected example.webp, got ${webpDownloadAttr}`);
  }
  const webpOutFormat = (await page.locator('#outFormat').textContent())?.trim().toUpperCase();
  if (webpOutFormat !== 'WEBP') {
    fail(`webp output meta format: expected WEBP, got ${webpOutFormat}`);
  }
  console.log('✅ Demo WebP conversion OK');

  const resized = await convertOnDemo(page, { format: 'png', maxWidth: 400 });
  if (resized.width <= 0 || resized.width > 400) {
    fail(`resize: expected width <= 400, got ${resized.width}`);
  }
  console.log(`✅ Demo resize OK: output width ${resized.width}`);

  // Worker path — `maxWidth` stays at 400 from the previous step, so the
  // bound must hold through the worker too.
  const workerDims = await convertOnDemo(page, { worker: 'worker' });
  if (workerDims.width <= 0 || workerDims.width > 400) {
    fail(`worker: expected width <= 400, got ${workerDims.width}`);
  }
  console.log(`✅ Demo worker conversion OK: output width ${workerDims.width}`);

  // Cancel: a running conversion must surface the Cancel control and
  // cancelling must restore the form. A fast conversion may beat the click,
  // so accept either terminal state — never a stuck-disabled form or a
  // permanently visible Cancel.
  if (!(await page.locator('#cancel').isHidden())) {
    fail('cancel control must be hidden while idle');
  }
  await page.click('#convert');
  try {
    await page.waitForSelector('#cancel:not([hidden])', { timeout: 2000 });
    await page.click('#cancel');
  } catch {
    // The conversion completed before the cancel click could land; the
    // completion path must leave the same restored state.
  }
  await page.waitForFunction(() => {
    const text = document.querySelector('#status')?.textContent || '';
    return text.includes('Conversion cancelled.') || text.includes('Conversion complete.');
  }, { timeout: 10000 });
  await page.waitForFunction(() => !document.querySelector('#convert').disabled, { timeout: 5000 });
  if (!(await page.locator('#cancel').isHidden())) {
    fail('cancel control must be hidden again after cancelling');
  }
  console.log('✅ Demo cancel/recovery OK');

  // Fixture coverage formerly exercised on the standalone sandbox page:
  // alpha PNG, SVG, and EXIF-only/irot orientation under the same CSP. Each
  // selection resets `maxWidth` explicitly to original size.
  console.log('\n--- Demo (docs/): fixture + portrait coverage ---');

  await selectDemoFixture(page, 'colors-with-alpha.heic');
  const alphaDims = await convertOnDemo(page, { format: 'png', maxWidth: 0, worker: 'main' });
  if (alphaDims.width <= 0 || alphaDims.height <= 0) {
    fail(`alpha PNG: invalid dimensions ${alphaDims.width}x${alphaDims.height}`);
  }
  if ((await demoOutFormat(page)) !== 'PNG') {
    fail(`alpha PNG: wrong output format ${await demoOutFormat(page)}`);
  }

  await selectDemoFixture(page, 'colors-no-alpha.heic');
  const svgDims = await convertOnDemo(page, { format: 'svg', maxWidth: 0, worker: 'main' });
  if (svgDims.width <= 0 || svgDims.height <= 0) {
    fail(`SVG: invalid dimensions ${svgDims.width}x${svgDims.height}`);
  }
  if ((await demoOutFormat(page)) !== 'SVG+XML') {
    fail(`SVG: expected SVG+XML, got ${await demoOutFormat(page)}`);
  }

  await selectDemoFixture(page, 'exif-orientation-6.heic');
  const exifDims = await convertOnDemo(page, { format: 'jpeg', maxWidth: 0, worker: 'main' });
  if (exifDims.width !== 1200 || exifDims.height !== 1600) {
    fail(`EXIF orientation: expected 1200x1600, got ${exifDims.width}x${exifDims.height}`);
  }

  await selectDemoFixture(page, 'irot-orientation-6.heic');
  const irotDims = await convertOnDemo(page, { format: 'png', maxWidth: 0, worker: 'main' });
  if (irotDims.width !== 1200 || irotDims.height !== 1600) {
    fail(`irot orientation: expected 1200x1600, got ${irotDims.width}x${irotDims.height}`);
  }
  console.log('✅ Demo alpha/SVG/orientation conversion OK under CSP');

  // Portrait depth: detection enables the controls; off = stored raster;
  // f/16 is pixel-identical; f/1.4 adds blur to the far stored-top band (the
  // fixture's depth ramp is top far / bottom near) through the Web Worker.
  await selectDemoFixture(page, 'portrait-depth.heic');
  if (await page.locator('#portraitMode').isDisabled()) {
    fail('portrait mode must be enabled for a file with a depth map');
  }
  const depthNote = (await page.locator('#portraitNote').textContent())?.trim() || '';
  if (!depthNote || depthNote.includes('No depth map') || depthNote.includes('Could not')) {
    fail(`portrait note for depth file: got "${depthNote}"`);
  }
  const helpText = (await page.locator('#portraitHelp').textContent())?.trim() || '';
  if (!helpText) {
    fail('portrait helper copy must be present');
  }
  if (
    (await page.locator('#portraitMode').getAttribute('aria-describedby')) !==
      'portraitHelp portraitNote' ||
    (await page.locator('#portraitAperture').getAttribute('aria-describedby')) !==
      'portraitHelp portraitNote'
  ) {
    fail('portrait controls must be described by the helper and status notes');
  }
  if (!(await page.locator('#portraitAperture').isDisabled())) {
    fail('aperture slider must stay disabled while portrait mode is off');
  }

  await convertOnDemo(page, { format: 'png', maxWidth: 0, worker: 'main' });
  const basePixels = await readPreviewPixels(page);

  await page.selectOption('#portraitMode', 'on');
  if (await page.locator('#portraitAperture').isDisabled()) {
    fail('aperture slider must enable when portrait mode is on');
  }
  await page.fill('#portraitAperture', '16');
  await page.dispatchEvent('#portraitAperture', 'input');
  const at16Label = (await page.locator('#portraitApertureVal').textContent())?.trim();
  const at16Aria = await page.locator('#portraitAperture').getAttribute('aria-valuetext');
  if (at16Label !== 'f/16' || at16Aria !== 'f/16') {
    fail(`aperture label at 16: expected f/16, got ${at16Label} / aria ${at16Aria}`);
  }
  await convertOnDemo(page, { worker: 'worker' });
  const at16Pixels = await readPreviewPixels(page);
  const diff16 = pixelDiff(basePixels, at16Pixels);
  if (diff16.total !== 0 || diff16.changed !== 0) {
    fail(`portrait f/16 demo conversion changed pixels: ${diff16.changed} differ`);
  }

  await page.fill('#portraitAperture', '1.4');
  await page.dispatchEvent('#portraitAperture', 'input');
  const at14Label = (await page.locator('#portraitApertureVal').textContent())?.trim();
  const at14Aria = await page.locator('#portraitAperture').getAttribute('aria-valuetext');
  if (at14Label !== 'f/1.4' || at14Aria !== 'f/1.4') {
    fail(`aperture label at 1.4: expected f/1.4, got ${at14Label} / aria ${at14Aria}`);
  }
  const portraitDims = await convertOnDemo(page, { worker: 'worker' });
  if (portraitDims.width !== 128 || portraitDims.height !== 128) {
    fail(`portrait demo dimensions: expected 128x128, got ${portraitDims.width}x${portraitDims.height}`);
  }
  const at14Pixels = await readPreviewPixels(page);
  const topDiff = regionTotalDiff(basePixels, at14Pixels, (_x, y) => y < 24);
  const bottomDiff = regionTotalDiff(basePixels, at14Pixels, (_x, y) => y >= 72);
  if (!(topDiff > 0 && topDiff > bottomDiff * 2)) {
    fail(`portrait demo blur misaligned: top ${topDiff}, bottom ${bottomDiff}`);
  }
  console.log(
    `✅ Demo portrait OK: depth detected, f/16 unchanged, f/1.4 blurred far band (top ${topDiff} > bottom ${bottomDiff}) via worker`
  );

  // Inspection failure path on a fresh page (module caches are per page):
  // aborting the inspect chunk must keep conversion usable and show an
  // inspection-error note, not the misleading "No depth map" verdict.
  const browser = page.context().browser();
  if (!browser) fail('inspection-failure page: browser handle unavailable');
  const failedInspectContext = await browser.newContext();
  const failedInspectPage = await failedInspectContext.newPage();
  try {
    await failedInspectPage.route('**/demo/dist/inspect-*.mjs', (route) => route.abort());
    const warnings = [];
    failedInspectPage.on('console', (msg) => {
      if (msg.type() === 'warning') warnings.push(msg.text());
    });
    await failedInspectPage.goto(`${BASE_URL}/demo/`);
    await selectDemoFixture(failedInspectPage, 'portrait-depth.heic');
    const failureNote = (await failedInspectPage.locator('#portraitNote').textContent())?.trim() || '';
    if (
      !failureNote ||
      failureNote.includes('No depth map') ||
      !failureNote.includes('portrait blur is unavailable') ||
      !failureNote.includes('Reload')
    ) {
      fail(`inspection failure note: got "${failureNote}"`);
    }
    if (await failedInspectPage.locator('#convert').isDisabled()) {
      fail('conversion must remain enabled when depth inspection fails');
    }
    if (
      !(await failedInspectPage.locator('#portraitMode').isDisabled()) ||
      !(await failedInspectPage.locator('#portraitAperture').isDisabled())
    ) {
      fail('portrait controls must remain disabled when depth inspection fails');
    }
    const failedDims = await convertOnDemo(failedInspectPage, {
      format: 'png',
      maxWidth: 0,
      worker: 'main',
    });
    if (failedDims.width <= 0 || failedDims.height <= 0) {
      fail(`conversion after failed inspection produced ${failedDims.width}x${failedDims.height}`);
    }
    if (!warnings.some((line) => line.includes('depth inspection failed'))) {
      fail(`inspection failure must emit a console warning, got ${JSON.stringify(warnings)}`);
    }
    // Persistent asset failure: a second file selection must not spam the warning.
    await selectDemoFixture(failedInspectPage, 'example.heic');
    const inspectWarnings = warnings.filter((line) => line.includes('depth inspection failed'));
    if (inspectWarnings.length !== 1) {
      fail(`inspection failure warning must log once, got ${JSON.stringify(inspectWarnings)}`);
    }
  } finally {
    await failedInspectContext.close();
  }
  console.log(
    '✅ Demo inspection-failure path OK: warning + distinct note, conversion works, portrait disabled'
  );

  // Walker-chunk failure (inspect-* loads, inspect-walker-* fetch aborts) must
  // show the reload-guidance branch, not the no-depth verdict.
  const failedWalkerContext = await browser.newContext();
  const failedWalkerPage = await failedWalkerContext.newPage();
  try {
    await failedWalkerPage.route('**/demo/dist/inspect-walker-*.mjs', (route) => route.abort());
    await failedWalkerPage.goto(`${BASE_URL}/demo/`);
    await selectDemoFixture(failedWalkerPage, 'portrait-depth.heic');
    const walkerNote = (await failedWalkerPage.locator('#portraitNote').textContent())?.trim() || '';
    if (
      !walkerNote ||
      walkerNote.includes('No depth map') ||
      !walkerNote.includes('portrait blur is unavailable') ||
      !walkerNote.includes('Reload')
    ) {
      fail(`walker failure note: got "${walkerNote}"`);
    }
  } finally {
    await failedWalkerContext.close();
  }
  console.log('✅ Demo walker-chunk failure path OK: reload guidance + distinct note');

  // Malformed HEIC-branded bytes: header passes, peek returns null, and the
  // UI shows the unreadable-depth-info state rather than "No depth map".
  const malformedContext = await browser.newContext();
  const malformedPage = await malformedContext.newPage();
  try {
    await malformedPage.goto(`${BASE_URL}/demo/`);
    const malformedHeic = Buffer.alloc(20);
    malformedHeic.writeUInt32BE(20, 0);
    malformedHeic.write('ftyp', 4, 'ascii');
    malformedHeic.write('heic', 8, 'ascii');
    malformedHeic.write('heic', 16, 'ascii');
    await malformedPage.locator('#fileInput').setInputFiles({
      name: 'malformed.heic',
      mimeType: 'image/heic',
      buffer: malformedHeic,
    });
    await malformedPage.waitForFunction(
      () => document.querySelector('#status')?.textContent?.includes('File ready'),
      { timeout: 10000 }
    );
    const malformedNote = (await malformedPage.locator('#portraitNote').textContent())?.trim() || '';
    if (
      !malformedNote.includes('Could not read') ||
      malformedNote.includes('No depth map') ||
      malformedNote.includes('Reload')
    ) {
      fail(`malformed-container note: got "${malformedNote}"`);
    }
    if (!(await malformedPage.locator('#portraitMode').isDisabled())) {
      fail('portrait mode must stay disabled for an unreadable container');
    }
  } finally {
    await malformedContext.close();
  }
  console.log('✅ Demo unreadable-container path OK: distinct "Could not read" note');

  // Portrait renderer chunk failure: conversion failure strips the stack,
  // shows reload guidance, logs the full error, and recovers with portrait off.
  const failedPortraitContext = await browser.newContext();
  const failedPortraitPage = await failedPortraitContext.newPage();
  try {
    await failedPortraitPage.route('**/demo/dist/portrait-*.mjs', (route) => route.abort());
    await failedPortraitPage.goto(`${BASE_URL}/demo/`);
    await selectDemoFixture(failedPortraitPage, 'portrait-depth.heic');
    await failedPortraitPage.selectOption('#portraitMode', 'on');
    await failedPortraitPage.selectOption('#worker', 'worker');
    await failedPortraitPage.click('#convert');
    await failedPortraitPage.waitForFunction(
      () => document.querySelector('#status')?.textContent?.includes('Conversion failed'),
      { timeout: 15000 }
    );
    const failedStatus = (await failedPortraitPage.locator('#status').textContent())?.trim() || '';
    if (
      !failedStatus.includes('A required code file could not be loaded.') ||
      !failedStatus.includes('Reload the page')
    ) {
      fail(`portrait chunk failure status: got "${failedStatus}"`);
    }
    if (/\n\s*at\s/.test(failedStatus)) {
      fail(`portrait chunk failure status must not include a stack trace: "${failedStatus}"`);
    }
    await failedPortraitPage.selectOption('#portraitMode', 'off');
    const recovered = await convertOnDemo(failedPortraitPage, {
      format: 'png',
      maxWidth: 0,
      worker: 'worker',
    });
    if (recovered.width <= 0 || recovered.height <= 0) {
      fail(`conversion after portrait chunk failure produced ${recovered.width}x${recovered.height}`);
    }
  } finally {
    await failedPortraitContext.close();
  }
  console.log('✅ Demo portrait chunk failure path OK: friendly guidance + stack stripped + recovery');
}

// API tests (`test/browser/api-test.html`): public APIs in a real browser —
// resize bounds, batch, the full worker protocol (module worker), and the
// 0.5.0 set: AVIF graceful support, output shapes, continueOnError, abort,
// crop, preserveExif, worker batches, pooled decoders.
async function runApiTests(page) {
  console.log('\n--- API tests: core + 0.5.0 features ---');

  const portraitChunkRequests = [];
  page.on('request', (request) => {
    if (/\/dist\/portrait-[^/]+\.mjs$/.test(request.url())) {
      portraitChunkRequests.push(request.url());
    }
  });
  await page.goto(`${BASE_URL}/api-test.html`);

  await page.waitForFunction(() => {
    const text = document.querySelector('#results')?.textContent;
    return text && text !== 'pending';
  }, { timeout: 90000 });

  const text = (await page.locator('#results').textContent())?.trim();
  let results;
  try {
    results = JSON.parse(text);
  } catch {
    fail(`api tests: unparseable results: ${text}`);
  }

  if (results.error) {
    fail(`api tests: ${results.error}`);
  }
  if (!results.resize || results.resize.width <= 0 || results.resize.width > 100) {
    fail(`resize: expected width <= 100, got ${JSON.stringify(results.resize)}`);
  }
  if (results.batch !== 2) {
    fail(`batch: expected 2 results, got ${results.batch}`);
  }
  if (!results.worker) {
    fail('worker: conversion did not produce output');
  }
  if (results.avif !== 'supported' && results.avif !== 'unsupported') {
    fail(`avif: expected supported|unsupported, got ${JSON.stringify(results.avif)}`);
  }
  if (!results.outputShapes) {
    fail('output shapes: dataUrl/arrayBuffer checks failed');
  }
  if (results.continueOnError !== 'decode_failed') {
    fail(`continueOnError: expected decode_failed entry, got ${JSON.stringify(results.continueOnError)}`);
  }
  if (!results.abort) {
    fail('abort: AbortSignal check failed');
  }
  if (!results.crop || results.crop.width !== 40 || results.crop.height !== 32) {
    fail(`crop: expected 40x32, got ${JSON.stringify(results.crop)}`);
  }
  if (!results.preserveExif) {
    fail('preserveExif: APP1 injection/default-drop checks failed');
  }
  if (!results.workerBatch) {
    fail('worker batch: convertManyInWorker checks failed');
  }
  if (!results.pooledBatch) {
    fail('pooled batch: reuseDecoders checks failed');
  }
  if (results.workerReuse !== 1) {
    fail(`worker reuse: expected 1 boot for 3 sequential pooled items, got ${JSON.stringify(results.workerReuse)}`);
  }
  if (
    !results.portrait ||
    !results.portrait.defaultUnchanged ||
    !results.portrait.orientationComposed ||
    !(results.portrait.irotLeft > 0) ||
    !(results.portrait.imirBottom > 0)
  ) {
    fail(`portrait: checks failed ${JSON.stringify(results.portrait)}`);
  }
  if (results.portrait.portraitChunksBefore !== 0) {
    fail(
      `portrait: lazy renderer chunk loaded before portrait was requested (${results.portrait.portraitChunksBefore})`
    );
  }
  if (!Array.isArray(results.cspViolations) || results.cspViolations.length !== 0) {
    fail(`CSP violations during API tests: ${JSON.stringify(results.cspViolations)}`);
  }
  if (portraitChunkRequests.length === 0) {
    fail('portrait: no lazy portrait-*.mjs chunk request observed');
  }

  console.log(
    `✅ API tests OK: resize ${results.resize.width}x${results.resize.height}, batch ${results.batch}, ` +
      `worker ok, avif ${results.avif}, shapes ok, continueOnError ok, abort ok, ` +
      `crop ${results.crop.width}x${results.crop.height}, exif kept, worker-batch ok, pooled ok, ` +
      `portrait ok (f/2 changed ${results.portrait.changedAt2} px; f/16 unchanged; irot/imir aligned; ` +
      `EXIF+crop/resize/background composed), CSP clean`
  );
}

// IIFE/CDN artifact: classic-script load under the sandbox CSP, zero-config
// wasm resolution (sibling of the script URL), the decoder-injection override,
// and a deterministic wasm-proof leg (`nativeDecode: false` forces the libheif
// path, so the sibling binary MUST be fetched — tracked here via page requests,
// which pins sibling resolution on ANY realm, native-capable or not). The
// page's driver writes the `ok` lines into #out (test/browser/iife-e2e.js).
async function runIife(page) {
  console.log('\n--- IIFE/CDN build: classic-script conversions ---');
  const wasmRequests = [];
  page.on('request', (request) => {
    if (request.url().endsWith('heic-decoder.wasm')) wasmRequests.push(request.url());
  });
  await page.goto(`${BASE_URL}/iife.html`);
  await page.waitForFunction(
    () => {
      const out = document.getElementById('out');
      return out && (out.dataset.done === 'true' || out.dataset.error);
    },
    { timeout: 90000 }
  );
  const error = await page.evaluate(() => document.getElementById('out').dataset.error || null);
  if (error) fail(`iife page reported an error: ${error}`);
  const text = (await page.locator('#out').textContent())?.trim() ?? '';
  console.log(text);
  if (!text.includes('zero-config ok')) fail('iife: zero-config conversion did not report ok');
  if (!text.includes('injection ok')) fail('iife: decoder-injection conversion did not report ok');
  if (!text.includes('wasm-proof ok')) fail('iife: wasm-proof leg did not report ok');
  if (!text.includes('portrait ok')) fail('iife: portrait leg did not report ok');
  // The wasm-proof leg forces the libheif path: the binary must have been
  // fetched, and every fetch must resolve to the artifact's sibling.
  if (wasmRequests.length === 0) {
    fail('iife: no heic-decoder.wasm request observed — the wasm-proof leg did not force the libheif path');
  }
  const offSibling = wasmRequests.filter((url) => !url.endsWith('/dist/heic-decoder.wasm'));
  if (offSibling.length > 0) {
    fail(`iife: wasm fetched from non-sibling URLs: ${offSibling.join(', ')}`);
  }
  console.log(
    `✅ IIFE checks OK: sibling wasm resolution (${wasmRequests.length} fetch(es), all /dist/heic-decoder.wasm) + injection override + portrait renderer`
  );
}

async function runTest() {
  let serverProcess = null;
  let browser = null;
  try {
    serverProcess = await startServerIfAbsent();
    await assertRouteRedirects();

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    // Surface browser diagnostics (purely informational — assertions cover behavior).
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.log(`[Browser Console Error]: ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => {
      console.log(`[Browser Unhandled Exception]: ${err.message}`);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        console.log(`[HTTP ${res.status()}]: ${res.url()}`);
      }
    });

    console.log(`Navigating to ${BASE_URL}...`);
    await page.goto(BASE_URL);

    // Fail fast if `:3000` is not our server (e.g. an unrelated dev server);
    // the root redirect must land on the demo page.
    await page.waitForSelector('#format', { timeout: 5000 });
    if (!page.url().endsWith('/demo/')) {
      fail(`root redirect: expected to land on /demo/, got ${page.url()}`);
    }

    await runDemoConversions(page);
    await runApiTests(page);
    await runIife(page);

    const screenshotPath = path.join(__dirname, 'e2e-success.png');
    await page.screenshot({ path: screenshotPath });
    console.log(`\n🎉 All E2E checks passed. Screenshot: ${screenshotPath}`);
  } catch (error) {
    console.error('E2E test execution failed:', error);
    if (browser) {
      // Best-effort visual state capture for CI artifacts and triage.
      try {
        const [failurePage] = browser.contexts().flatMap((context) => context.pages());
        if (failurePage) {
          const failureShot = path.join(__dirname, '.e2e-failure.png');
          await failurePage.screenshot({ path: failureShot });
          console.error(`Failure screenshot: ${failureShot}`);
        }
      } catch {
        // Screenshot capture must never mask the original failure.
      }
    }
    throw error;
  } finally {
    if (browser) {
      await browser.close();
    }
    if (serverProcess) {
      serverProcess.kill();
    }
  }
}

runTest().catch(() => process.exit(1));
