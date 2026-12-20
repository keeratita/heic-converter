import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderAndEncode, assertBackgroundColor } from '../../src/render/canvas';
import { HeicConverterError } from '../../src/errors';
import type { DecodedImage } from '../../src/types';

// Canvas-realm mocks: `document.createElement` yields independent canvases
// (target first, source second on the composite path), each with its own
// context spy; `OffscreenCanvas` is undefined so the HTMLCanvasElement path
// runs. The shared context emulates the one behavior the canary gate depends
// on: an unparsable `fillStyle` assignment leaves the previous value.

interface MockContext {
  fillStyle: string;
  filter: string;
  globalCompositeOperation: string;
  fillRect: ReturnType<typeof vi.fn>;
  putImageData: ReturnType<typeof vi.fn>;
  createImageData: ReturnType<typeof vi.fn>;
  getImageData: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  setTransform: ReturnType<typeof vi.fn>;
}

interface MockCanvasObject {
  width: number;
  height: number;
  getContext: ReturnType<typeof vi.fn>;
  toBlob: ReturnType<typeof vi.fn>;
}

const decodedImage = (width = 2, height = 2): DecodedImage => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(255),
});

// The mock's CSS-color acceptance: the same shape a real engine validates
// loosely (hex, rgb()/rgba(), a few named colors); everything else is
// "unparsable" and leaves fillStyle unchanged.
const VALID_COLOR =
  /^(#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|rgba?\(\s*[\d.,%\s]+\)$|white$|black$|red$|transparent$)/;

const makeContext = (calls?: string[]): MockContext => {
  let fillStyle = '#000000';
  const ctx: MockContext = {
    get fillStyle() {
      return fillStyle;
    },
    set fillStyle(value: string) {
      // An invalid assignment is ignored, exactly like the real property.
      if (VALID_COLOR.test(value)) fillStyle = value;
    },
    filter: '',
    globalCompositeOperation: 'source-over',
    fillRect: vi.fn(() => calls?.push('fillRect')),
    putImageData: vi.fn(() => calls?.push('putImageData')),
    createImageData: vi.fn((w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) })),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    })),
    drawImage: vi.fn(() => calls?.push('drawImage')),
    setTransform: vi.fn(() => calls?.push('setTransform')),
  } as unknown as MockContext;
  return ctx;
};

describe('assertBackgroundColor — pre-decode semantic gate', () => {
  let originalDocument: typeof document;
  let originalOffscreenCanvas: typeof OffscreenCanvas;
  let originalImageData: typeof ImageData;
  let createdCanvases: MockCanvasObject[];

  beforeEach(() => {
    originalDocument = global.document;
    originalOffscreenCanvas = global.OffscreenCanvas;
    originalImageData = global.ImageData;
    createdCanvases = [];
    global.document = {
      createElement: vi.fn(() => {
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: vi.fn(() => makeContext()),
          toBlob: vi.fn(),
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

  it('no-ops for an absent background (no canvas created)', () => {
    assertBackgroundColor(undefined);
    expect(createdCanvases).toHaveLength(0);
  });

  it.each(['#000', 'white', 'rgb(10 20 30)', 'rgba(0, 0, 0, 0.5)', 'transparent'])(
    'accepts the valid color %s',
    (color) => {
      expect(() => assertBackgroundColor(color)).not.toThrow();
      expect(createdCanvases).toHaveLength(1);
      // The throwaway canvas is released (HTMLCanvasElement path zeroes it).
      expect(createdCanvases[0].width).toBe(0);
    }
  );

  it.each(['#f0f1f2', '#e0e1e2', '#d0d1d2'])(
    'accepts %s (canary-equal and non-canary colors alike)',
    (color) => {
      // The invariant: a valid candidate's serialization equals at most ONE
      // distinct canary, so at least one iteration moves fillStyle off the
      // canary — including a candidate that EQUALS the first canary.
      expect(() => assertBackgroundColor(color)).not.toThrow();
    }
  );

  it.each(['not-a-color', '#12345', 'rgb(10 20 30', 'blueish', '42'])(
    'rejects the unparsable color %s with invalid_input',
    (color) => {
      const error = (() => {
        try {
          assertBackgroundColor(color);
          return null;
        } catch (e) {
          return e;
        }
      })();
      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('invalid_input');
      expect((error as Error).message).toContain('background must be a non-empty CSS color');
    }
  );

  it('maps a context-unavailable realm to render_encode_failed', () => {
    global.document = {
      createElement: vi.fn(() => ({
        width: 0,
        height: 0,
        getContext: vi.fn(() => null),
        toBlob: vi.fn(),
      })),
    } as unknown as typeof document;
    const error = (() => {
      try {
        assertBackgroundColor('#000');
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(HeicConverterError);
    expect((error as HeicConverterError).code).toBe('render_encode_failed');
  });
});

describe('renderAndEncode — render options bag', () => {
  let mockCtx: MockContext;
  let createdCanvases: MockCanvasObject[];
  let contextResults: unknown[];
  let toBlobImpl: (
    callback: (blob: Blob | null) => void,
    type?: string,
    quality?: number
  ) => void;
  let callOrder: string[];
  let originalDocument: typeof document;
  let originalOffscreenCanvas: typeof OffscreenCanvas;
  let originalImageData: typeof ImageData;

  beforeEach(() => {
    originalDocument = global.document;
    originalOffscreenCanvas = global.OffscreenCanvas;
    originalImageData = global.ImageData;
    createdCanvases = [];
    contextResults = [];
    callOrder = [];
    mockCtx = makeContext(callOrder);
    toBlobImpl = (callback) => callback(new Blob(['blob'], { type: 'image/jpeg' }));
    global.document = {
      createElement: vi.fn(() => {
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: vi.fn().mockImplementation(() => {
            if (contextResults.length > 0) return contextResults.shift();
            return mockCtx;
          }),
          toBlob: vi.fn((callback, type?, quality?) => toBlobImpl(callback, type, quality)),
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
      constructor(
        dataOrWidth: Uint8ClampedArray | number,
        widthOrHeight: number,
        height?: number
      ) {
        if (typeof dataOrWidth === 'number') {
          // The depth plane path constructs `new ImageData(w, h)`.
          this.width = dataOrWidth;
          this.height = widthOrHeight;
          this.data = new Uint8ClampedArray(dataOrWidth * widthOrHeight * 4);
        } else {
          this.data = dataOrWidth;
          this.width = widthOrHeight;
          this.height = height as number;
        }
      }
    } as unknown as typeof ImageData;
  });

  afterEach(() => {
    global.document = originalDocument;
    global.OffscreenCanvas = originalOffscreenCanvas;
    global.ImageData = originalImageData;
  });

  it('passes the color space through the context-creation settings, not the constructor', async () => {
    // HTMLCanvasElement path: the constructor shape is (createElement, w, h)
    // — no settings there — and getContext receives the settings object.
    const getContextSpies: ReturnType<typeof vi.fn>[] = [];
    global.document = {
      createElement: vi.fn(() => {
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: vi.fn(() => {
            getContextSpies.push(canvas.getContext as ReturnType<typeof vi.fn>);
            return mockCtx;
          }),
          toBlob: vi.fn((callback) => toBlobImpl(callback)),
        };
        createdCanvases.push(canvas);
        return canvas as unknown as HTMLCanvasElement;
      }),
    } as unknown as typeof document;

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      colorSpace: 'display-p3',
    });
    expect(getContextSpies).toHaveLength(1);
    expect(getContextSpies[0]).toHaveBeenCalledWith('2d', { colorSpace: 'display-p3' });
  });

  it('passes the color space through getContext on OffscreenCanvas too (constructor stays (w, h))', async () => {
    const ctorArgs: unknown[][] = [];
    const settingsSeen: unknown[] = [];
    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        ctorArgs.push([w, h]);
        this.width = w;
        this.height = h;
      }
      getContext(_type: string, settings?: unknown) {
        settingsSeen.push(settings);
        return mockCtx;
      }
      convertToBlob = vi.fn(
        async (options?: { type?: string }) =>
          new Blob(['blob'], { type: options?.type ?? 'image/jpeg' })
      );
    }
    global.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;

    const decoded: DecodedImage = { ...decodedImage(), orientation: 6 };
    await renderAndEncode(decoded, 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      colorSpace: 'display-p3',
    });
    // Both canvases of the conversion share the requested space; the
    // constructor never sees settings.
    expect(ctorArgs).toEqual([
      [2, 2],
      [2, 2],
    ]);
    expect(settingsSeen).toEqual([{ colorSpace: 'display-p3' }, { colorSpace: 'display-p3' }]);
  });

  it('keeps the plain getContext("2d") shape when no color space is requested', async () => {
    const getContextSpy = vi.fn(() => mockCtx);
    global.document = {
      createElement: vi.fn(() => {
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: getContextSpy,
          toBlob: vi.fn((callback) => toBlobImpl(callback)),
        };
        createdCanvases.push(canvas);
        return canvas as unknown as HTMLCanvasElement;
      }),
    } as unknown as typeof document;

    await renderAndEncode(decodedImage(), 'jpeg', 0.92);
    expect(getContextSpy).toHaveBeenCalledWith('2d');
  });

  it('composites the raster over the background on the source-canvas path', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      background: '#000',
    });

    // The matte fills the POST-transform target geometry first, then the
    // source draws over it; putImageData lands on the SOURCE context (the
    // direct-write fast path would overwrite the matte).
    expect(callOrder).toEqual(['putImageData', 'fillRect', 'drawImage']);
    expect(targetCtx.fillStyle).toBe('#000');
    expect(targetCtx.fillRect).toHaveBeenCalledWith(0, 0, 2, 2);
    expect(sourceCtx.putImageData).toHaveBeenCalledOnce();
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
  });

  it('applies the adjustments as a filtered draw at native resolution', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 4, brightness: 1.2 },
    });

    // putImageData ignores ctx.filter, so the raster lands on a scratch
    // canvas and the SOURCE context draws it through with the filter set —
    // at identity scale, so the blur radius is source-pixels. The target
    // then draws the tuned source; putImageData never touches the target.
    expect(callOrder).toEqual(['putImageData', 'drawImage', 'drawImage']);
    expect(sourceCtx.filter).toBe('blur(4px) brightness(1.2)');
    expect(scratchCtx.putImageData).toHaveBeenCalledOnce();
    expect(scratchCtx.drawImage).not.toHaveBeenCalled();
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
    expect(targetCtx.drawImage).toHaveBeenCalledOnce();
  });

  it('runs the depth pass as canvas ops: feather, blurred layer, masked sharp overlay', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const maskNativeCtx = makeContext(callOrder);
    const maskCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    const sharpCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, maskNativeCtx, maskCtx, blurredCtx, sharpCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: {
        blur: 8,
        depthMask: { width: 1, height: 1, data: new Uint8ClampedArray([255, 255, 255, 255]) },
        depthFalloff: 12,
      },
    });

    // The feather and the depth radius are filter assignments on their own
    // contexts; the sharp overlay is masked with destination-in; the raster
    // lands on the scratch canvas for the filtered draw.
    expect(maskCtx.filter).toBe('blur(12px)');
    expect(blurredCtx.filter).toBe('blur(8px)');
    expect(sharpCtx.globalCompositeOperation).toBe('destination-in');
    expect(maskNativeCtx.putImageData).toHaveBeenCalledOnce();
    expect(scratchCtx.putImageData).toHaveBeenCalledOnce();
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
  });

  it('defaults the depth falloff when the bag omits it', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const maskNativeCtx = makeContext(callOrder);
    const maskCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    const sharpCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, maskNativeCtx, maskCtx, blurredCtx, sharpCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 4, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
    });

    expect(maskCtx.filter).toBe('blur(48px)');
  });

  it('maps an unavailable context in the depth pass to render_encode_failed', async () => {
    // Every getContext in the depth pass guards its context; a hole at each
    // position must map to the same typed error (the queues below leave the
    // earlier contexts real so the pass reaches the guarded site).
    for (const hole of [3, 4, 5, 6]) {
      const contexts = Array.from({ length: 7 }, () => makeContext(callOrder));
      contextResults = contexts.map((ctx, i) => (i === hole ? undefined : ctx));
      await expect(
        renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
          adjustments: { blur: 4, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
        })
      ).rejects.toMatchObject({ code: 'render_encode_failed' });
    }
  });

  it('skips the depth pass when the depth dial sits at zero', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 0, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
    });

    // No depth canvases were created: the queue stayed three deep and the
    // remaining getContext calls fell through to the default context.
    expect(contextResults).toHaveLength(0);
    expect(scratchCtx.filter).toBe('');
  });

  it('skips the depth pass when the bag carries a mask but no blur dial', async () => {
    // `blur` undefined must not trip the `?? 0` arm into the pass: no mask,
    // no dial, nothing to composite.
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
    });

    expect(contextResults).toHaveLength(0);
    expect(scratchCtx.filter).toBe('');
  });

  it('runs the plane path from a usable depth plane and omits the uniform blur filter', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, blurredCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 8, brightness: 1.2 },
      depthPlane: {
        width: 2,
        height: 2,
        count: 1,
        stride: 2,
        representation: 1,
        plane: new Uint8Array([255, 0, 0, 0]),
      },
    });

    // No mask on the bag: the container plane alone arms the depth pass.
    // `blur` is its outer radius, not a uniform filter component.
    expect(sourceCtx.filter).toBe('brightness(1.2)');
    expect(blurredCtx.filter).toBe('blur(8px)');
    // The pass grades the FULL-RESOLUTION raster on the source context —
    // before any crop/resize transform.
    expect(sourceCtx.getImageData).toHaveBeenCalledWith(0, 0, 2, 2);
    expect(sourceCtx.putImageData).toHaveBeenCalledOnce();
  });

  it('grades the depth pass on the display-space canvas when orientation is pending', async () => {
    // A pending tag 274: the pass must run on the DISPLAY-oriented raster so
    // the focus tap and the plane stay display-aligned, and the final draw
    // drops the (now baked-in) orientation matrix.
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const displayCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, displayCtx, blurredCtx];
    const decoded: DecodedImage = { ...decodedImage(4, 2), orientation: 6 };

    await renderAndEncode(decoded, 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 8 },
      depthPlane: {
        width: 2,
        height: 2,
        count: 1,
        stride: 2,
        representation: 1,
        plane: new Uint8Array([255, 0, 0, 0]),
      },
    });

    // The display canvas carries the orientation matrix, and the depth pass
    // grades IT (not the stored-orientation source).
    expect(displayCtx.setTransform).toHaveBeenCalledWith(0, 1, -1, 0, 2, 0);
    expect(blurredCtx.filter).toBe('blur(8px)');
    expect(displayCtx.getImageData).toHaveBeenCalledWith(0, 0, 2, 4);
    expect(displayCtx.putImageData).toHaveBeenCalledOnce();
    // The final draw composes crop/resize only — orientation identity.
    expect(targetCtx.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    expect(sourceCtx.putImageData).not.toHaveBeenCalled();
  });

  it('maps an unavailable display-space context to render_encode_failed', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    // The fourth getContext (the display-space canvas) yields undefined —
    // the same typed error the other context-unavailable guards pin.
    contextResults = [targetCtx, sourceCtx, scratchCtx, undefined];
    const decoded: DecodedImage = { ...decodedImage(4, 2), orientation: 6 };

    await expect(
      renderAndEncode(decoded, 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
        adjustments: { blur: 8 },
        depthPlane: {
          width: 2,
          height: 2,
          count: 1,
          stride: 2,
          representation: 1,
          plane: new Uint8Array([255, 0, 0, 0]),
        },
      })
    ).rejects.toMatchObject({ code: 'render_encode_failed' });
  });

  it('drops the orientation matrix when the depth pass baked it in', async () => {
    // With crop + resize on top of a pending orientation, the display-space
    // pass output feeds a crop/resize-only transform (the orientation is
    // already applied at full resolution).
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const displayCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, displayCtx, blurredCtx];
    const decoded: DecodedImage = { ...decodedImage(4, 2), orientation: 6 };

    await renderAndEncode(
      decoded,
      'jpeg',
      0.92,
      { scale: 0.5 },
      true,
      { x: 0, y: 0, width: 2, height: 4 },
      false,
      undefined,
      undefined,
      {
        adjustments: { blur: 8 },
        depthPlane: {
          width: 2,
          height: 2,
          count: 1,
          stride: 2,
          representation: 1,
          plane: new Uint8Array([255, 0, 0, 0]),
        },
      }
    );

    // Display canvas 2×4 → crop 2×4 → scale 0.5 → target 1×2.
    expect(displayCtx.setTransform).toHaveBeenCalledWith(0, 1, -1, 0, 2, 0);
    expect(targetCtx.setTransform).toHaveBeenCalledWith(0.5, 0, 0, 0.5, 0, 0);
  });

  it('ignores the plane when depthSource is mask — uniform blur stays in the filter', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 8, depthSource: 'mask' },
      depthPlane: {
        width: 2,
        height: 2,
        count: 1,
        stride: 2,
        representation: 1,
        plane: new Uint8Array([255, 0, 0, 0]),
      },
    });

    expect(sourceCtx.filter).toBe('blur(8px)');
    expect(targetCtx.getImageData).not.toHaveBeenCalled();
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
  });

  it('grades a plane with a painted matte as extra subject protection', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    const maskCtx = makeContext(callOrder);
    const maskNativeCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, blurredCtx, maskCtx, maskNativeCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 4, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
      depthPlane: {
        width: 2,
        height: 2,
        count: 1,
        stride: 2,
        representation: 1,
        plane: new Uint8Array([0, 0, 255, 255]),
      },
    });

    expect(sourceCtx.filter).toBe('');
    expect(sourceCtx.putImageData).toHaveBeenCalledOnce();
    expect(maskNativeCtx.putImageData).toHaveBeenCalledOnce();
  });

  it('falls back to the painted matte when the plane is malformed', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    const maskNativeCtx = makeContext(callOrder);
    const maskCtx = makeContext(callOrder);
    const blurredCtx = makeContext(callOrder);
    const sharpCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx, maskNativeCtx, maskCtx, blurredCtx, sharpCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 4, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } },
      depthPlane: {
        width: 2,
        height: 2,
        count: 1,
        stride: 2,
        representation: 1,
        plane: new Uint8Array(1),
      },
    });

    // The malformed plane is rejected before the depth pass; the painted
    // matte remains the source, so the mask ramp (not the plane mix) runs.
    expect(sourceCtx.filter).toBe('');
    expect(maskCtx.filter).toBe('blur(48px)');
    expect(blurredCtx.filter).toBe('blur(4px)');
    expect(maskNativeCtx.putImageData).toHaveBeenCalledOnce();
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
  });

  it('falls through to the uniform sweep for a zero-dimension plane', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 8 },
      depthPlane: {
        width: 0,
        height: 0,
        count: 1,
        stride: 0,
        representation: -1,
        plane: new Uint8Array(0),
      },
    });

    expect(sourceCtx.filter).toBe('blur(8px)');
    expect(targetCtx.putImageData).not.toHaveBeenCalled();
  });

  it('maps an unavailable scratch context to render_encode_failed', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    // The third getContext (the scratch canvas) yields undefined — the same
    // realm shape the other context-unavailable guards pin.
    contextResults = [targetCtx, sourceCtx, undefined];

    await expect(
      renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
        adjustments: { blur: 2 },
      })
    ).rejects.toMatchObject({ code: 'render_encode_failed' });
  });

  it('sets no filter for an all-default adjustments bag', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    const scratchCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx, scratchCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      adjustments: { blur: 0, brightness: 1, contrast: 1, saturation: 1 },
    });

    expect(sourceCtx.filter).toBe('');
    expect(callOrder).toEqual(['putImageData', 'drawImage', 'drawImage']);
  });

  it('fills before the orientation transform (device-space fill)', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx];
    const decoded: DecodedImage = { ...decodedImage(), orientation: 6 };

    await renderAndEncode(decoded, 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      background: 'white',
    });
    expect(callOrder).toEqual(['putImageData', 'fillRect', 'setTransform', 'drawImage']);
  });

  it('fills the post-crop and post-resize target geometry', async () => {
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx];

    await renderAndEncode(
      decodedImage(4, 4),
      'jpeg',
      0.92,
      { scale: 0.5 },
      true,
      { x: 1, y: 1, width: 2, height: 2 },
      false,
      undefined,
      undefined,
      { background: '#000' }
    );
    // Crop 2×2 → resize scale 0.5 → 1×1 target.
    expect(targetCtx.fillRect).toHaveBeenCalledWith(0, 0, 1, 1);
  });

  it('keeps the direct-write fast path when no background is set', async () => {
    await renderAndEncode(decodedImage(), 'jpeg', 0.92);
    expect(callOrder).toEqual(['putImageData']);
    expect(mockCtx.fillStyle).toBe('#000000');
  });

  it('fills once even when the maxBytes search re-encodes', async () => {
    let attempts = 0;
    toBlobImpl = (callback) => {
      attempts++;
      // Shrink past the budget on the second attempt so the search ends.
      callback(new Blob(['x'.repeat(attempts >= 2 ? 10 : 1000)], { type: 'image/jpeg' }));
    };
    const targetCtx = makeContext(callOrder);
    const sourceCtx = makeContext(callOrder);
    contextResults = [targetCtx, sourceCtx];

    await renderAndEncode(decodedImage(), 'jpeg', 0.92, undefined, true, undefined, false, 50, undefined, {
      background: '#000',
    });
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(targetCtx.fillRect).toHaveBeenCalledOnce();
    expect(sourceCtx.putImageData).toHaveBeenCalledOnce();
  });

  it('tags every canvas of the conversion with the requested color space', async () => {
    const targetGetContext = vi.fn(() => {
      if (contextResults.length > 0) return contextResults.shift();
      return mockCtx;
    });
    const sourceGetContext = vi.fn(() => mockCtx);
    contextResults = [mockCtx];
    const canvases: MockCanvasObject[] = [];
    global.document = {
      createElement: vi.fn(() => {
        const canvas: MockCanvasObject = {
          width: 0,
          height: 0,
          getContext: canvases.length === 0 ? targetGetContext : sourceGetContext,
          toBlob: vi.fn((callback) => toBlobImpl(callback)),
        };
        canvases.push(canvas);
        return canvas as unknown as HTMLCanvasElement;
      }),
    } as unknown as typeof document;
    const decoded: DecodedImage = { ...decodedImage(), orientation: 3 };

    await renderAndEncode(decoded, 'jpeg', 0.92, undefined, true, undefined, false, undefined, undefined, {
      colorSpace: 'display-p3',
      background: '#000',
    });
    expect(targetGetContext).toHaveBeenCalledWith('2d', { colorSpace: 'display-p3' });
    expect(sourceGetContext).toHaveBeenCalledWith('2d', { colorSpace: 'display-p3' });
  });
});
