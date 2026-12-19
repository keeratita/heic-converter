/**
 * In-page measurement harness for the N7 native-first default flip.
 * Loaded by measure-n7.mjs (Playwright) at `/measure-n7.html`; exposes
 * `window.runGate()` which returns every gate number the flip decision
 * needs. Baseline = explicit `nativeDecode: false` (the pre-flip behavior);
 * flipped = absent flag (the new default posture). Same build, same page —
 * the comparison is the flag, not two artifacts.
 */
import { convertHeic, convertMany } from '/dist/index.mjs';

const SMALL = '/test/fixtures/exif-orientation-6.heic';
const LARGE = '/test/fixtures/iphone17-pro-max-udr.heic';
const BATCH_ITEMS = 12;
const BATCH_CONCURRENCY = 4;

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const fetchFixture = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fixture fetch failed: ${url} (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
};

const timeConversion = async (bytes, options) => {
  const start = performance.now();
  await convertHeic(bytes, { to: 'jpeg', ...options });
  return performance.now() - start;
};

const timeBatch = async (bytes, count, options) => {
  const start = performance.now();
  await convertMany(Array.from({ length: count }, () => bytes), {
    to: 'jpeg',
    concurrency: BATCH_CONCURRENCY,
    ...options,
  });
  return performance.now() - start;
};

window.runGate = async () => {
  const small = await fetchFixture(SMALL);
  const large = await fetchFixture(LARGE);
  const results = { userAgent: navigator.userAgent };

  // Warmup: one of each variant (JIT, caches, and any realm state settling).
  await timeConversion(small, {});
  await timeConversion(small, { nativeDecode: false });

  // (i) Single small conversion: default vs explicit false, median of 21.
  const smallDefault = [];
  const smallPinned = [];
  for (let i = 0; i < 21; i++) {
    smallDefault.push(await timeConversion(small, {}));
    smallPinned.push(await timeConversion(small, { nativeDecode: false }));
  }
  results.smallSingle = {
    defaultMedianMs: median(smallDefault),
    pinnedMedianMs: median(smallPinned),
    addedMedianMs: median(smallDefault) - median(smallPinned),
  };

  // (ii) Single 24.5 MP conversion: first-paint time, median of 5 each.
  const largeDefault = [];
  const largePinned = [];
  for (let i = 0; i < 5; i++) {
    largeDefault.push(await timeConversion(large, {}));
    largePinned.push(await timeConversion(large, { nativeDecode: false }));
  }
  results.largeSingle = {
    defaultMedianMs: median(largeDefault),
    pinnedMedianMs: median(largePinned),
    addedMedianMs: median(largeDefault) - median(largePinned),
  };

  // (iii) reuseDecoders batch (12 small items): default vs pinned. Seven
  // alternating samples — batch timings are noisy at three.
  const reuseDefault = [];
  const reusePinned = [];
  for (let i = 0; i < 7; i++) {
    reuseDefault.push(await timeBatch(small, BATCH_ITEMS, { reuseDecoders: true }));
    reusePinned.push(await timeBatch(small, BATCH_ITEMS, { reuseDecoders: true, nativeDecode: false }));
  }
  results.reuseBatch = {
    defaultMedianMs: median(reuseDefault),
    pinnedMedianMs: median(reusePinned),
    addedMedianMs: median(reuseDefault) - median(reusePinned),
  };

  // (iv) Default batch (12 items, no reuseDecoders): per-item added median.
  const plainDefault = [];
  const plainPinned = [];
  for (let i = 0; i < 7; i++) {
    plainDefault.push(await timeBatch(small, BATCH_ITEMS, {}));
    plainPinned.push(await timeBatch(small, BATCH_ITEMS, { nativeDecode: false }));
  }
  results.plainBatch = {
    defaultMedianMs: median(plainDefault),
    pinnedMedianMs: median(plainPinned),
    addedMedianMs: median(plainDefault) - median(plainPinned),
    addedPerItemMs: (median(plainDefault) - median(plainPinned)) / BATCH_ITEMS,
  };

  return results;
};
