import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAvifCapabilityProbe, renderAndEncode } from '../../src/render/canvas';
import { validateConvertOptions } from '../../src/validate';
import { convertHeic, convertMany, convertHeicInWorker, convertManyInWorker } from '../../src/index';
import { HeicConverterError } from '../../src/errors';
import { CANVAS_JPEG, decodedImageWithExif } from './helpers/exif-fixtures';
import type { DecodedImage } from '../../src/types';

const createMockDecodedImage = (width: number, height: number): DecodedImage => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(255),
});

// --- validation (pure, no canvas) ---

describe('maxBytes validation', () => {
  it('rejects non-positive, non-integer, and non-finite values', () => {
    const bad: unknown[] = [0, -1, 1.5, NaN, Infinity, -Infinity, '1024', null];
    for (const value of bad) {
      expect(() => validateConvertOptions({ maxBytes: value as number }), String(value)).toThrow(HeicConverterError);
      try {
        validateConvertOptions({ maxBytes: value as number });
      } catch (error) {
        expect((error as HeicConverterError).code).toBe('invalid_max_bytes');
      }
    }
  });

  it('accepts positive safe integers and skips undefined', () => {
    expect(() => validateConvertOptions({ maxBytes: 1 })).not.toThrow();
    expect(() => validateConvertOptions({ maxBytes: 1024 })).not.toThrow();
    expect(() => validateConvertOptions({ maxBytes: Number.MAX_SAFE_INTEGER })).not.toThrow();
    expect(() => validateConvertOptions({})).not.toThrow();
    expect(() => validateConvertOptions({ maxBytes: undefined })).not.toThrow();
  });

  it('rejects lossless/wrapper targets as a format conflict', () => {
    for (const to of ['png', 'svg'] as const) {
      expect(() => validateConvertOptions({ to, maxBytes: 100 })).toThrow(HeicConverterError);
      try {
        validateConvertOptions({ to, maxBytes: 100 });
      } catch (error) {
        expect((error as HeicConverterError).code).toBe('invalid_format');
      }
    }
    for (const to of ['jpeg', 'jpg', 'webp', 'avif'] as const) {
      expect(() => validateConvertOptions({ to, maxBytes: 100 })).not.toThrow();
    }
    // an omitted `to` defaults to jpeg — the search always has a lossy target
    expect(() => validateConvertOptions({ maxBytes: 100 })).not.toThrow();
  });

  it('validates quality before maxBytes (first failure wins)', () => {
    try {
      validateConvertOptions({ quality: 2, maxBytes: -1 });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as HeicConverterError).code).toBe('invalid_quality');
    }
  });
});

// --- render-stage budget search (mocked canvas, deterministic size model) ---

describe('renderAndEncode maxBytes search', () => {
  let mockCanvas: HTMLCanvasElement;
  let mockCtx: CanvasRenderingContext2D;
  let originalDocument: typeof document;
  let originalOffscreenCanvas: typeof OffscreenCanvas;
  let originalImageData: typeof ImageData;
  let toBlobCalls: number[];

  beforeEach(() => {
    originalDocument = global.document;
    originalOffscreenCanvas = global.OffscreenCanvas;
    originalImageData = global.ImageData;
    toBlobCalls = [];

    mockCtx = {
      putImageData: vi.fn(),
      createImageData: vi.fn(),
      getContext: vi.fn(),
    } as unknown as CanvasRenderingContext2D;

    mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue(mockCtx),
      toBlob: vi.fn(),
    } as unknown as HTMLCanvasElement;

    global.document = {
      createElement: vi.fn().mockReturnValue(mockCanvas),
    } as unknown as typeof document;

    // Undefined `OffscreenCanvas` forces the `HTMLCanvasElement` fallback path.
    global.OffscreenCanvas = undefined as unknown as typeof OffscreenCanvas;
    global.ImageData = class MockImageData {
      data: Uint8ClampedArray;
      width: number;
      height: number;
      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data;
        this.width = width;
        this.height = height;
      }
    } as unknown as typeof ImageData;
  });

  afterEach(() => {
    global.document = originalDocument;
    global.OffscreenCanvas = originalOffscreenCanvas;
    global.ImageData = originalImageData;
  });

  /**
   * Installs a toBlob mock whose payload length is `model(quality)` — the
   * deterministic stand-in for an encoder whose size responds to quality.
   * `jpegSkeleton` pads a structurally valid JPEG instead of raw zeros so
   * the EXIF injector accepts the output.
   */
  const installSizeModel = (model: (q: number) => number, jpegSkeleton = false): void => {
    mockCanvas.toBlob = vi.fn((callback: (blob: Blob | null) => void, type: string, quality: number) => {
      toBlobCalls.push(quality);
      // The AVIF capability probe calls toBlob without a quality argument;
      // it needs non-empty bytes to return a verdict at all ("true only for
      // real bytes"), so the probe gets a mid-range size.
      const size = Math.max(0, model(Number.isFinite(quality) ? quality : 0.5));
      const parts = jpegSkeleton
        ? [CANVAS_JPEG, new Uint8Array(Math.max(0, size - CANVAS_JPEG.length))]
        : [new Uint8Array(size)];
      callback(new Blob(parts as BlobPart[], { type }));
    });
  };

  it('passes the first encode through untouched when it fits', async () => {
    installSizeModel(() => 500);
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 1000);
    expect(result.size).toBe(500);
    expect(toBlobCalls).toEqual([0.92]);
  });

  it('searches down and returns a fitting encode within the attempt cap', async () => {
    installSizeModel((q) => Math.round(2000 * q));
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 900);
    expect(result.size).toBeLessThanOrEqual(900);
    expect(toBlobCalls.length).toBeGreaterThan(1);
    expect(toBlobCalls.length).toBeLessThanOrEqual(7);
    // every attempt after the first searches strictly below the requested quality
    expect(toBlobCalls.slice(1).every((q) => q < 0.92)).toBe(true);
  });

  it('stops at the attempt cap and returns the smallest encode when nothing fits', async () => {
    installSizeModel(() => 5000);
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 1000);
    expect(result.size).toBe(5000); // best-effort: the budget is a target, not a guarantee
    expect(toBlobCalls.length).toBe(7);
  });

  it('exits early once the quality interval converges below tolerance', async () => {
    // boundary sits inside a narrow [0.1, 0.13] interval: bisection converges
    // past the 1e-3 tolerance before the attempt cap
    installSizeModel((q) => (q <= 0.125 ? 100 : 5000));
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.13, undefined, true, undefined, false, 1000);
    expect(result.size).toBeLessThanOrEqual(1000);
    expect(toBlobCalls.length).toBeLessThan(7);
  });

  it('handles a non-monotonic encoder (size does not always follow quality)', async () => {
    installSizeModel((q) => (q < 0.5 ? 300 : 900));
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 500);
    expect(result.size).toBe(300);
    expect(result.size).toBeLessThanOrEqual(500);
  });

  it('returns the smallest produced encode when the budget is unreachable', async () => {
    installSizeModel((q) => (q < 0.5 ? 300 : 900));
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 100);
    expect(result.size).toBe(300); // nothing fits; the smallest attempt wins
    expect(toBlobCalls.length).toBe(7);
  });

  it('measures the budget on the final bytes, EXIF injection included', async () => {
    // raw first attempt fits the budget (936 ≤ 950) but the injected APP1
    // pushes it over — a pre-injection measurement would pass it through
    installSizeModel((q) => 200 + 800 * q, true);
    const result = await renderAndEncode(
      decodedImageWithExif(),
      'jpeg',
      0.92,
      undefined,
      true,
      undefined,
      true,
      950
    );
    expect(result.size).toBeLessThanOrEqual(950);
    expect(toBlobCalls.length).toBeGreaterThan(1);
  });

  it('checks abort between attempts', async () => {
    installSizeModel(() => 5000);
    const controller = new AbortController();
    controller.abort();
    await expect(
      renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 100, controller.signal)
    ).rejects.toMatchObject({ code: 'aborted' });
    // the first attempt runs before the loop's abort check
    expect(toBlobCalls.length).toBe(1);
  });

  it('skips the search when the requested quality is already at/below the floor', async () => {
    installSizeModel(() => 5000);
    const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.05, undefined, true, undefined, false, 1000);
    expect(result.size).toBe(5000);
    expect(toBlobCalls.length).toBe(1);
  });

  it('is deterministic: the same inputs produce the same search', async () => {
    installSizeModel((q) => Math.round(2000 * q));
    const run = async (): Promise<[number, number[]]> => {
      toBlobCalls = [];
      const result = await renderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 900);
      return [result.size, [...toBlobCalls]];
    };
    expect(await run()).toEqual(await run());
  });

  it('maps a failed encode-budget chunk fetch to max_bytes_load_failed', async () => {
    installSizeModel(() => 5000);
    // Fresh registry + a factory that throws: the dynamic import inside
    // renderAndEncode rejects the way a 404/CSP-blocked chunk would.
    vi.resetModules();
    vi.doMock('../../src/encode-budget', () => {
      throw new Error('simulated chunk 404');
    });
    try {
      const { renderAndEncode: freshRenderAndEncode } = await import('../../src/render/canvas');
      await expect(
        freshRenderAndEncode(createMockDecodedImage(100, 100), 'jpeg', 0.92, undefined, true, undefined, false, 1000)
      ).rejects.toMatchObject({ code: 'max_bytes_load_failed' });
    } finally {
      vi.doUnmock('../../src/encode-budget');
      vi.resetModules();
    }
  });

  it('searches webp and avif like jpeg', async () => {
    for (const format of ['webp', 'avif'] as const) {
      toBlobCalls = [];
      installSizeModel((q) => Math.round(2000 * q));
      const probe = createAvifCapabilityProbe();
      const result = await renderAndEncode(
        createMockDecodedImage(100, 100),
        format,
        0.92,
        undefined,
        true,
        undefined,
        false,
        900,
        undefined,
        { avifProbe: probe }
      );
      expect(result.size, format).toBeLessThanOrEqual(900);
      expect(result.type, format).toBe(format === 'webp' ? 'image/webp' : 'image/avif');
      // Only quality-bearing calls are target encodes (the AVIF probe calls
      // toBlob without a quality argument exactly once, for this fresh probe).
      const encodes = toBlobCalls.filter((q) => Number.isFinite(q));
      expect(encodes.length, format).toBeGreaterThan(1);
      expect(encodes.length, format).toBeLessThanOrEqual(7);
      expect(encodes[0], format).toBe(0.92);
      expect(toBlobCalls.length, format).toBe(
        encodes.length + (format === 'avif' ? 1 : 0)
      );
    }
  });
});

// --- entry points: main-thread validation before any I/O or worker boot ---

describe('entry-point maxBytes validation', () => {
  const input = new Blob(['not really heic — validation runs first']);
  const originalWorker = globalThis.Worker;

  beforeEach(() => {
    // The worker wrappers check the environment BEFORE option validation, so
    // give them a bare `Worker` global; the invalid options must reject
    // before anything is ever constructed or posted.
    globalThis.Worker = class {} as unknown as typeof Worker;
  });

  afterEach(() => {
    globalThis.Worker = originalWorker;
  });

  it('convertHeic rejects invalid_max_bytes before any I/O', async () => {
    await expect(convertHeic(input, { maxBytes: -5 })).rejects.toMatchObject({ code: 'invalid_max_bytes' });
  });

  it('convertMany rejects invalid_max_bytes', async () => {
    await expect(convertMany([input], { maxBytes: 1.5 })).rejects.toMatchObject({ code: 'invalid_max_bytes' });
  });

  it('convertHeicInWorker validates on the main thread', async () => {
    await expect(
      convertHeicInWorker(input, { workerUrl: 'http://localhost/never-loaded.js', maxBytes: 0 })
    ).rejects.toMatchObject({ code: 'invalid_max_bytes' });
  });

  it('convertManyInWorker validates on the main thread', async () => {
    await expect(
      convertManyInWorker([input], { workerUrl: 'http://localhost/never-loaded.js', maxBytes: 'big' as unknown as number })
    ).rejects.toMatchObject({ code: 'invalid_max_bytes' });
  });

  it('rejects the png/svg combination through the public API', async () => {
    await expect(convertHeic(input, { to: 'png', maxBytes: 100 })).rejects.toMatchObject({ code: 'invalid_format' });
    await expect(convertHeic(input, { to: 'svg', maxBytes: 100 })).rejects.toMatchObject({ code: 'invalid_format' });
  });
});
