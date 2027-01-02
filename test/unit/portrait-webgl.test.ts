import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPortraitPreview as createPortraitPreviewFromEntry,
  HeicConverterError,
} from '../../src/index';
import {
  createPortraitPreview,
  renderPortraitWebGL,
} from '../../src/render/portrait-webgl';
import { applyPortraitBlur } from '../../src/render/portrait';
import type { DecodedDepth, DecodedImage, DecodedMatte } from '../../src/types';
import { MATTE_FOCUS_RELIEF_FACTOR } from '../../src/render/portrait-optics';

function makeImage(width = 8, height = 8): DecodedImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = (i * 3) & 255;
    data[i + 1] = (i * 5) & 255;
    data[i + 2] = (i * 7) & 255;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

function makeDepth(width = 4, height = 4, bitDepth: 8 | 16 = 8): DecodedDepth {
  const data =
    bitDepth === 8 ? new Uint8Array(width * height) : new Uint16Array(width * height);
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.round((i / Math.max(1, data.length - 1)) * (bitDepth === 8 ? 255 : 65535));
  }
  return { width, height, bitDepth, data };
}

function makeMatte(width = 4, height = 4, bitDepth: 8 | 16 = 8): DecodedMatte {
  const data =
    bitDepth === 8 ? new Uint8Array(width * height) : new Uint16Array(width * height);
  data.fill(bitDepth === 8 ? 128 : 32768);
  return {
    width,
    height,
    bitDepth,
    data,
    auxType: 'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
  };
}

interface MockGlOverrides {
  compileFailOn?: number;
  linkFail?: boolean;
  nullShaderAt?: number;
  nullProgram?: boolean;
  nullBuffer?: boolean;
  nullTextureAt?: number;
  readFill?: number;
}

function makeMockGl(overrides: MockGlOverrides = {}) {
  let shaderCalls = 0;
  let textureCalls = 0;
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    TEXTURE0: 7,
    TEXTURE1: 8,
    TEXTURE2: 9,
    TEXTURE_2D: 10,
    TEXTURE_WRAP_S: 11,
    TEXTURE_WRAP_T: 12,
    TEXTURE_MIN_FILTER: 13,
    TEXTURE_MAG_FILTER: 14,
    CLAMP_TO_EDGE: 15,
    LINEAR: 16,
    NEAREST: 17,
    UNPACK_ALIGNMENT: 18,
    RGBA: 19,
    LUMINANCE_ALPHA: 20,
    UNSIGNED_BYTE: 21,
    FLOAT: 22,
    TRIANGLES: 23,
    createShader: vi.fn(() => {
      shaderCalls += 1;
      return overrides.nullShaderAt === shaderCalls ? null : { id: shaderCalls };
    }),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn((shader: { id: number }) => overrides.compileFailOn !== shader.id),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => (overrides.nullProgram ? null : { id: 'prog' })),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => !overrides.linkFail),
    deleteProgram: vi.fn(),
    createBuffer: vi.fn(() => (overrides.nullBuffer ? null : { id: 'buf' })),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    deleteBuffer: vi.fn(),
    createTexture: vi.fn(() => {
      textureCalls += 1;
      return overrides.nullTextureAt === textureCalls ? null : { id: textureCalls };
    }),
    activeTexture: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    pixelStorei: vi.fn(),
    texImage2D: vi.fn(),
    deleteTexture: vi.fn(),
    useProgram: vi.fn(),
    getAttribLocation: vi.fn(() => 0),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    getUniformLocation: vi.fn((_p: unknown, name: string) => ({ name })),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform2f: vi.fn(),
    viewport: vi.fn(),
    drawArrays: vi.fn(),
    readPixels: vi.fn(
      (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, out: Uint8ClampedArray) => {
        out.fill(overrides.readFill ?? 77);
      }
    ),
  };
  return gl;
}

function makeMockCanvas(getContext: (id: string) => unknown) {
  return {
    width: 0,
    height: 0,
    getContext: vi.fn(getContext),
  } as unknown as HTMLCanvasElement;
}

const origOffscreen = globalThis.OffscreenCanvas;
const origDocument = (globalThis as { document?: unknown }).document;
const origImageData = (globalThis as { ImageData?: unknown }).ImageData;

afterEach(() => {
  globalThis.OffscreenCanvas = origOffscreen;
  if (origDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = origDocument;
  }
  if (origImageData === undefined) {
    delete (globalThis as { ImageData?: unknown }).ImageData;
  } else {
    (globalThis as { ImageData?: unknown }).ImageData = origImageData;
  }
});

describe('renderPortraitWebGL', () => {
  it('validates image, depth, matte, and aperture before touching WebGL', () => {
    const img = makeImage();
    const depth = makeDepth();
    expect(() => renderPortraitWebGL({ ...img, width: 0 }, depth, { aperture: 2 })).toThrowError(
      HeicConverterError
    );
    expect(() =>
      renderPortraitWebGL({ ...img, data: new Uint8ClampedArray(4) }, depth, { aperture: 2 })
    ).toThrowError(HeicConverterError);
    expect(() => renderPortraitWebGL(img, { ...depth, width: 0 }, { aperture: 2 })).toThrowError(
      HeicConverterError
    );
    expect(() =>
      renderPortraitWebGL(img, depth, {
        aperture: 2,
        matte: { ...makeMatte(), data: new Uint8Array(1) },
      })
    ).toThrowError(HeicConverterError);
    expect(() => renderPortraitWebGL(img, depth, { aperture: 1 })).toThrowError(
      HeicConverterError
    );
  });

  it('returns an unchanged copy at f/16 and null when no canvas API exists', () => {
    const img = makeImage();
    const depth = makeDepth();
    const at16 = renderPortraitWebGL(img, depth, { aperture: 16 });
    expect(at16).not.toBe(img.data);
    expect(Array.from(at16!)).toEqual(Array.from(img.data));

    delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    delete (globalThis as { document?: unknown }).document;
    expect(renderPortraitWebGL(img, depth, { aperture: 2 })).toBeNull();
  });

  it('renders via OffscreenCanvas WebGL2, supports 16-bit depth/matte and uniform-z, and falls back via document', () => {
    const gl = makeMockGl({ readFill: 99 });
    globalThis.OffscreenCanvas = class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(id: string) {
        return id === 'webgl2' ? gl : null;
      }
    } as unknown as typeof OffscreenCanvas;

    const out = renderPortraitWebGL(makeImage(4, 4), {
      width: 2,
      height: 2,
      bitDepth: 16,
      data: new Uint16Array([200, 10000, 30000, 50000]),
      representation: 'uniform-z',
      scale: { intMinValue: 100, intMaxValue: 50000 },
    }, {
      aperture: 2,
      matte: makeMatte(2, 2, 16),
    });
    expect(out?.every((v) => v === 99)).toBe(true);
    expect(gl.readPixels).toHaveBeenCalledTimes(1);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(1);
    expect(gl.deleteTexture).toHaveBeenCalledTimes(3);

    // Default focus on all-same depth + document.createElement fallback + webgl1 path.
    delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    const gl1 = makeMockGl({ readFill: 42 });
    (globalThis as { document?: unknown }).document = {
      createElement: () => makeMockCanvas((id) => (id === 'webgl' ? gl1 : null)),
    };
    const out2 = renderPortraitWebGL(
      makeImage(4, 4),
      { width: 2, height: 2, bitDepth: 8, data: new Uint8Array([10, 10, 10, 10]) },
      { aperture: 2, focus: 0.5 }
    );
    expect(out2?.every((v) => v === 42)).toBe(true);
    expect(gl1.uniform1f).toHaveBeenCalledWith({ name: 'uInvert' }, 0);
  });

  it('anchors the GLSL matte relief factor and CoC terms to the shared optics literal', () => {
    const gl = makeMockGl();
    globalThis.OffscreenCanvas = class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(id: string) {
        return id === 'webgl2' ? gl : null;
      }
    } as unknown as typeof OffscreenCanvas;

    renderPortraitWebGL(makeImage(4, 4), makeDepth(2, 2), {
      aperture: 2,
      matte: makeMatte(2, 2, 8),
    });

    const fragmentSource = gl.shaderSource.mock.calls
      .map((call) => call[1] as string)
      .find((source) => source.includes('uniform sampler2D uMatte'));
    // The GLSL literal must stay an integer-formatted parity pin for the shared
    // JS factor: changing the constant without updating the shader fails here.
    expect(MATTE_FOCUS_RELIEF_FACTOR).toBe(4);
    expect(fragmentSource).toContain('clamp((nearness - uFocus) * 4.0, 0.0, 1.0)');
    expect(fragmentSource).toContain('uStrength * abs(nearness - uFocus) * uMaxRadius');
    expect(fragmentSource).toContain('r *= (1.0 - protect)');
  });

  it('wires shared optical inputs into the WebGL uniforms', () => {
    const gl = makeMockGl();
    globalThis.OffscreenCanvas = class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(id: string) {
        return id === 'webgl2' ? gl : null;
      }
    } as unknown as typeof OffscreenCanvas;

    const image = makeImage(400, 300);
    renderPortraitWebGL(
      image,
      {
        width: 2,
        height: 2,
        bitDepth: 8,
        data: new Uint8Array([0, 255, 51, 204]),
        representation: 'uniform-z',
        scale: { intMinValue: 100, intMaxValue: 300 },
      },
      { aperture: 2, focus: 0.25, matte: makeMatte(2, 2, 8) }
    );

    const uniforms: Record<string, number> = {};
    for (const [location, value] of gl.uniform1f.mock.calls as Array<
      [{ name: string }, number]
    >) {
      uniforms[location.name] = value;
    }
    expect(uniforms.uDepthMin).toBe(100);
    expect(uniforms.uDepthMax).toBe(300);
    expect(uniforms.uInvert).toBe(1);
    expect(uniforms.uHasFocus).toBe(1);
    expect(uniforms.uFocus).toBe(0.25);
    expect(uniforms.uStrength).toBeCloseTo((1 / 2 - 1 / 16) / (1 / 1.4 - 1 / 16), 12);
    expect(uniforms.uMaxRadius).toBeCloseTo(Math.min(400, 300) * 0.008, 12);
    expect(uniforms.uHasMatte).toBe(1);
  });

  it('returns null on every WebGL initialization failure branch', () => {
    const scenarios: Array<() => unknown> = [
      () => {
        throw new Error('blocked');
      },
      () => null,
    ];
    for (const getCtx of scenarios) {
      globalThis.OffscreenCanvas = class {
        constructor(public width: number, public height: number) {}
        getContext = getCtx;
      } as unknown as typeof OffscreenCanvas;
      expect(renderPortraitWebGL(makeImage(4, 4), makeDepth(2, 2), { aperture: 2 })).toBeNull();
    }

    const failures: MockGlOverrides[] = [
      { nullShaderAt: 1 },
      { nullShaderAt: 2 },
      { compileFailOn: 1 },
      { compileFailOn: 2 },
      { nullProgram: true },
      { linkFail: true },
      { nullBuffer: true },
      { nullTextureAt: 1 },
      { nullTextureAt: 2 },
      { nullTextureAt: 3 },
    ];
    for (const fail of failures) {
      const gl = makeMockGl(fail);
      globalThis.OffscreenCanvas = class {
        constructor(public width: number, public height: number) {}
        getContext = () => gl;
      } as unknown as typeof OffscreenCanvas;
      expect(renderPortraitWebGL(makeImage(4, 4), makeDepth(2, 2), { aperture: 2 })).toBeNull();
    }
  });
});

describe('createPortraitPreview', () => {
  it('throws unsupported_environment when no canvas API exists', async () => {
    delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
    delete (globalThis as { document?: unknown }).document;
    await expect(createPortraitPreview(makeImage(4, 4), makeDepth(2, 2))).rejects.toMatchObject({
      code: 'unsupported_environment',
    });
  });

  it('supports reusable WebGL preview sessions and idempotent dispose', async () => {
    const gl = makeMockGl();
    const canvas = makeMockCanvas((id) => (id === 'webgl2' ? gl : null));
    const depth = makeDepth(2, 2);
    (depth.data as Uint8Array).fill(128); // constant depth → exact default focus 128/255
    const session = await createPortraitPreview(makeImage(4, 4), depth, {
      canvas,
      matte: makeMatte(2, 2),
    });
    const writtenUniforms = (): Record<string, number> => {
      const values: Record<string, number> = {};
      for (const [location, value] of gl.uniform1f.mock.calls as Array<
        [{ name: string }, number]
      >) {
        values[location.name] = value;
      }
      return values;
    };

    expect(session.renderer).toBe('webgl');
    expect(session.hasMatte).toBe(true);
    expect(session.width).toBe(4);
    expect(session.height).toBe(4);

    gl.uniform1f.mockClear();
    expect(session.render({ aperture: 2.8, focus: 0.7 })).toBe(canvas);
    expect(writtenUniforms().uHasFocus).toBe(1);
    expect(writtenUniforms().uFocus).toBe(0.7);

    // Default-focus renders resolve the session's optics lazily once, then
    // reuse them across slider updates.
    gl.uniform1f.mockClear();
    expect(session.render({ aperture: 2.8 })).toBe(canvas);
    expect(writtenUniforms().uHasFocus).toBe(0);
    expect(writtenUniforms().uFocus).toBeCloseTo(128 / 255, 12);
    gl.uniform1f.mockClear();
    expect(session.render({ aperture: 2.8 })).toBe(canvas);
    expect(writtenUniforms().uFocus).toBeCloseTo(128 / 255, 12);

    // f/16 short-circuits before resolving any optics or writing focus/depth
    // uniforms (only the flip flag and strength are needed by the shader).
    gl.uniform1f.mockClear();
    expect(session.render({ aperture: 16 })).toBe(canvas);
    expect(
      (gl.uniform1f.mock.calls as Array<[{ name: string }, number]>).map(
        ([location]) => location.name
      )
    ).toEqual(['uFlipY', 'uStrength']);
    expect(writtenUniforms().uStrength).toBe(0);
    expect(gl.drawArrays).toHaveBeenCalledTimes(4);

    session.dispose();
    session.dispose();
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1);
  });

  it('falls back to 2D pyramid rendering when WebGL is unavailable and handles ImageData and missing 2D context', async () => {
    const putImageData = vi.fn();
    const canvas = makeMockCanvas((id) => (id === '2d' ? { putImageData } : null));
    // With ImageData absent (Node default).
    delete (globalThis as { ImageData?: unknown }).ImageData;
    const depth = makeDepth(4, 4);
    const sessionNoImgData = await createPortraitPreview(makeImage(8, 8), depth, {
      canvas,
    });
    expect(sessionNoImgData.renderer).toBe('pyramid');
    expect(sessionNoImgData.hasMatte).toBe(false);
    sessionNoImgData.render({ aperture: 2 });
    // Second default-focus render reuses the cached default focus plane.
    sessionNoImgData.render({ aperture: 2 });
    expect(putImageData).toHaveBeenCalledTimes(2);
    // Cached and uncached default-focus renders produce identical pixels.
    const expected = applyPortraitBlur(makeImage(8, 8), depth, { aperture: 2 });
    for (const call of putImageData.mock.calls) {
      const rendered = (call[0] as { data: Uint8ClampedArray }).data;
      expect(Array.from(rendered)).toEqual(Array.from(expected));
    }
    sessionNoImgData.dispose();

    // With ImageData constructor present.
    (globalThis as { ImageData?: unknown }).ImageData = class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    };
    const sessionWithImgData = await createPortraitPreview(makeImage(8, 8), makeDepth(4, 4), {
      canvas,
    });
    sessionWithImgData.render({ aperture: 16 });
    sessionWithImgData.render({ aperture: 2, focus: 0.5 });
    expect(putImageData).toHaveBeenCalledTimes(4);

    // Also verify the public entry facade delegates to the lazy WebGL chunk.
    const fromEntry = await createPortraitPreviewFromEntry(makeImage(4, 4), makeDepth(2, 2), {
      canvas,
    });
    expect(fromEntry.renderer).toBe('pyramid');
    fromEntry.dispose();

    // Test clamp01 bounds (< 0 and > 1), 16-bit depth without scale, and 8-bit non-inverted defaultFocus.
    const gl = makeMockGl({ readFill: 55 });
    const c2 = makeMockCanvas((id) => (id === 'webgl2' ? gl : null));
    const s2 = await createPortraitPreview(makeImage(4, 4), makeDepth(2, 2, 16), { canvas: c2 });
    s2.render({ aperture: 2, focus: -0.5 });
    s2.render({ aperture: 2, focus: 1.5 });
    s2.dispose();
    const s3 = await createPortraitPreview(makeImage(4, 4), makeDepth(2, 2, 8), { canvas: c2 });
    s3.render({ aperture: 2 });
    s3.dispose();

    // Missing 2D context surfaces render_encode_failed.
    const deadCanvas = makeMockCanvas(() => null);
    const deadSession = await createPortraitPreview(makeImage(8, 8), makeDepth(4, 4), {
      canvas: deadCanvas,
    });
    expect(() => deadSession.render({ aperture: 2 })).toThrowError(HeicConverterError);
  });
});
