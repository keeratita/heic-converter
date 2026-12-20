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

// Run one conversion on the GitHub Pages demo and wait for it to settle.
// Returns the rendered preview width for follow-up assertions.
async function convertOnDemo(page, { format, quality, maxWidth, worker } = {}) {
  if (format !== undefined) {
    await page.selectOption('#format', format);
  }
  if (quality !== undefined) {
    await page.fill('#quality', String(quality));
  }
  if (maxWidth !== undefined) {
    await page.selectOption('#maxWidth', String(maxWidth));
  }
  if (worker !== undefined) {
    await page.selectOption('#worker', worker);
  }
  await page.click('#convert');

  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('Conversion complete.'), { timeout: 30000 });
  // The preview `<img>` loads its blob URL asynchronously.
  await page.waitForFunction(() => {
    const img = document.querySelector('#previewImg');
    return img && img.naturalWidth > 0;
  }, { timeout: 10000 });
  return page.locator('#previewImg').evaluate((img) => img.naturalWidth);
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

  console.log('✅ Demo PNG conversion OK: preview rendered, output meta + download wired');

  // Container peek (N3): the info panel appears with the decoder-free facts —
  // the lazy inspector chunk must have loaded and rendered its rows.
  await page.waitForFunction(() => {
    const panel = document.querySelector('#infoPanel');
    return panel && !panel.hidden && panel.textContent.includes('Container info') && panel.textContent.includes('Dimensions');
  }, { timeout: 20000 });
  console.log('✅ Demo container peek OK: info panel rendered');

  // Error path: dropping a non-HEIC file must clear the previous selection.
  await page.locator('#fileInput').setInputFiles({
    name: 'not-an-image.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('this is not an image'),
  });
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('Please select a .heic, .heif, or .livp file.'));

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

  const resizedWidth = await convertOnDemo(page, { format: 'png', maxWidth: 400 });
  if (resizedWidth <= 0 || resizedWidth > 400) {
    fail(`resize: expected width <= 400, got ${resizedWidth}`);
  }
  console.log(`✅ Demo resize OK: output width ${resizedWidth}`);

  // Worker path — `maxWidth` stays at 400 from the previous step, so the
  // bound must hold through the worker too.
  const workerWidth = await convertOnDemo(page, { worker: 'worker' });
  if (workerWidth <= 0 || workerWidth > 400) {
    fail(`worker: expected width <= 400, got ${workerWidth}`);
  }
  console.log(`✅ Demo worker conversion OK: output width ${workerWidth}`);

  // Live Photo (N4): a .livp unwraps to its still image; the peek panel shows
  // the content identifier the walker extracts from the MOV metadata (the
  // committed fixture's pinned UUID). Stored entries — works in any realm.
  await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', 'livp-contentid.livp'));
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('File ready'));
  await page.waitForFunction(() => {
    const panel = document.querySelector('#infoPanel');
    return panel && !panel.hidden && panel.textContent.includes('Content identifier');
  }, { timeout: 20000 });
  const infoText = (await page.locator('#infoPanel').textContent()) ?? '';
  if (!infoText.includes('E3B1C6F2-4A5D-11EE-9C49-001CF3A2B1C3')) {
    fail(`demo livp: content identifier missing from the info panel: ${infoText.slice(0, 200)}`);
  }
  const livpWidth = await convertOnDemo(page, { format: 'png', worker: 'main' });
  if (livpWidth <= 0) {
    fail('demo livp: preview did not render');
  }
  const livpDownload = await page.locator('#download').getAttribute('download');
  if (livpDownload !== 'livp-contentid.png') {
    fail(`demo livp: download attribute: expected livp-contentid.png, got ${livpDownload}`);
  }
  console.log('✅ Demo Live Photo OK: still extracted, content identifier shown, conversion wired');

  // Render options (N6): the matte + P3 wiring through the demo's options bag
  // (correctness lives in the unit suites; this pins the demo plumbing).
  await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', 'example.heic'));
  await page.waitForFunction(() =>
    document.querySelector('#status')?.textContent?.includes('File ready'));
  await page.check('#matte');
  await page.selectOption('#colorSpace', 'display-p3');
  await convertOnDemo(page, { format: 'png', worker: 'main' });
  console.log('✅ Demo render options OK: matte + display-p3 conversion settled');

  // Adjustments tuning: the sliders feed the SAME option the export uses.
  // The debounced live preview must render (480 px JPEG through the same
  // `adjustments` bag), and the export must settle with the tuning attached.
  // The depth dial grades from the file's own depth plane (`depthSource`
  // left unset): `example.heic` carries no depth image, so the library falls
  // back to the uniform sweep — the dial must still move the preview with
  // no matte painted (no gate, no auto-arm).
  // The focus panel's base preview loads so the user can pick a focus point
  // before touching the dial.
  await page.waitForFunction(
    () => {
      const img = document.querySelector('#focusBaseImg');
      return img && img.complete && img.naturalWidth > 0 && img.clientWidth > 0;
    },
    { timeout: 20000 }
  );
  const uncovered = await page.evaluate(() => document.querySelector('#previewImg')?.src ?? '');
  await page.fill('#blur', '2');
  await page.dispatchEvent('#blur', 'input');
  await page.waitForFunction(
    (prev) => {
      const img = document.querySelector('#previewImg');
      return (
        img &&
        img.src &&
        img.src !== prev &&
        img.complete &&
        img.naturalWidth > 0 &&
        (document.querySelector('#outFormat')?.textContent ?? '').includes('live preview')
      );
    },
    uncovered,
    { timeout: 20000 }
  );
  // Tap-to-focus: clicking the preview sets the normalized focus point, shows
  // the focus ring at the clicked spot (over the image's displayed pixels),
  // and re-runs the preview with `adjustments.focus` set. `example.heic` has
  // no depth plane so the grading change is covered by the unit suites; this
  // pins the demo wiring end-to-end.
  await page.locator('#previewImg').scrollIntoViewIfNeeded();
  const previewBox = await page.locator('#previewImg').boundingBox();
  const clickX = Math.round(previewBox.width * 0.25);
  const clickY = Math.round(previewBox.height * 0.35);
  const focusedFrom = await page.evaluate(() => document.querySelector('#previewImg')?.src ?? '');
  await page.locator('#previewImg').click({ position: { x: clickX, y: clickY } });
  await page.waitForFunction(
    () => {
      const marker = document.querySelector('#focusMarker');
      return marker && !marker.hidden;
    },
    { timeout: 5000 }
  );
  const markerOffset = await page.evaluate(
    ({ fx, fy }) => {
      const img = document.querySelector('#previewImg').getBoundingClientRect();
      const marker = document.querySelector('#focusMarker').getBoundingClientRect();
      const base = document.querySelector('#focusBaseImg').getBoundingClientRect();
      const baseMarker = document.querySelector('#focusBaseMarker').getBoundingClientRect();
      return {
        dx: marker.left + marker.width / 2 - (img.left + img.width * fx),
        dy: marker.top + marker.height / 2 - (img.top + img.height * fy),
        baseDx: baseMarker.left + baseMarker.width / 2 - (base.left + base.width * fx),
        baseDy: baseMarker.top + baseMarker.height / 2 - (base.top + base.height * fy),
        baseMarkerHidden: document.querySelector('#focusBaseMarker').hidden,
      };
    },
    { fx: clickX / previewBox.width, fy: clickY / previewBox.height }
  );
  if (Math.abs(markerOffset.dx) > 2 || Math.abs(markerOffset.dy) > 2) {
    fail(`focus marker off the clicked point by ${markerOffset.dx.toFixed(1)}, ${markerOffset.dy.toFixed(1)} px`);
  }
  if (
    markerOffset.baseMarkerHidden ||
    Math.abs(markerOffset.baseDx) > 2 ||
    Math.abs(markerOffset.baseDy) > 2
  ) {
    fail('focus panel marker must mirror the preview focus point');
  }
  await page.waitForFunction(
    (prev) => {
      const img = document.querySelector('#previewImg');
      return img && img.src && img.src !== prev && img.complete && img.naturalWidth > 0;
    },
    focusedFrom,
    { timeout: 20000 }
  );
  // The focus point panel is the matte panel's replacement: clicking its
  // source preview moves the shared focus point (both rings follow) and
  // re-runs the live preview. Reset focus returns to the default center.
  await page.locator('#focusBaseImg').scrollIntoViewIfNeeded();
  const baseBox = await page.locator('#focusBaseImg').boundingBox();
  const panelClickX = Math.round(baseBox.width * 0.7);
  const panelClickY = Math.round(baseBox.height * 0.6);
  const panelFrom = await page.evaluate(() => document.querySelector('#previewImg')?.src ?? '');
  await page.locator('#focusBaseImg').click({ position: { x: panelClickX, y: panelClickY } });
  const panelOffset = await page.evaluate(
    ({ fx, fy }) => {
      const base = document.querySelector('#focusBaseImg').getBoundingClientRect();
      const baseMarker = document.querySelector('#focusBaseMarker').getBoundingClientRect();
      const img = document.querySelector('#previewImg').getBoundingClientRect();
      const marker = document.querySelector('#focusMarker').getBoundingClientRect();
      return {
        baseDx: baseMarker.left + baseMarker.width / 2 - (base.left + base.width * fx),
        baseDy: baseMarker.top + baseMarker.height / 2 - (base.top + base.height * fy),
        previewDx: marker.left + marker.width / 2 - (img.left + img.width * fx),
        previewDy: marker.top + marker.height / 2 - (img.top + img.height * fy),
      };
    },
    { fx: panelClickX / baseBox.width, fy: panelClickY / baseBox.height }
  );
  if (
    Math.abs(panelOffset.baseDx) > 2 ||
    Math.abs(panelOffset.baseDy) > 2 ||
    Math.abs(panelOffset.previewDx) > 2 ||
    Math.abs(panelOffset.previewDy) > 2
  ) {
    fail('focus panel click must move both focus rings to the clicked point');
  }
  await page.waitForFunction(
    (prev) => {
      const img = document.querySelector('#previewImg');
      return img && img.src && img.src !== prev && img.complete && img.naturalWidth > 0;
    },
    panelFrom,
    { timeout: 20000 }
  );
  const resetFrom = await page.evaluate(() => document.querySelector('#previewImg')?.src ?? '');
  await page.click('#resetFocus');
  await page.waitForFunction(
    () =>
      document.querySelector('#focusMarker').hidden &&
      document.querySelector('#focusBaseMarker').hidden,
    { timeout: 5000 }
  );
  await page.waitForFunction(
    (prev) => {
      const img = document.querySelector('#previewImg');
      return img && img.src && img.src !== prev && img.complete && img.naturalWidth > 0;
    },
    resetFrom,
    { timeout: 20000 }
  );
  await convertOnDemo(page, { format: 'jpeg', worker: 'main' });
  console.log('✅ Demo adjustments OK: depth dial + focus point panel, tap-to-focus preview, tuned export');
  // Park the dial at f16 (blur 0) so later runs are untuned; the next file
  // selection resets the focus point/ring.
  await page.fill('#blur', '7');
  await page.dispatchEvent('#blur', 'input');
  await page.uncheck('#uniformSweep');

  // Orientation regressions (moved here when the interactive sandbox page was
  // removed): the EXIF-only file must come out upright PORTRAIT (the canvas
  // applies tag 274); the `irot` file guards double rotation — libheif's
  // applied transform must never stack with the EXIF tag.
  await page.uncheck('#matte');
  for (const [fixture, format] of [
    ['exif-orientation-6.heic', 'jpeg'],
    ['irot-orientation-6.heic', 'png'],
  ]) {
    await page.locator('#fileInput').setInputFiles(path.join(ROOT_DIR, 'test/fixtures', fixture));
    await page.waitForFunction(() =>
      document.querySelector('#status')?.textContent?.includes('File ready'));
    if (
      !(await page.locator('#focusMarker').isHidden()) ||
      !(await page.locator('#focusBaseMarker').isHidden())
    ) {
      fail(`focus markers must reset on a new file (${fixture})`);
    }
    await convertOnDemo(page, { format, maxWidth: 0, worker: 'main' });
    const dims = await page
      .locator('#previewImg')
      .evaluate((img) => [img.naturalWidth, img.naturalHeight]);
    if (!(dims[0] < dims[1])) {
      fail(`orientation regression ${fixture}: expected upright portrait, got ${dims[0]}x${dims[1]}`);
    }
  }
  console.log('✅ Demo orientation regressions OK: EXIF tag 274 applied, irot not double-rotated');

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
}

// API tests (`test/browser/api-test.html`): public APIs in a real browser —
// resize bounds, batch, the full worker protocol (module worker), and the
// 0.5.0 set: AVIF graceful support, output shapes, continueOnError, abort,
// crop, preserveExif, worker batches, pooled decoders.
async function runApiTests(page) {
  console.log('\n--- API tests: core + 0.5.0 features ---');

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

  console.log(
    `✅ API tests OK: resize ${results.resize.width}x${results.resize.height}, batch ${results.batch}, ` +
      `worker ok, avif ${results.avif}, shapes ok, continueOnError ok, abort ok, ` +
      `crop ${results.crop.width}x${results.crop.height}, exif kept, worker-batch ok, pooled ok`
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
    `✅ IIFE checks OK: sibling wasm resolution (${wasmRequests.length} fetch(es), all /dist/heic-decoder.wasm) + injection override`
  );
}

async function runTest() {
  let serverProcess = null;
  let browser = null;
  try {
    serverProcess = await startServerIfAbsent();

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
