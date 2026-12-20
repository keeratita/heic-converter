import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDepthBlur } from '../../src/render/depth-blur';
import type { DepthPlane } from '../../src/types';

// The depth pass is canvas-ops; the unit test fakes the canvas realm
// directly (the lazy chunk's helpers come from the eager render stage, and
// `createCanvas` goes through `document.createElement`).
const RASTER = [100, 100, 100, 255];
const BLURRED = [200, 200, 200, 255];

function makeImageData(w: number, h: number, fill: number[]): ImageData {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data.set(fill, i * 4);
  }
  return { width: w, height: h, data } as unknown as ImageData;
}

const plane = (values: number[]): DepthPlane => ({
  width: 2,
  height: 2,
  count: 1,
  stride: 2,
  representation: 1,
  plane: new Uint8Array(values),
});

describe('applyDepthBlur — the container depth plane', () => {
  let originalDocument: typeof document;
  let originalImageData: typeof ImageData;
  let blurredCtx: { filter: string; drawImage: ReturnType<typeof vi.fn>; getImageData: () => ImageData };
  let putImageData: ReturnType<typeof vi.fn>;
  let canvasQueue: unknown[];

  beforeEach(() => {
    originalDocument = global.document;
    originalImageData = global.ImageData;
    global.ImageData = class MockImageData {
      width: number;
      height: number;
      data: Uint8ClampedArray;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
        this.data = new Uint8ClampedArray(w * h * 4);
      }
    } as unknown as typeof ImageData;
    putImageData = vi.fn();
    blurredCtx = {
      filter: '',
      drawImage: vi.fn(),
      getImageData: () => makeImageData(2, 2, BLURRED),
    };
    // createElement order in the plane path: blurred layer, then (with a
    // matte) the scaled mask canvas and the native mask canvas.
    canvasQueue = [
      { width: 0, height: 0, getContext: () => blurredCtx },
      {
        width: 0,
        height: 0,
        getContext: () => ({
          filter: '',
          putImageData: vi.fn(),
          drawImage: vi.fn(),
          getImageData: () => makeImageData(2, 2, [0, 0, 0, 255]),
        }),
      },
      {
        width: 0,
        height: 0,
        getContext: () => ({ filter: '', putImageData: vi.fn(), drawImage: vi.fn() }),
      },
    ];
    global.document = {
      createElement: () =>
        canvasQueue.shift() ?? {
          // Fallback once the scripted queue drains: an opaque-alpha context,
          // enough for the mask branches that only read alpha.
          width: 0,
          height: 0,
          getContext: () => ({
            filter: '',
            putImageData: vi.fn(),
            drawImage: vi.fn(),
            getImageData: () => makeImageData(2, 2, [0, 0, 0, 255]),
          }),
        },
    } as unknown as typeof document;
  });

  afterEach(() => {
    global.document = originalDocument;
    global.ImageData = originalImageData;
  });

  it('grades per pixel: sharp where depth equals the focus, blurred where it diverges', () => {
    // 2×2 target; depth plane near at top-left, far elsewhere; the default
    // focus (center) samples the far value, so the far pixel stays sharp and
    // the near pixel takes the full blur.
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, plane([255, 0, 0, 0]));

    expect(blurredCtx.filter).toBe('blur(8px)');
    const out = putImageData.mock.calls[0][0] as ImageData;
    expect(Array.from(out.data.slice(12, 16))).toEqual(RASTER); // (1,1) sharp
    expect(Array.from(out.data.slice(0, 4))).toEqual(BLURRED); // (0,0) blurred
  });

  it('preserves the raster alpha — the blur edge transparency must not leak', () => {
    // The blur filter's kernel samples outside the raster at the canvas edges,
    // so the blurred layer carries reduced alpha there (measured mean ~248/255,
    // dipping to ~64 at the border on a real frame). The mix must keep the
    // raster's own alpha, or the JPEG encoder composites the translucent
    // pixels over black and darkens the whole frame.
    blurredCtx.getImageData = () => makeImageData(2, 2, [200, 200, 200, 40]);
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, plane([255, 0, 0, 0]));

    const out = putImageData.mock.calls[0][0] as ImageData;
    // (0,0) takes the full blur: RGB mixed to the blurred layer's 200, but the
    // alpha stays the raster's 255 (never the blurred layer's 40).
    expect(Array.from(out.data.slice(0, 3))).toEqual([200, 200, 200]);
    expect(Array.from(out.data.slice(3, 4))).toEqual([255]);
    // (1,1) stays sharp: untouched RGB and alpha.
    expect(Array.from(out.data.slice(12, 16))).toEqual(RASTER);
  });

  it('moves the focus plane with the focus option', () => {
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    applyDepthBlur(
      ctx as never,
      { width: 2, height: 2 } as never,
      { blur: 8, focus: { x: 0, y: 0 } },
      plane([255, 0, 0, 0])
    );
    const out = putImageData.mock.calls[0][0] as ImageData;
    expect(Array.from(out.data.slice(0, 4))).toEqual(RASTER); // (0,0) sharp now
    expect(Array.from(out.data.slice(12, 16))).toEqual(BLURRED);
  });

  it('maps an unavailable context in the plane path to render_encode_failed', async () => {
    // The blurred layer's context is unavailable: the same typed error the
    // other canvas guards pin.
    global.document = {
      createElement: () => ({ width: 0, height: 0, getContext: () => null }),
    } as unknown as typeof document;
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    await expect(
      Promise.resolve().then(() =>
        applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, plane([255, 0, 0, 0]))
      )
    ).rejects.toMatchObject({ code: 'render_encode_failed' });
  });

  it('maps unavailable matte contexts to render_encode_failed', async () => {
    // Masked matte path: first the scaled mask context, then the native one.
    for (const hole of [1, 2]) {
      const fakes = [
        { width: 0, height: 0, getContext: () => blurredCtx },
        { width: 0, height: 0, getContext: () => null },
        { width: 0, height: 0, getContext: () => null },
      ];
      fakes[hole] = {
        width: 0,
        height: 0,
        getContext: () => ({
          filter: '',
          putImageData: vi.fn(),
          drawImage: vi.fn(),
          getImageData: () => makeImageData(2, 2, [0, 0, 0, 255]),
        }),
      };
      global.document = { createElement: () => fakes.shift() ?? fakes[0] } as unknown as typeof document;
      putImageData.mockClear();
      const ctx = {
        filter: '',
        getImageData: () => makeImageData(2, 2, RASTER),
        putImageData,
      };
      await expect(
        Promise.resolve().then(() =>
          applyDepthBlur(
            ctx as never,
            { width: 2, height: 2 } as never,
            { blur: 8, depthMask: { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) } },
            plane([255, 0, 0, 0])
          )
        )
      ).rejects.toMatchObject({ code: 'render_encode_failed' });
    }
  });

  it('grades a degenerate plane (single value) without dividing by zero', () => {
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    // span === 0 falls back to 1: every pixel grades off the focus delta.
    expect(() =>
      applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, plane([7, 7, 7, 7]))
    ).not.toThrow();
    const calls = putImageData.mock.calls;
    const out = calls[calls.length - 1][0] as ImageData;
    expect(Array.from(out.data.slice(12, 16))).toEqual(RASTER);
  });

  it('protects the subject when a painted matte rides along', () => {
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    applyDepthBlur(
      ctx as never,
      { width: 2, height: 2 } as never,
      {
        blur: 8,
        depthMask: { width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) },
      },
      plane([255, 0, 0, 0])
    );
    const out = putImageData.mock.calls[0][0] as ImageData;
    // Fully-opaque matte: weight × (1 − 1) = 0 everywhere — the raster
    // survives untouched even though the depth plane would blur it.
    expect(Array.from(out.data.slice(0, 4))).toEqual(RASTER);
    expect(Array.from(out.data.slice(12, 16))).toEqual(RASTER);

    // The clamped-view mask branch: a Uint8ClampedArray mask passes through
    // untouched (the copy branch is the Uint8Array row above).
    putImageData.mockClear();
    applyDepthBlur(
      ctx as never,
      { width: 2, height: 2 } as never,
      {
        blur: 8,
        depthMask: { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) },
      },
      plane([255, 0, 0, 0])
    );
    const clamped = putImageData.mock.calls[0][0] as ImageData;
    expect(Array.from(clamped.data.slice(12, 16))).toEqual(RASTER);
  });

  it('ignores the plane under depthSource: mask and no-ops without a mask', () => {
    // `'mask'` forces the painted matte: the plane must not grade, and with
    // no mask there is nothing to do (the render stage would have kept the
    // uniform sweep, so this path is defence in depth).
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    putImageData.mockClear();
    applyDepthBlur(
      ctx as never,
      { width: 2, height: 2 } as never,
      { blur: 8, depthSource: 'mask' },
      plane([255, 0, 0, 0])
    );
    expect(putImageData).not.toHaveBeenCalled();
  });

  it('no-ops when neither a plane nor a mask is present', () => {
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    for (const badPlane of [null, plane([1, 2, 3, 4])]) {
      if (badPlane !== null) {
        badPlane.width = 0;
      }
      putImageData.mockClear();
      applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, badPlane);
      expect(putImageData).not.toHaveBeenCalled();
    }
  });

  it('indexes 16-bit planes by element, not by byte stride', () => {
    // 2×2 Uint16 plane: stride is 4 BYTES (2 elements per row). Near at
    // top-left, far elsewhere — same grade as the 8-bit twin above.
    const ctx = {
      filter: '',
      getImageData: () => makeImageData(2, 2, RASTER),
      putImageData,
    };
    putImageData.mockClear();
    const wide: DepthPlane = {
      width: 2,
      height: 2,
      count: 1,
      stride: 4,
      representation: 1,
      plane: new Uint16Array([65535, 0, 0, 0]),
    };
    applyDepthBlur(ctx as never, { width: 2, height: 2 } as never, { blur: 8 }, wide);
    const out = putImageData.mock.calls[0][0] as ImageData;
    expect(Array.from(out.data.slice(0, 4))).toEqual(BLURRED);
    expect(Array.from(out.data.slice(12, 16))).toEqual(RASTER);
  });
});
