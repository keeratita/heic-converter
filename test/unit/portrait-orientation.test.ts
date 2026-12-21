import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHeicInfo, LibheifDecoder } from '../../src/index';
import { applyPortraitBlur } from '../../src/render/portrait';
import type { DecodedImage } from '../../src/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '../fixtures');
const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const hasWasm = existsSync(WASM_PATH);
const isCI = typeof process !== 'undefined' && !!process.env.CI;

const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));
const wasmBinary = (): ArrayBuffer =>
  new Uint8Array(readFileSync(WASM_PATH)).buffer as ArrayBuffer;

function meanRgbDiff(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  predicate: (x: number, y: number) => boolean
): number {
  let sum = 0;
  let count = 0;
  const height = a.length / (width * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!predicate(x, y)) continue;
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) sum += Math.abs(a[o + c] - b[o + c]);
      count += 3;
    }
  }
  return sum / count;
}

describe.skipIf(!hasWasm && !isCI)('portrait depth orientation alignment (real WASM)', () => {
  async function decodePair(name: string): Promise<{
    image: DecodedImage;
    depth: NonNullable<Awaited<ReturnType<LibheifDecoder['decodeDepth']>>>;
  }> {
    const bytes = readFixture(name);
    const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
    const image = await decoder.decode(bytes);
    const depth = await decoder.decodeDepth(bytes);
    decoder.free();
    if (depth === null) throw new Error(`${name} has no depth`);
    return { image, depth };
  }

  it('EXIF-only orientation: stored pixels + depth stay aligned, orientation is reported', async () => {
    const bytes = readFixture('portrait-depth-exif6.heic');
    const { image, depth } = await decodePair('portrait-depth-exif6.heic');
    expect(image.width).toBe(128);
    expect(image.height).toBe(96);
    expect(image.orientation).toBe(6);
    expect(image.exif).toBeInstanceOf(Uint8Array);
    expect(depth.width).toBe(64);
    expect(depth.height).toBe(48);
    // Stored depth ramp: top is far (0), bottom is near (255).
    const d = depth.data as Uint8Array;
    expect(d[0]).toBe(0);
    expect(d[10 * 64]).toBeLessThan(100);
    expect(d[30 * 64]).toBeGreaterThan(130);
    expect(d[(47 * 64)]).toBeGreaterThan(220);

    // Fix focus at the near plane (1): far stored-top pixels blur,
    // near stored-bottom pixels stay sharp. EXIF rotation is applied later by
    // renderAndEncode, so this proves the blur runs in stored coordinates.
    const blurred = applyPortraitBlur(
      { data: image.data, width: image.width, height: image.height },
      depth,
      { aperture: 1.4, focus: 1 }
    );
    const farTop = meanRgbDiff(image.data, blurred, image.width, (_x, y) => y < 24);
    const nearBottom = meanRgbDiff(image.data, blurred, image.width, (_x, y) => y >= 72);
    expect(farTop).toBeGreaterThan(0.5);
    expect(farTop).toBeGreaterThan(nearBottom * 3);

    const info = await getHeicInfo(bytes);
    expect(info).toMatchObject({
      width: 128,
      height: 96,
      orientation: 6,
      hasTransform: false,
      hasDepth: true,
      exif: { hasGps: false, make: 'Synthetic', model: 'PortraitFixture' },
      depth: { width: 64, height: 64, bitDepth: 8, simulatedAperture: 2.8 },
    });
  });

  it('irot: libheif rotates primary and depth together, so left-far depth aligns with the rotated primary', async () => {
    const bytes = readFixture('portrait-depth-irot90.heic');
    const { image, depth } = await decodePair('portrait-depth-irot90.heic');
    // Coded 128x96 primary and 64x48 depth both rotate 90 CCW.
    expect(image.width).toBe(96);
    expect(image.height).toBe(128);
    expect(image.orientation).toBeUndefined();
    expect(depth.width).toBe(48);
    expect(depth.height).toBe(64);
    // Rotated depth ramp runs left (far 0) -> right (near 255).
    const d = depth.data as Uint8Array;
    expect(d[0]).toBe(0);
    expect(d[24 * 48 + 47]).toBeGreaterThan(220);
    expect(d[0 * 48 + 47]).toBeGreaterThan(220);
    expect(d[63 * 48 + 0]).toBe(0);

    const blurred = applyPortraitBlur(
      { data: image.data, width: image.width, height: image.height },
      depth,
      { aperture: 1.4, focus: 1 }
    );
    const farLeft = meanRgbDiff(image.data, blurred, image.width, (x) => x < 24);
    const nearRight = meanRgbDiff(image.data, blurred, image.width, (x) => x >= 72);
    expect(farLeft).toBeGreaterThan(0.5);
    expect(farLeft).toBeGreaterThan(nearRight * 3);

    const info = await getHeicInfo(bytes);
    expect(info).toMatchObject({
      width: 128,
      height: 96,
      hasTransform: true,
      hasDepth: true,
    });
    expect(info?.orientation).toBeUndefined();
  });

  it('imir: vertical mirror flips primary and depth together, so blur follows the mirrored far band', async () => {
    const bytes = readFixture('portrait-depth-imir.heic');
    const { image, depth } = await decodePair('portrait-depth-imir.heic');
    expect(image.width).toBe(128);
    expect(image.height).toBe(96);
    expect(image.orientation).toBeUndefined();
    expect(depth.width).toBe(64);
    expect(depth.height).toBe(48);
    // Vertical mirror: near (255) moves to the stored top, far (0) to bottom.
    const d = depth.data as Uint8Array;
    expect(d[0]).toBeGreaterThan(220);
    expect(d[47 * 64]).toBe(0);

    const blurred = applyPortraitBlur(
      { data: image.data, width: image.width, height: image.height },
      depth,
      { aperture: 1.4, focus: 1 }
    );
    const nearTop = meanRgbDiff(image.data, blurred, image.width, (_x, y) => y < 24);
    const farBottom = meanRgbDiff(image.data, blurred, image.width, (_x, y) => y >= 63);
    expect(farBottom).toBeGreaterThan(0.5);
    expect(farBottom).toBeGreaterThan(nearTop * 3);

    const info = await getHeicInfo(bytes);
    expect(info).toMatchObject({
      width: 128,
      height: 96,
      hasTransform: true,
      hasDepth: true,
    });
    expect(info?.orientation).toBeUndefined();
  });
});
