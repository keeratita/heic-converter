/**
 * Lazy WebGL Vogel-disc bokeh renderer and interactive preview session for
 * Portrait HEIC images.
 *
 * Strictly CSP-safe (static GLSL strings, no eval/new Function) and pure
 * WebGL1-compatible (no float-texture extensions): 8-bit and 16-bit monochrome
 * depth/matte planes are packed into `LUMINANCE_ALPHA` bytes with manual
 * bilinear decoding in the fragment shader so 16-bit precision survives every
 * browser without wrap artifacts.
 *
 * When WebGL is unavailable (or fails to compile/link), `renderPortraitWebGL`
 * returns `null` so callers fall back to the pure-JS pyramid renderer, and
 * `createPortraitPreview` falls back to 2D canvas rendering via
 * `applyPortraitBlur`.
 */
import { HeicConverterError } from '../errors';
import { Messages } from '../messages/core';
import { PORTRAIT_MAX_APERTURE, PORTRAIT_MIN_APERTURE } from '../validate';
import type { DecodedDepth, DecodedImage, DecodedMatte } from '../types';

export interface PortraitWebGLOptions {
  aperture: number;
  focus?: number;
  matte?: DecodedMatte;
}

export interface PortraitPreviewOptions {
  /** Optional Apple portrait effects / foreground matte. */
  matte?: DecodedMatte;
  /** Optional target canvas reused across interactive slider renders. */
  canvas?: HTMLCanvasElement | OffscreenCanvas;
}

export interface PortraitPreviewRenderOptions {
  /** Simulated f-number in `[1.4, 16]`; smaller = more blur. */
  aperture: number;
  /** Optional normalized nearness focus plane in `[0, 1]` (`0` = far, `1` = near). */
  focus?: number;
}

export interface PortraitPreviewSession {
  readonly width: number;
  readonly height: number;
  readonly renderer: 'webgl' | 'pyramid';
  readonly hasMatte: boolean;
  /** Re-renders the preview with updated aperture/focus without re-decoding. */
  render(options: PortraitPreviewRenderOptions): HTMLCanvasElement | OffscreenCanvas;
  /** Releases GPU textures, program, and buffers. Idempotent. */
  dispose(): void;
}

const MAX_BLUR_RADIUS_FRACTION = 0.008;
const GOLDEN_ANGLE = 2.399963229728653;
const DISC_TAPS = 32;

const VERTEX_SHADER = `
attribute vec2 aPos;
uniform float uFlipY;
varying vec2 vUv;
void main() {
  vec2 uv = aPos * 0.5 + 0.5;
  vUv = uFlipY > 0.5 ? vec2(uv.x, 1.0 - uv.y) : uv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uImage;
uniform sampler2D uDepth;
uniform sampler2D uMatte;
uniform vec2 uImageSize;
uniform vec2 uDepthSize;
uniform vec2 uMatteSize;
uniform float uDepthIs16;
uniform float uMatteIs16;
uniform float uDepthMin;
uniform float uDepthMax;
uniform float uInvert;
uniform float uHasMatte;
uniform float uHasFocus;
uniform float uFocus;
uniform float uStrength;
uniform float uMaxRadius;

float decodeSample(sampler2D tex, vec2 texSize, vec2 uv, float is16) {
  vec2 coord = uv * texSize - 0.5;
  vec2 clamped = clamp(coord, vec2(0.0), texSize - vec2(1.0));
  vec2 i0 = floor(clamped);
  vec2 i1 = min(texSize - vec2(1.0), i0 + vec2(1.0));
  vec2 f = clamped - i0;
  vec2 u00 = (i0 + 0.5) / texSize;
  vec2 u10 = (vec2(i1.x, i0.y) + 0.5) / texSize;
  vec2 u01 = (vec2(i0.x, i1.y) + 0.5) / texSize;
  vec2 u11 = (i1 + 0.5) / texSize;
  vec4 t00 = texture2D(tex, u00);
  vec4 t10 = texture2D(tex, u10);
  vec4 t01 = texture2D(tex, u01);
  vec4 t11 = texture2D(tex, u11);
  float v00 = is16 > 0.5 ? (t00.r * 255.0 * 256.0 + t00.a * 255.0) : (t00.r * 255.0);
  float v10 = is16 > 0.5 ? (t10.r * 255.0 * 256.0 + t10.a * 255.0) : (t10.r * 255.0);
  float v01 = is16 > 0.5 ? (t01.r * 255.0 * 256.0 + t01.a * 255.0) : (t01.r * 255.0);
  float v11 = is16 > 0.5 ? (t11.r * 255.0 * 256.0 + t11.a * 255.0) : (t11.r * 255.0);
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

float depthNearness(vec2 uv) {
  float raw = decodeSample(uDepth, uDepthSize, uv, uDepthIs16);
  float norm = clamp((raw - uDepthMin) / max(uDepthMax - uDepthMin, 1.0), 0.0, 1.0);
  return uInvert > 0.5 ? (1.0 - norm) : norm;
}

float matteAlpha(vec2 uv) {
  float raw = decodeSample(uMatte, uMatteSize, uv, uMatteIs16);
  float denom = uMatteIs16 > 0.5 ? 65535.0 : 255.0;
  return clamp(raw / denom, 0.0, 1.0);
}

float cocRadius(vec2 uv, float nearness) {
  float r = uStrength * abs(nearness - uFocus) * uMaxRadius;
  if (uHasMatte > 0.5 && r > 0.0) {
    float m = matteAlpha(uv);
    float protect = uHasFocus > 0.5
      ? m * (1.0 - clamp((nearness - uFocus) * 4.0, 0.0, 1.0))
      : m;
    r *= (1.0 - protect);
  }
  return r;
}

void main() {
  vec4 center = texture2D(uImage, vUv);
  if (uStrength <= 0.0) {
    gl_FragColor = center;
    return;
  }
  float centerDepth = depthNearness(vUv);
  float centerRadius = cocRadius(vUv, centerDepth);
  if (centerRadius < 0.25) {
    gl_FragColor = center;
    return;
  }
  float centerMatte = uHasMatte > 0.5 ? matteAlpha(vUv) : 0.0;
  vec3 sumRgb = center.rgb * center.a;
  float sumAlpha = center.a;
  float sumWeight = 1.0;
  for (int i = 0; i < ${DISC_TAPS}; i++) {
    float fi = float(i);
    float frac = sqrt((fi + 0.5) / ${DISC_TAPS}.0);
    float angle = fi * ${GOLDEN_ANGLE};
    vec2 offset = vec2(cos(angle), sin(angle)) * (frac * centerRadius) / uImageSize;
    vec2 suv = clamp(vUv + offset, vec2(0.0), vec2(1.0));
    vec4 s = texture2D(uImage, suv);
    float sDepth = depthNearness(suv);
    float sRadius = cocRadius(suv, sDepth);
    float w = 1.0;
    // Suppress foreground objects from haloing outward onto blurred background.
    if (sDepth > centerDepth + 0.05 && sRadius < centerRadius * 0.5) {
      w *= 0.1;
    }
    if (uHasMatte > 0.5 && centerMatte < 0.2) {
      float sMatte = matteAlpha(suv);
      if (sMatte > 0.8) {
        w *= 0.05;
      }
    }
    sumRgb += s.rgb * s.a * w;
    sumAlpha += s.a * w;
    sumWeight += w;
  }
  float outAlpha = sumAlpha / sumWeight;
  if (outAlpha <= 0.002) {
    gl_FragColor = vec4(0.0);
  } else {
    gl_FragColor = vec4(sumRgb / sumAlpha, outAlpha);
  }
}
`;

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function apertureStrength(aperture: number): number {
  if (
    typeof aperture !== 'number' ||
    !Number.isFinite(aperture) ||
    aperture < PORTRAIT_MIN_APERTURE ||
    aperture > PORTRAIT_MAX_APERTURE
  ) {
    throw new HeicConverterError(
      'invalid_input',
      Messages.PortraitInvalid(aperture, PORTRAIT_MIN_APERTURE, PORTRAIT_MAX_APERTURE)
    );
  }
  return clamp01(
    (1 / aperture - 1 / PORTRAIT_MAX_APERTURE) /
      (1 / PORTRAIT_MIN_APERTURE - 1 / PORTRAIT_MAX_APERTURE)
  );
}

function depthRange(depth: DecodedDepth): { min: number; max: number } {
  const scale = depth.scale;
  if (
    scale?.intMinValue !== undefined &&
    scale.intMaxValue !== undefined &&
    scale.intMaxValue > scale.intMinValue
  ) {
    return { min: scale.intMinValue, max: scale.intMaxValue };
  }
  return { min: 0, max: depth.bitDepth === 8 ? 255 : 65535 };
}

function defaultFocus(depth: DecodedDepth, min: number, max: number, invert: boolean): number {
  const maxRaw = depth.bitDepth === 8 ? 255 : 65535;
  const hist = new Uint32Array(maxRaw + 1);
  for (let i = 0; i < depth.data.length; i++) {
    hist[depth.data[i]]++;
  }
  const target = depth.data.length * (invert ? 0.1 : 0.9);
  let cum = 0;
  let raw = maxRaw;
  for (let i = 0; i < hist.length; i++) {
    cum += hist[i];
    if (cum >= target) {
      raw = i;
      break;
    }
  }
  const norm = clamp01((raw - min) / (max - min));
  return invert ? 1 - norm : norm;
}

function packMonochrome(plane: { width: number; height: number; bitDepth: 8 | 16; data: Uint8Array | Uint16Array }): Uint8Array {
  const count = plane.width * plane.height;
  const packed = new Uint8Array(count * 2);
  if (plane.bitDepth === 16) {
    for (let i = 0; i < count; i++) {
      const value = plane.data[i];
      packed[i * 2] = (value >>> 8) & 0xff;
      packed[i * 2 + 1] = value & 0xff;
    }
  } else {
    for (let i = 0; i < count; i++) {
      packed[i * 2] = plane.data[i] & 0xff;
    }
  }
  return packed;
}

function createCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return null;
}

function validateInputs(image: DecodedImage, depth: DecodedDepth, matte?: DecodedMatte): void {
  const { width, height } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new HeicConverterError('render_encode_failed', Messages.InvalidDimensions(width, height));
  }
  const expected = width * height * 4;
  if (image.data.length !== expected) {
    throw new HeicConverterError(
      'render_encode_failed',
      Messages.DataLengthMismatch(expected, width, height, image.data.length)
    );
  }
  const depthLen = depth.width * depth.height;
  if (
    !Number.isInteger(depth.width) ||
    !Number.isInteger(depth.height) ||
    depth.width <= 0 ||
    depth.height <= 0 ||
    depth.data.length !== depthLen
  ) {
    throw new HeicConverterError(
      'decode_failed',
      Messages.PortraitDepthInvalid(depth.width, depth.height, depthLen, depth.data.length)
    );
  }
  if (matte !== undefined) {
    const matteLen = matte.width * matte.height;
    if (
      !Number.isInteger(matte.width) ||
      !Number.isInteger(matte.height) ||
      matte.width <= 0 ||
      matte.height <= 0 ||
      matte.data.length !== matteLen
    ) {
      throw new HeicConverterError(
        'decode_failed',
        Messages.PortraitMatteInvalid(matte.width, matte.height, matteLen, matte.data.length)
      );
    }
  }
}

interface GlState {
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  quadBuffer: WebGLBuffer;
  imageTex: WebGLTexture;
  depthTex: WebGLTexture;
  matteTex: WebGLTexture;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function uploadTexture(
  gl: WebGLRenderingContext,
  unit: number,
  width: number,
  height: number,
  format: number,
  pixels: Uint8Array | Uint8ClampedArray,
  filter: number
): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.activeTexture(unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texImage2D(gl.TEXTURE_2D, 0, format, width, height, 0, format, gl.UNSIGNED_BYTE, pixels);
  return tex;
}

function initGlState(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  image: DecodedImage,
  depth: DecodedDepth,
  matte?: DecodedMatte
): GlState | null {
  let gl: WebGLRenderingContext | null;
  try {
    gl = (canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true }) ||
      canvas.getContext('webgl', { premultipliedAlpha: false, preserveDrawingBuffer: true })) as
      | WebGLRenderingContext
      | null;
  } catch {
    return null;
  }
  if (!gl) return null;

  const vert = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert);
    if (frag) gl.deleteShader(frag);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return null;
  }
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const quadBuffer = gl.createBuffer();
  if (!quadBuffer) {
    gl.deleteProgram(program);
    return null;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW
  );

  const imageTex = uploadTexture(
    gl,
    gl.TEXTURE0,
    image.width,
    image.height,
    gl.RGBA,
    image.data,
    gl.LINEAR
  );
  const depthTex = uploadTexture(
    gl,
    gl.TEXTURE1,
    depth.width,
    depth.height,
    gl.LUMINANCE_ALPHA,
    packMonochrome(depth),
    gl.NEAREST
  );
  const mattePixels = matte ? packMonochrome(matte) : new Uint8Array(2);
  const matteTex = uploadTexture(
    gl,
    gl.TEXTURE2,
    matte ? matte.width : 1,
    matte ? matte.height : 1,
    gl.LUMINANCE_ALPHA,
    mattePixels,
    gl.NEAREST
  );
  if (!imageTex || !depthTex || !matteTex) {
    if (imageTex) gl.deleteTexture(imageTex);
    if (depthTex) gl.deleteTexture(depthTex);
    if (matteTex) gl.deleteTexture(matteTex);
    gl.deleteBuffer(quadBuffer);
    gl.deleteProgram(program);
    return null;
  }

  gl.useProgram(program);
  const posLoc = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const names = [
    'uFlipY',
    'uImage',
    'uDepth',
    'uMatte',
    'uImageSize',
    'uDepthSize',
    'uMatteSize',
    'uDepthIs16',
    'uMatteIs16',
    'uDepthMin',
    'uDepthMax',
    'uInvert',
    'uHasMatte',
    'uHasFocus',
    'uFocus',
    'uStrength',
    'uMaxRadius',
  ];
  const uniforms: Record<string, WebGLUniformLocation | null> = {};
  for (const name of names) {
    uniforms[name] = gl.getUniformLocation(program, name);
  }
  gl.uniform1i(uniforms.uImage, 0);
  gl.uniform1i(uniforms.uDepth, 1);
  gl.uniform1i(uniforms.uMatte, 2);
  gl.uniform2f(uniforms.uImageSize, image.width, image.height);
  gl.uniform2f(uniforms.uDepthSize, depth.width, depth.height);
  gl.uniform2f(uniforms.uMatteSize, matte ? matte.width : 1, matte ? matte.height : 1);
  gl.uniform1f(uniforms.uDepthIs16, depth.bitDepth === 16 ? 1 : 0);
  gl.uniform1f(uniforms.uMatteIs16, matte?.bitDepth === 16 ? 1 : 0);
  gl.uniform1f(uniforms.uHasMatte, matte ? 1 : 0);

  return { gl, program, quadBuffer, imageTex, depthTex, matteTex, uniforms };
}

function drawGl(
  state: GlState,
  image: DecodedImage,
  depth: DecodedDepth,
  options: { aperture: number; focus?: number },
  flipY: boolean
): void {
  const { gl, uniforms } = state;
  const { min, max } = depthRange(depth);
  const invert = depth.representation === 'uniform-z';
  const hasFocus = options.focus !== undefined;
  const focus = hasFocus ? clamp01(options.focus!) : defaultFocus(depth, min, max, invert);
  const strength = apertureStrength(options.aperture);
  const maxRadius = Math.max(2, Math.min(image.width, image.height) * MAX_BLUR_RADIUS_FRACTION);

  gl.viewport(0, 0, image.width, image.height);
  gl.uniform1f(uniforms.uFlipY, flipY ? 1 : 0);
  gl.uniform1f(uniforms.uDepthMin, min);
  gl.uniform1f(uniforms.uDepthMax, max);
  gl.uniform1f(uniforms.uInvert, invert ? 1 : 0);
  gl.uniform1f(uniforms.uHasFocus, hasFocus ? 1 : 0);
  gl.uniform1f(uniforms.uFocus, focus);
  gl.uniform1f(uniforms.uStrength, strength);
  gl.uniform1f(uniforms.uMaxRadius, maxRadius);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}

function disposeGl(state: GlState): void {
  const { gl } = state;
  gl.deleteTexture(state.imageTex);
  gl.deleteTexture(state.depthTex);
  gl.deleteTexture(state.matteTex);
  gl.deleteBuffer(state.quadBuffer);
  gl.deleteProgram(state.program);
}

/**
 * One-shot WebGL Vogel-disc bokeh render returning owned RGBA pixels, or
 * `null` when WebGL is unavailable so callers can fall back to the pure-JS
 * pyramid renderer.
 */
export function renderPortraitWebGL(
  image: DecodedImage,
  depth: DecodedDepth,
  options: PortraitWebGLOptions
): Uint8ClampedArray | null {
  validateInputs(image, depth, options.matte);
  const strength = apertureStrength(options.aperture);
  if (strength <= 0) {
    return new Uint8ClampedArray(image.data);
  }
  const canvas = createCanvas(image.width, image.height);
  if (!canvas) return null;
  const state = initGlState(canvas, image, depth, options.matte);
  if (!state) return null;
  try {
    drawGl(state, image, depth, options, false);
    const out = new Uint8ClampedArray(image.width * image.height * 4);
    state.gl.readPixels(
      0,
      0,
      image.width,
      image.height,
      state.gl.RGBA,
      state.gl.UNSIGNED_BYTE,
      out
    );
    return out;
  } finally {
    disposeGl(state);
  }
}

/**
 * Creates a reusable interactive Portrait preview session. Uploads the decoded
 * RGBA image, depth map, and optional matte once onto the GPU (falling back to
 * the pure-JS pyramid renderer on a 2D canvas when WebGL is unavailable).
 */
export async function createPortraitPreview(
  image: DecodedImage,
  depth: DecodedDepth,
  options?: PortraitPreviewOptions
): Promise<PortraitPreviewSession> {
  const matte = options?.matte;
  validateInputs(image, depth, matte);
  const canvas = options?.canvas ?? createCanvas(image.width, image.height);
  if (!canvas) {
    throw new HeicConverterError('unsupported_environment', Messages.CanvasUnsupported);
  }
  canvas.width = image.width;
  canvas.height = image.height;

  const glState = initGlState(canvas, image, depth, matte);
  // Load the pure-JS pyramid renderer lazily only on the WebGL fallback path
  // so `portrait-webgl-*` keeps no static edge to `portrait-*`.
  const pyramidRenderer = glState
    ? null
    : (await import('./portrait')).applyPortraitBlur;
  let disposed = false;

  const renderPyramid2d = (renderOptions: PortraitPreviewRenderOptions): void => {
    const ctx = canvas.getContext('2d') as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
    if (!ctx) {
      throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
    }
    const pixels = pyramidRenderer!(
      { data: image.data, width: image.width, height: image.height },
      depth,
      {
        aperture: renderOptions.aperture,
        focus: renderOptions.focus,
        matte,
      }
    );
    const imageData =
      typeof ImageData !== 'undefined'
        ? new ImageData(new Uint8ClampedArray(pixels), image.width, image.height)
        : ({
            data: pixels,
            width: image.width,
            height: image.height,
          } as ImageData);
    ctx.putImageData(imageData, 0, 0);
  };

  return {
    width: image.width,
    height: image.height,
    renderer: glState ? 'webgl' : 'pyramid',
    hasMatte: matte !== undefined,
    render(renderOptions: PortraitPreviewRenderOptions): HTMLCanvasElement | OffscreenCanvas {
      if (glState) {
        drawGl(glState, image, depth, renderOptions, true);
      } else {
        renderPyramid2d(renderOptions);
      }
      return canvas;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (glState) {
        disposeGl(glState);
      }
    },
  };
}
