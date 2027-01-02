import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  renderAndEncode,
  canEncodeAvif,
  assertEncodeCapability,
  createAvifCapabilityProbe,
  AVIF_INDETERMINATE_COOLDOWN_MS,
} from '../../src/render/canvas';
import type { DecodedImage, ImageFormat } from '../../src/types';

interface MockCanvasObject {
  width: number;
  height: number;
  getContext: ReturnType<typeof vi.fn>;
  toBlob: ReturnType<typeof vi.fn>;
}

const decodedImage = (width: number, height: number): DecodedImage => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(255),
});

let probe: ReturnType<typeof createAvifCapabilityProbe>;

const encode = (
  image: DecodedImage,
  format: ImageFormat,
  quality = 0.92
): Promise<Blob> =>
  renderAndEncode(
    image,
    format,
    quality,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { avifProbe: probe }
  );

// AVIF encoding is not universal, and a naive implementation would silently emit
// PNG (the spec's fallback for unknown types), so the module probes once with a
// 1×1 canvas encode and rejects with `format_unsupported` instead. The cached
// verdict is tri-state — `true` for real bytes, `false` only for a definitive
// refusal, `undefined` when indeterminate — and only `=== false` denies. Each
// test builds a fresh probe instance through the capture seam; only the
// default-wrapper test exercises the production singleton.
describe('renderAndEncode - AVIF capability probe', () => {
  let mockCtx: {
    putImageData: ReturnType<typeof vi.fn>;
    createImageData: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
    setTransform: ReturnType<typeof vi.fn>;
  };
  let createdCanvases: MockCanvasObject[];
  let toBlobCalls: Array<{ type?: string; quality?: number }>;
  let toBlobImpl: (
    index: number,
    callback: (blob: Blob | null) => void,
    type?: string,
    quality?: number
  ) => void;
  let originalDocument: typeof document;
  let originalOffscreenCanvas: typeof OffscreenCanvas;
  let originalImageData: typeof ImageData;

  beforeEach(() => {
    originalDocument = global.document;
    originalOffscreenCanvas = global.OffscreenCanvas;
    originalImageData = global.ImageData;
    probe = createAvifCapabilityProbe();

    mockCtx = {
      putImageData: vi.fn(),
      createImageData: vi.fn(),
      drawImage: vi.fn(),
      setTransform: vi.fn(),
    };
    createdCanvases = [];
    toBlobCalls = [];
    // Type-faithful default: every requested type is "supported".
    toBlobImpl = (_index, callback, type) => {
      callback(new Blob(['blobby'], { type: type ?? 'image/png' }));
    };

    global.document = {
      createElement: vi.fn(() => {
        const index = createdCanvases.length;
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: vi.fn().mockReturnValue(mockCtx),
          toBlob: vi.fn((callback, type?, quality?) => {
            toBlobCalls.push({ type, quality });
            toBlobImpl(index, callback, type, quality);
          }),
        };
        createdCanvases.push(canvas);
        return canvas as unknown as HTMLCanvasElement;
      }),
    } as unknown as typeof document;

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

  it('encodes AVIF when the canvas supports it, probing once and encoding with quality', async () => {
    const blob = await encode(decodedImage(100, 80), 'avif', 0.92);

    expect(blob.type).toBe('image/avif');
    // Call 1: probe (no quality); call 2: target encode with quality.
    expect(toBlobCalls).toEqual([
      { type: 'image/avif', quality: undefined },
      { type: 'image/avif', quality: 0.92 },
    ]);
    // Probe canvas (1×1) + target canvas.
    expect(createdCanvases).toHaveLength(2);
  });

  it('rejects with format_unsupported when the environment falls back to PNG', async () => {
    toBlobImpl = (_index, callback) => {
      callback(new Blob(['fake'], { type: 'image/png' }));
    };

    const error = await encode(decodedImage(100, 80), 'avif', 0.92).catch((e) => e);

    expect(error).toMatchObject({ code: 'format_unsupported' });
    expect(error.message).toContain('avif');
    // The probe runs before any pixel work: only the probe canvas exists and
    // exactly one `toBlob` happened.
    expect(toBlobCalls).toHaveLength(1);
    expect(createdCanvases).toHaveLength(1);
    expect(mockCtx.putImageData).not.toHaveBeenCalled();
  });

  it('treats a null-blob toBlob as indeterminate, then reports the encode failure honestly', async () => {
    // A null `toBlob` result is the spec's encoding-failure signal (tainted
    // canvas, memory pressure), not a support verdict — engines without AVIF
    // return a PNG blob instead. Caching it as `false` was the bug this pins:
    // the real encode hits the same null, so the honest verdict is
    // `render_encode_failed`.
    toBlobImpl = (_index, callback) => callback(null);

    const error = await encode(decodedImage(100, 80), 'avif', 0.92).catch((e) => e);
    expect(error).toMatchObject({ code: 'render_encode_failed' });
    // Probe canvas + target canvas: the refusal cache was never set.
    expect(createdCanvases).toHaveLength(2);
    expect(await probe.canEncode()).not.toBe(false);
  });

  it('treats a throwing probe canvas as indeterminate; the same throw surfaces at encode time', async () => {
    // The module's own contract: a canvas that throws (under memory pressure)
    // is indeterminate, never a cached refusal. With no verdict cached, the
    // real encode runs and its throw propagates unwrapped.
    toBlobImpl = () => {
      throw new Error('NotSupportedError');
    };

    const error = await encode(decodedImage(100, 80), 'avif', 0.92).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('NotSupportedError');
    expect(await probe.canEncode()).not.toBe(false);
  });

  it('caches the probe across conversions', async () => {
    await encode(decodedImage(100, 80), 'avif', 0.92);
    await encode(decodedImage(50, 50), 'avif', 0.92);

    // One probe canvas total + two target canvases.
    expect(createdCanvases).toHaveLength(3);
    // Probe once + two target encodes.
    expect(toBlobCalls).toHaveLength(3);
  });

  it('never probes for other formats', async () => {
    await encode(decodedImage(100, 80), 'jpeg', 0.92);

    expect(createdCanvases).toHaveLength(1);
    expect(toBlobCalls).toEqual([{ type: 'image/jpeg', quality: 0.92 }]);
  });

  it('defensively rejects when the final encode falls back despite a passed probe', async () => {
    let calls = 0;
    toBlobImpl = (_index, callback, type) => {
      calls += 1;
      // Probe (first call) says yes; the real encode lies and returns PNG.
      const effective = calls === 1 ? type : 'image/png';
      callback(new Blob(['blobby'], { type: effective ?? 'image/png' }));
    };

    const error = await encode(decodedImage(100, 80), 'avif', 0.92).catch((e) => e);
    expect(error).toMatchObject({ code: 'format_unsupported' });
  });

  it('re-probes after a wedged (timed-out) probe instead of caching a false negative', async () => {
    vi.useFakeTimers();
    try {
      toBlobImpl = () => {
        // Wedged engine: the `toBlob` callback never fires (backgrounded tab,
        // memory pressure). The deadline must unblock the probe.
      };
      const first = probe.canEncode();
      await vi.advanceTimersByTimeAsync(5000);
      // Indeterminate, not `false`: every awaiter of the wedged probe must not
      // be told the browser cannot encode AVIF.
      expect(await first).toBeUndefined();

      // Indeterminate verdicts are not cached as truth — once the cooldown
      // passes, a healthy next probe succeeds.
      toBlobImpl = (_index, callback) => callback(new Blob(['ok'], { type: 'image/avif' }));
      await vi.advanceTimersByTimeAsync(AVIF_INDETERMINATE_COOLDOWN_MS + 1);
      expect(await probe.canEncode()).toBe(true);
      expect(toBlobCalls.filter((call) => call.type === 'image/avif')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bursts share one starved probe window (cooldown, never a denial)', async () => {
    vi.useFakeTimers();
    try {
      toBlobImpl = () => {
        // Wedged engine, same as above — the first call pays the 5s window.
      };
      const first = probe.canEncode();
      await vi.advanceTimersByTimeAsync(5000);
      expect(await first).toBeUndefined();

      // Inside the cooldown: no re-probe (each costs a starved window) and
      // no denial (only `=== false` denies).
      toBlobImpl = (_index, callback) => callback(new Blob(['ok'], { type: 'image/avif' }));
      expect(await probe.canEncode()).toBeUndefined();
      expect(await probe.canEncode()).toBeUndefined();
      expect(toBlobCalls.filter((call) => call.type === 'image/avif')).toHaveLength(1);

      // Past the cooldown the engine gets a fresh chance.
      await vi.advanceTimersByTimeAsync(AVIF_INDETERMINATE_COOLDOWN_MS + 1);
      expect(await probe.canEncode()).toBe(true);
      expect(toBlobCalls.filter((call) => call.type === 'image/avif')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches a definitive probe result (no re-probing on repeated calls)', async () => {
    await probe.canEncode();
    await probe.canEncode();
    expect(toBlobCalls).toHaveLength(1);
  });

  it('assertEncodeCapability gates avif up-front and passes other formats through', async () => {
    toBlobImpl = (_index, callback) => callback(new Blob(['x'], { type: 'image/png' }));

    const error = await assertEncodeCapability('avif', probe).catch((e) => e);
    expect(error).toMatchObject({ code: 'format_unsupported' });
    expect(await assertEncodeCapability('jpeg')).toBeUndefined();
    // A non-`avif` format never triggers a probe; only the rejected `avif` call did.
    expect(toBlobCalls).toHaveLength(1);
  });

  it('does not reject assertEncodeCapability on an indeterminate probe', async () => {
    // A starved 1×1 encode must not fail a batch with "AVIF is not supported"
    // on a browser that supports it; the encode-time `blob.type` check decides.
    vi.useFakeTimers();
    try {
      toBlobImpl = () => {
        // Wedged engine: no callback, no rejection.
      };
      const check = assertEncodeCapability('avif', probe);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await check).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('default realm wrapper reports true and gates non-avif without probing', async () => {
    // One call through the production singleton covers the default-probe path
    // and the default argument of assertEncodeCapability; no reset needed in
    // this file because every other test injects its own probe instance.
    expect(await assertEncodeCapability('jpeg')).toBeUndefined();
    expect(toBlobCalls).toHaveLength(0);
    expect(await canEncodeAvif()).toBe(true);
    expect(toBlobCalls).toHaveLength(1);
  });

  it('does not cache a canvas-creation failure as unsupported', async () => {
    // `createCanvas` can fail transiently under memory pressure; caching that as
    // "unsupported" would deny AVIF for the rest of the page's life.
    (global.document.createElement as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('canvas allocation failed');
    });
    expect(await probe.canEncode()).toBeUndefined();

    // Indeterminate starts the cooldown; the re-probe happens once it passes.
    vi.useFakeTimers();
    try {
      await vi.advanceTimersByTimeAsync(AVIF_INDETERMINATE_COOLDOWN_MS + 1);
      expect(await probe.canEncode()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(toBlobCalls.filter((call) => call.type === 'image/avif')).toHaveLength(1);
  });
});
