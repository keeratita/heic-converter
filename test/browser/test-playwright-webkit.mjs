// WebKit native-decode E2E: the success path the headless Chrome suite cannot
// reach. WebKit on macOS decodes HEIC through the system stack, so
// nativeDecode: 'auto' must convert WITHOUT ever loading the WASM decoder —
// the harness proves that by watching requests. On realms without a native
// HEIC decoder (e.g. Linux WebKit) the same run asserts the libheif fallback
// instead; `--require-native` turns that degradation into a failure, which is
// what the macOS CI job passes so the native path is executed, not skipped.
import { webkit } from 'playwright';
import { BASE_URL, startServerIfAbsent } from './server-bootstrap.mjs';

const REQUIRE_NATIVE = process.argv.includes('--require-native');

// The decoder payload: the WASM binary and the glue chunk that boots it. The
// small native chunk (native-*.mjs) is expected on every realm — it carries
// the Strategy, not the decoder.
const DECODER_PAYLOAD = /heic-decoder/;

function fail(message) {
  throw new Error(`WebKit E2E assertion failed: ${message}`);
}

async function runTest() {
  let serverProcess = null;
  let browser = null;
  try {
    serverProcess = await startServerIfAbsent();

    browser = await webkit.launch({ headless: true });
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

    // Request tracking for the payload assertion.
    const decoderRequests = [];
    page.on('request', (req) => {
      if (DECODER_PAYLOAD.test(req.url())) decoderRequests.push(req.url());
    });

    await page.goto(`${BASE_URL}/webkit-native.html`);
    try {
      await page.waitForFunction(() => window.__webkitNative !== undefined, { timeout: 10000 });
    } catch {
      // An explicit failure beats a bare Playwright timeout: the module never
      // initializing means the page, the served script, or the browser
      // console holds the answer — not WebKit capability.
      fail(
        'the page module never initialized (window.__webkitNative missing) — check that /webkit-native.html loads, /webkit-native.js is served, and the browser console'
      );
    }

    // 1. Probe: is this realm's createImageBitmap a HEIC decoder?
    const probe = await page.evaluate(() => window.__webkitNative.probeNative());
    if (probe.capable) {
      console.log(`\n--- WebKit native probe: capable (${probe.dims.width}x${probe.dims.height}) ---`);
    } else if (probe.setupError !== undefined) {
      // An infrastructure failure (fixture fetch), NOT a capability verdict:
      // blaming the realm here would point maintainers at WebKit instead of
      // the broken page, server, or fixture.
      fail(`the probe could not fetch the fixture: ${probe.setupError}`);
    } else {
      console.log(`\n--- WebKit native probe: NOT capable (${probe.reason ?? 'no reason reported'}) ---`);
      if (REQUIRE_NATIVE) {
        fail(
          `this runner cannot decode HEIC natively (${probe.reason ?? 'no reason reported'}) — --require-native demands a macOS-class realm, otherwise the native success path would not be executed`
        );
      }
    }

    // 2. Convert with the probe-first value and watch the decoder payload.
    decoderRequests.length = 0;
    const result = await page.evaluate(() => window.__webkitNative.convertAuto());
    console.log(`--- convertAuto: ${result.type}, ${result.size} bytes, ${result.width}x${result.height} ---`);

    if (result.type !== 'image/png') fail(`expected image/png, got ${result.type}`);
    if (!(result.size > 0)) fail('converted blob is empty');
    if (result.width !== 1280 || result.height !== 854) {
      fail(`expected the 1280x854 fixture through the pipeline, got ${result.width}x${result.height}`);
    }

    if (probe.capable) {
      // The payload win: a native-capable realm must not touch the decoder.
      if (decoderRequests.length > 0) {
        fail(`native-capable realm loaded the WASM decoder anyway: ${decoderRequests.join(', ')}`);
      }
      console.log('✅ Native path proven: zero decoder payload fetched for nativeDecode: "auto"');
    } else {
      // No native decoder here: the fallback must have loaded the decoder.
      if (decoderRequests.length === 0) {
        fail('realm is NOT native-capable, but no decoder payload was fetched — the conversion path is unproven');
      }
      console.log(
        `✅ Fallback path proven: decoder payload fetched and the conversion succeeded (${decoderRequests.length} request(s))`
      );
    }

    console.log('\n🎉 WebKit native-decode E2E passed.');
  } catch (error) {
    console.error('WebKit E2E test execution failed:', error);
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
