/**
 * Portrait depth-blur performance gate (one-shot harness).
 *
 * Prerequisites: `npm run build` first (reads the built `portrait-*.mjs`
 * chunk) and Playwright Chromium installed once
 * (`npx playwright install chromium`). Run from the repo root:
 *
 *   node test/browser/measure-portrait.mjs
 *
 * Measures `applyPortraitBlur` in Chromium on a synthetic 3024×4032 RGBA
 * raster with a 576×768 8-bit disparity map (the real iPhone Portrait map
 * size). Runs on a blank script-less page (no concurrent API suite), warms
 * up once, then times three runs of the in-place production path
 * (`inPlace: true`, the mode `convertHeic` uses for owned decoders) on a
 * fresh copy prepared outside the timer. Gate: median added time ≤ 1,000 ms
 * on the dev machine. Prints median and min/max; exits non-zero on failure.
 */
import { chromium } from 'playwright';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_URL, startServerIfAbsent } from './server-bootstrap.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const LIMIT_MS = 1000;
const RUNS = 3;

async function main() {
  const portraitChunk = readdirSync(path.join(ROOT, 'dist')).find(
    (name) => name.startsWith('portrait-') && name.endsWith('.mjs')
  );
  if (!portraitChunk) {
    throw new Error('dist/portrait-*.mjs missing — run `npm run build` first');
  }
  const server = await startServerIfAbsent();
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`${BASE_URL}/measure-portrait.html`, { waitUntil: 'load' });
    const result = await page.evaluate(
      async ({ chunk, runs }) => {
        const mod = await import(`/dist/${chunk}`);
        const width = 3024;
        const height = 4032;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 4;
            data[o] = (x * 13 + y * 7) & 255;
            data[o + 1] = (x * 3 + y * 17) & 255;
            data[o + 2] = (x + y) & 255;
            data[o + 3] = 255;
          }
        }
        const depthWidth = 576;
        const depthHeight = 768;
        const depthData = new Uint8Array(depthWidth * depthHeight);
        for (let y = 0; y < depthHeight; y++) {
          for (let x = 0; x < depthWidth; x++) {
            const norm = Math.min(1, Math.max(0, (y / (depthHeight - 1)) * 0.8 + (x % 32) / 160));
            depthData[y * depthWidth + x] = Math.round(norm * 255);
          }
        }
        const depth = {
          width: depthWidth,
          height: depthHeight,
          bitDepth: 8,
          data: depthData,
          representation: 'uniform-disparity',
          dMin: 0.348389,
          dMax: 0.655762,
          scale: { intMinValue: 0, intMaxValue: 255, floatMinValue: 0.348389, floatMaxValue: 0.655762 },
        };
        // Warm up JIT/caches outside the timed runs on a disposable copy and
        // verify the renderer actually changes pixels (a no-op cannot pass).
        const warm = data.slice();
        const warmOut = mod.applyPortraitBlur({ data: warm, width, height }, depth, {
          aperture: 2.8,
          inPlace: true,
        });
        if (warmOut !== warm) throw new Error('in-place renderer returned a fresh buffer');
        let changed = false;
        for (let i = 0; i < warm.length; i += 4) {
          if (warm[i] !== data[i] || warm[i + 1] !== data[i + 1] || warm[i + 2] !== data[i + 2]) {
            changed = true;
            break;
          }
        }
        if (!changed) throw new Error('portrait blur produced unchanged pixels');
        const times = [];
        for (let i = 0; i < runs; i++) {
          // The decoded RGBA buffer already exists before blur in production,
          // so allocate each run's disposable buffer outside the timer.
          const frame = data.slice();
          const image = { data: frame, width, height };
          const t0 = performance.now();
          const out = mod.applyPortraitBlur(image, depth, { aperture: 2.8, inPlace: true });
          const ms = performance.now() - t0;
          if (out !== frame) throw new Error('in-place renderer returned a fresh buffer');
          times.push(ms);
        }
        times.sort((a, b) => a - b);
        const median = times[Math.floor(times.length / 2)];
        return {
          medianMs: median,
          minMs: times[0],
          maxMs: times[times.length - 1],
          userAgent: navigator.userAgent,
        };
      },
      { chunk: portraitChunk, runs: RUNS }
    );
    console.log(`Chromium (${result.userAgent})`);
    console.log(
      `applyPortraitBlur (in-place) 3024×4032 + 576×768 depth ×${RUNS}: median ${result.medianMs.toFixed(1)} ms ` +
        `(min ${result.minMs.toFixed(1)}, max ${result.maxMs.toFixed(1)})`
    );
    const pass = Number.isFinite(result.medianMs) && result.medianMs <= LIMIT_MS;
    console.log(
      `${pass ? 'PASS' : 'FAIL'}  median added time ≤ ${LIMIT_MS} ms: ${result.medianMs.toFixed(1)} ms`
    );
    process.exitCode = pass ? 0 : 1;
  } finally {
    if (browser) await browser.close();
    if (server) server.kill();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
