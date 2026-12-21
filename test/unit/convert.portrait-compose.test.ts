import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

const mocks = vi.hoisted(() => ({
  renderCalls: [] as unknown[][],
  renderAndEncode: vi.fn(async (...args: unknown[]) => {
    mocks.renderCalls.push(args);
    return new Blob(['rendered'], { type: 'image/png' });
  }),
}));

vi.mock('../../src/render/canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/canvas')>();
  return {
    ...actual,
    assertEncodeEnvironment: vi.fn(),
    assertEncodeCapability: vi.fn(async () => true),
    assertBackgroundColor: vi.fn(),
    renderAndEncode: mocks.renderAndEncode,
  };
});

import { convertHeic, LibheifDecoder } from '../../src/index';

describe.skipIf(!hasWasm && !isCI)('portrait composition with orientation, crop/resize, EXIF, background', () => {
  beforeEach(() => {
    mocks.renderCalls.length = 0;
    mocks.renderAndEncode.mockClear();
  });

  async function referenceDecode(bytes: Uint8Array): Promise<DecodedImage> {
    const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
    try {
      return await decoder.decode(bytes);
    } finally {
      decoder.free();
    }
  }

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

  it('composes EXIF-only orientation with portrait blur, exif editing, crop/resize, background and colorSpace', async () => {
    const bytes = readFixture('portrait-depth-exif6.heic');
    const reference = await referenceDecode(bytes);
    const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
    const crop = { x: 4, y: 2, width: 40, height: 30 };
    try {
      const result = await convertHeic(bytes, {
        to: 'png',
        portrait: { aperture: 1.4 },
        preserveExif: true,
        exif: { set: { make: 'Edited' } },
        crop,
        maxWidth: 64,
        background: '#00ff00',
        colorSpace: 'srgb',
        decoder,
      });
      expect(result).toBeInstanceOf(Blob);
    } finally {
      decoder.free();
    }

    expect(mocks.renderCalls).toHaveLength(1);
    const call = mocks.renderCalls[0];
    const rendered = call[0] as DecodedImage;
    // Stored geometry: EXIF orientation 6 is reported for renderAndEncode to
    // apply AFTER blur/crop coordinate selection; dimensions are not swapped
    // here.
    expect(rendered.width).toBe(128);
    expect(rendered.height).toBe(96);
    expect(rendered.orientation).toBe(6);
    // Blur ran on stored pixels: far top changed, near bottom sharp.
    const farTop = meanRgbDiff(reference.data, rendered.data, 128, (_x, y) => y < 24);
    const nearBottom = meanRgbDiff(reference.data, rendered.data, 128, (_x, y) => y >= 72);
    expect(farTop).toBeGreaterThan(0.5);
    expect(farTop).toBeGreaterThan(nearBottom * 3);
    // EXIF pre-pass edited Make in place before the render stage.
    expect(rendered.exif).toBeInstanceOf(Uint8Array);
    const exifText = new TextDecoder().decode(rendered.exif);
    expect(exifText).toContain('Edited');
    expect(exifText).not.toContain('Synthetic');
    // Transform/render options are forwarded unchanged after the blur.
    expect(call[1]).toBe('png');
    expect(call[2]).toBe(0.92);
    expect(call[3]).toMatchObject({ maxWidth: 64 });
    expect(call[4]).toBe(true);
    expect(call[5]).toEqual(crop);
    expect(call[6]).toBe(true);
    expect(call[7]).toBeUndefined();
    expect(call[8]).toBeUndefined();
    expect(call[9]).toEqual({ colorSpace: 'srgb', background: '#00ff00' });
  });

  it('keeps applyOrientation:false while still blurring stored EXIF-oriented pixels', async () => {
    const bytes = readFixture('portrait-depth-exif6.heic');
    const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
    try {
      await convertHeic(bytes, {
        to: 'jpeg',
        portrait: { aperture: 2 },
        applyOrientation: false,
        decoder,
      });
    } finally {
      decoder.free();
    }
    expect(mocks.renderCalls).toHaveLength(1);
    const call = mocks.renderCalls[0];
    expect((call[0] as DecodedImage).orientation).toBe(6);
    expect(call[4]).toBe(false);
  });

  it('composes container irot rotation with full-size stored blur then crop/resize/background', async () => {
    const bytes = readFixture('portrait-depth-irot90.heic');
    const reference = await referenceDecode(bytes);
    const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
    const crop = { x: 0, y: 0, width: 48, height: 64 };
    try {
      await convertHeic(bytes, {
        to: 'png',
        portrait: { aperture: 1.4 },
        crop,
        scale: 0.5,
        background: '#000000',
        decoder,
      });
    } finally {
      decoder.free();
    }
    expect(mocks.renderCalls).toHaveLength(1);
    const call = mocks.renderCalls[0];
    const rendered = call[0] as DecodedImage;
    // libheif already rotated both primary and depth to 96x128.
    expect(rendered.width).toBe(96);
    expect(rendered.height).toBe(128);
    expect(rendered.orientation).toBeUndefined();
    // Rotated depth far band is the stored-left columns: blurred; near right sharp.
    const farLeft = meanRgbDiff(reference.data, rendered.data, 96, (x) => x < 24);
    const nearRight = meanRgbDiff(reference.data, rendered.data, 96, (x) => x >= 72);
    expect(farLeft).toBeGreaterThan(0.5);
    expect(farLeft).toBeGreaterThan(nearRight * 3);
    // Blur is applied at full decoded resolution before crop/resize; the
    // geometry options ride to renderAndEncode unchanged.
    expect(call[3]).toMatchObject({ scale: 0.5 });
    expect(call[5]).toEqual(crop);
    expect(call[9]).toEqual({ colorSpace: undefined, background: '#000000' });
  });
});
