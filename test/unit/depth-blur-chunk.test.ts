import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecodedImage } from '../../src/types';

// The depth pass is a lazy chunk: when it cannot be fetched the conversion
// degrades to the uniform blur and logs a one-time warning naming the
// missing file — the degradation must stay distinguishable from a
// conversion that never asked for depth-weighted blur at all.
vi.mock('../../src/render/depth-blur', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/depth-blur-XXXX.js');
});

import { renderAndEncode, __resetDepthBlurChunkWarning } from '../../src/render/canvas';

const decodedImage = (width = 2, height = 2): DecodedImage => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(255),
});

describe('depth-blur chunk degradation', () => {
  let originalDocument: typeof document;
  let originalOffscreenCanvas: typeof OffscreenCanvas;
  let originalImageData: typeof ImageData;
  let contexts: Record<string, unknown>[];

  beforeEach(() => {
    originalDocument = global.document;
    originalOffscreenCanvas = global.OffscreenCanvas;
    originalImageData = global.ImageData;
    contexts = [];
    global.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => {
          const ctx: Record<string, unknown> = {
            fillStyle: '#000000',
            filter: '',
            globalCompositeOperation: 'source-over',
            putImageData: vi.fn(),
            drawImage: vi.fn(),
            fillRect: vi.fn(),
            setTransform: vi.fn(),
            createImageData: vi.fn(),
          };
          contexts.push(ctx);
          return ctx;
        },
        toBlob: (callback: (blob: Blob | null) => void) =>
          callback(new Blob(['blob'], { type: 'image/jpeg' })),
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
    __resetDepthBlurChunkWarning();
  });

  afterEach(() => {
    global.document = originalDocument;
    global.OffscreenCanvas = originalOffscreenCanvas;
    global.ImageData = originalImageData;
    vi.restoreAllMocks();
  });

  it('degrades to the uniform blur and warns once when the chunk cannot be fetched', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const options = {
      adjustments: {
        blur: 8,
        depthMask: { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) },
      },
    };

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, options);
    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, options);

    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0] as string[])[0]).toContain('depth-blur chunk could not be loaded');
    // The fallback is a real uniform blur, not a silently unadjusted raster:
    // the source filtered draw must still carry `blur(8px)`.
    expect(contexts.some((ctx) => ctx.filter === 'blur(8px)')).toBe(true);
  });

  it('degrades to the uniform blur with a pending orientation too', async () => {
    // A pending tag 274 plus a failed chunk fetch: nothing baked a
    // display-space canvas, so the final draw still composes the orientation
    // matrix over the uniform-swept source.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await renderAndEncode(
      { ...decodedImage(), orientation: 6 },
      'jpeg',
      0.92,
      undefined,
      true,
      undefined,
      false,
      undefined,
      undefined,
      {
        adjustments: {
          blur: 8,
          depthMask: { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) },
        },
      }
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0] as string[])[0]).toContain('depth-blur chunk could not be loaded');
    const targetCtx = contexts[0] as { setTransform: ReturnType<typeof vi.fn> };
    expect(targetCtx.setTransform).toHaveBeenCalledWith(0, 1, -1, 0, 2, 0);
    expect(contexts.some((ctx) => ctx.filter === 'blur(8px)')).toBe(true);
  });
});
