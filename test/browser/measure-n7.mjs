/**
 * N7 native-first default-flip measurement gate (one-shot harness).
 *
 * Prerequisites: `npm run build` first (the Node gate imports `dist/index.mjs`
 * and the built `dist/native-*.mjs` chunk — a stale or missing `dist/` fails
 * with module-not-found), and Playwright's Chromium installed once
 * (`npx playwright install chromium`). Run from the repo root:
 *
 *   node test/browser/measure-n7.mjs
 *
 * Prints every gate number plus a PASS/FAIL verdict:
 *   (i)   single small conversion — added median latency (default vs the
 *         explicit `nativeDecode: false` baseline) must be ≤ 2 ms;
 *   (ii)  single 24.5 MP conversion — no visible first-paint regression
 *         (added median ≤ 5 ms, the invisible band for a ~600 ms decode);
 *   (iii) `convertMany({ reuseDecoders: true })` batch — at most baseline
 *         latency (≤ 2 ms added median; pool preservation itself is pinned by
 *         the unit suite, not by this harness);
 *   (iv)  default `convertMany` batch — added median per item ≤ 2 ms;
 *   (v)   Node first conversion — one-time native-chunk import + sticky
 *         refusal, measured and recorded (no threshold).
 *
 * Any threshold failure means the flip ships with the default kept at
 * `false` (revert the eligibility default in the same commit) and these
 * numbers recorded in the commit message + AGENTS.md.
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_URL, startServerIfAbsent } from './server-bootstrap.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const LIMITS = {
  smallSingleMs: 2,
  largeSingleMs: 5,
  reuseBatchMs: 2,
  plainBatchPerItemMs: 2,
};

/**
 * Gate (v): the Node-side one-time cost, measured in the shape the default
 * ships in. Plain-Node `convertHeic` rejects at the ENVIRONMENT gate (no
 * canvas) before the native chunk is ever imported — that rejection cost is
 * recorded too. The sticky-refusal path itself (realms that HAVE canvas but
 * no `createImageBitmap`: `initialize()` throws `decoder_init_failed`, the
 * realm is marked, later conversions skip native) is measured directly
 * against the built chunk: one-time import cost + refusal marking + the
 * cached second import.
 */
async function nodeGate() {
  const { readdirSync } = await import('node:fs');
  const { convertHeic } = await import('../../dist/index.mjs');
  const bytes = new Uint8Array(
    readFileSync(path.join(ROOT, 'test/fixtures/exif-orientation-6.heic'))
  );

  const out = {};
  // (a) The public-API shape in plain Node: environment-gate rejection.
  let start = performance.now();
  const error = await convertHeic(bytes, { to: 'jpeg' }).catch((e) => e);
  out.convertHeicNodeMs = performance.now() - start;
  out.convertHeicNodeCode = error instanceof Error ? error.constructor.name : typeof error;
  out.convertHeicNodeErrorCode = error && error.code;

  // (b) One-time native-chunk import + sticky refusal, measured directly.
  const nativeFile = readdirSync(path.join(ROOT, 'dist')).find(
    (name) => name.startsWith('native-') && name.endsWith('.mjs')
  );
  start = performance.now();
  const mod = await import(`../../dist/${nativeFile}`);
  out.nativeChunkImportMs = performance.now() - start;

  start = performance.now();
  try {
    await new mod.NativeHeicDecoder().initialize();
    out.nativeInitThrew = false;
  } catch (initError) {
    out.nativeInitThrew = true;
    out.nativeInitErrorCode = initError && initError.code;
  }
  out.nativeInitMs = performance.now() - start;
  // The sticky realm marking lives in the STRATEGY layer (pickDecodeStrategy
  // calls markNativeHeicRefused on a decoder_init_failed initialize), not in
  // the chunk — a direct initialize() here does not mark, and the unit suite
  // pins the strategy-level stickiness. Recorded as such.
  out.realmMarkedByDirectInitialize = mod.isNativeHeicRefused();

  // The second import is module-cached; the sticky check is O(1).
  start = performance.now();
  await import(`../../dist/${nativeFile}`);
  out.nativeChunkImportCachedMs = performance.now() - start;
  out.isRefusedCallMs = performance.now() - start;
  return out;
}

async function main() {
  const server = await startServerIfAbsent();
  let browser;
  try {
    const node = await nodeGate();
    console.log(`\n=== Node gate (v) — recorded, no threshold ===`);
    console.log(`convertHeic in plain Node : ${node.convertHeicNodeMs.toFixed(2)} ms → ${node.convertHeicNodeErrorCode} (environment gate fires before the native chunk)`);
    console.log(`native chunk import       : ${node.nativeChunkImportMs.toFixed(2)} ms one-time (cached re-import: ${node.nativeChunkImportCachedMs.toFixed(2)} ms)`);
    console.log(`native initialize()        : ${node.nativeInitMs.toFixed(2)} ms → threw=${node.nativeInitThrew} code=${node.nativeInitErrorCode}; direct-initialize marked realm=${node.realmMarkedByDirectInitialize} (the strategy layer owns sticky marking — unit-pinned)`);

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error' || msg.type() === 'warning') console.log(`[page ${msg.type()}]`, msg.text());
    });
    await page.goto(`${BASE_URL}/measure-n7.html`, { waitUntil: 'load' });
    const results = await page.evaluate(() => window.runGate());
    console.log(`\n=== Chromium gate (${results.userAgent}) ===`);
    console.log(JSON.stringify(results, null, 2));

    const checks = [
      ['(i) small single added median ≤ 2 ms', results.smallSingle.addedMedianMs, LIMITS.smallSingleMs],
      ['(ii) large single added median ≤ 5 ms', results.largeSingle.addedMedianMs, LIMITS.largeSingleMs],
      ['(iii) reuseDecoders batch added median ≤ 2 ms', results.reuseBatch.addedMedianMs, LIMITS.reuseBatchMs],
      ['(iv) plain batch added per item ≤ 2 ms', results.plainBatch.addedPerItemMs, LIMITS.plainBatchPerItemMs],
    ];
    let failed = false;
    console.log('');
    for (const [label, value, limit] of checks) {
      const pass = value <= limit;
      if (!pass) failed = true;
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}: ${value.toFixed(2)} ms (limit ${limit} ms)`);
    }
    console.log(failed ? '\nGATE FAILED — keep the default at false.' : '\nGATE PASSED — the flip ships.');
    process.exitCode = failed ? 1 : 0;
  } finally {
    if (browser) await browser.close();
    if (server) server.kill();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
