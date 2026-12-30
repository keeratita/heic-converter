/**
 * Lazy browser portrait renderer: adds depth-driven background blur to a
 * decoded primary image according to a simulated aperture.
 *
 * Pure JS over owned pixel buffers (no DOM/Canvas dependency) so it is
 * deterministic and unit-testable. The caller has already decoded the primary
 * and depth map; `convertHeic` validates options and lazy-loads this module
 * only when `portrait` is set.
 *
 * Honest semantics: iPhone Portrait HEICs store a primary with the default
 * portrait blur already baked in, so this renderer only ADDS blur relative to
 * the stored raster. `aperture >= 16` returns the input unchanged. It is a
 * layered (pyramid) approximation, not Apple's proprietary renderer.
 */
import { HeicConverterError } from '../errors';
import { Messages } from '../messages/core';
import { PORTRAIT_MIN_APERTURE, PORTRAIT_MAX_APERTURE } from '../validate';
import type { DecodedDepth, DecodedMatte } from '../types';

export interface PortraitImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface PortraitBlurOptions {
  aperture: number;
  /** Optional normalized disparity focus plane in [0, 1] (0 = far, 1 = near). */
  focus?: number;
  /**
   * Optional Apple portrait effects / foreground matte (1 = sharp foreground,
   * 0 = background eligible for blur). Protects subject/hair edges cleanly.
   */
  matte?: DecodedMatte;
  /**
   * Internal conversion fast path: render into the caller's owned RGBA buffer
   * instead of allocating a second full-resolution copy. Default false keeps
   * the standalone renderer non-mutating.
   */
  inPlace?: boolean;
}

interface SmallLevel {
  data: Uint8ClampedArray;
  width: number;
  height: number;
  factor: number;
}

const MAX_BLUR_RADIUS_FRACTION = 0.006;
const MAX_BLUR_LEVELS = 4; // level 0 = source, 1..3 = blurred pyramids

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

// Premultiplied-alpha box downsample by an integer block factor. Averaging in
// premultiplied space keeps transparent pixels from bleeding color into edges.
function downsamplePremultiplied(src: PortraitImage, factor: number): SmallLevel {
  const dstW = Math.ceil(src.width / factor);
  const dstH = Math.ceil(src.height / factor);
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const srcData = src.data;
  for (let dy = 0; dy < dstH; dy++) {
    const y0 = dy * factor;
    const y1 = Math.min(src.height, y0 + factor);
    for (let dx = 0; dx < dstW; dx++) {
      const x0 = dx * factor;
      const x1 = Math.min(src.width, x0 + factor);
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        let o = (y * src.width + x0) * 4;
        for (let x = x0; x < x1; x++) {
          const a = srcData[o + 3] / 255;
          sr += srcData[o] * a;
          sg += srcData[o + 1] * a;
          sb += srcData[o + 2] * a;
          sa += a;
          o += 4;
          count++;
        }
      }
      const outOff = (dy * dstW + dx) * 4;
      out[outOff] = sr / count;
      out[outOff + 1] = sg / count;
      out[outOff + 2] = sb / count;
      out[outOff + 3] = (sa / count) * 255;
    }
  }
  return { data: out, width: dstW, height: dstH, factor };
}

// One clamped-edge box pass over premultiplied RGBA bytes, horizontally or
// vertically. Sliding sums keep each pass O(pixels) regardless of radius.
// Writes into the caller-provided `out` buffer (reused across passes).
function boxPass(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  horizontal: boolean,
  out: Uint8ClampedArray
): void {
  const window = radius * 2 + 1;
  if (horizontal) {
    for (let y = 0; y < height; y++) {
      const row = y * width * 4;
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let i = -radius; i <= radius; i++) {
          const x = i < 0 ? 0 : i >= width ? width - 1 : i;
          sum += src[row + x * 4 + c];
        }
        for (let x = 0; x < width; x++) {
          out[row + x * 4 + c] = sum / window;
          const dropX = x - radius < 0 ? 0 : x - radius;
          const addX = x + radius + 1 >= width ? width - 1 : x + radius + 1;
          sum += src[row + addX * 4 + c] - src[row + dropX * 4 + c];
        }
      }
    }
  } else {
    const stride = width * 4;
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let sum = 0;
        for (let i = -radius; i <= radius; i++) {
          const y = i < 0 ? 0 : i >= height ? height - 1 : i;
          sum += src[y * stride + x * 4 + c];
        }
        for (let y = 0; y < height; y++) {
          out[y * stride + x * 4 + c] = sum / window;
          const dropY = y - radius < 0 ? 0 : y - radius;
          const addY = y + radius + 1 >= height ? height - 1 : y + radius + 1;
          sum += src[addY * stride + x * 4 + c] - src[dropY * stride + x * 4 + c];
        }
      }
    }
  }
}

function blurLevel(level: SmallLevel, radius: number): SmallLevel {
  const scratch = new Uint8ClampedArray(level.data.length);
  // Two box iterations approximate a Gaussian closely enough for bokeh at
  // small radii without a weighted kernel per pixel. Alternate between the
  // level buffer and one scratch buffer instead of allocating per pass.
  for (let pass = 0; pass < 2; pass++) {
    boxPass(level.data, level.width, level.height, radius, true, scratch);
    boxPass(scratch, level.width, level.height, radius, false, level.data);
  }
  return level;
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

function normalizedSample(sample: number, min: number, max: number): number {
  return clamp01((sample - min) / (max - min));
}

// The renderer works in a nearness coordinate (like disparity): 0 = far,
// 1 = near. `uniform-z` maps larger stored values to farther depths, so its
// normalized samples are inverted; all other representations increase with
// nearness (uniform-inverse-z is inverse depth, i.e. disparity-like).
function sampleNearness(
  sample: number,
  min: number,
  max: number,
  invert: boolean
): number {
  const norm = normalizedSample(sample, min, max);
  return invert ? 1 - norm : norm;
}

function defaultFocus(depth: DecodedDepth, min: number, max: number, invert: boolean): number {
  // Histogram over raw sample values so a constant plane resolves to its
  // exact value (a bin-center estimate would leave a tiny non-zero CoC on
  // every pixel). The subject is assumed near the high-nearness end:
  // 90th-percentile nearness = 90th-percentile raw normally, or 10th-
  // percentile raw for inverted `uniform-z` maps.
  const maxRaw = depth.bitDepth === 8 ? 255 : 65535;
  const hist = new Uint32Array(maxRaw + 1);
  const data = depth.data;
  for (let i = 0; i < data.length; i++) {
    hist[data[i]]++;
  }
  const target = data.length * (invert ? 0.1 : 0.9);
  let cum = 0;
  let rawValue = maxRaw;
  for (let i = 0; i < hist.length; i++) {
    cum += hist[i];
    if (cum >= target) {
      rawValue = i;
      break;
    }
  }
  return sampleNearness(rawValue, min, max, invert);
}

// Bilinear lookup on a monochrome plane (depth or matte), mapped from image
// pixel centers to plane coordinates so low-resolution maps stay smooth.
function sampleMonochrome(
  plane: { width: number; height: number; data: Uint8Array | Uint16Array },
  min: number,
  max: number,
  imageW: number,
  imageH: number,
  x: number,
  y: number,
  invert: boolean
): number {
  const pw = plane.width;
  const ph = plane.height;
  const px = ((x + 0.5) / imageW) * pw - 0.5;
  const py = ((y + 0.5) / imageH) * ph - 0.5;
  // Clamp the continuous coordinate before splitting into cell and fraction;
  // clamping only the cell index would blend toward the second texel at edges.
  const cx = Math.max(0, Math.min(pw - 1, px));
  const cy = Math.max(0, Math.min(ph - 1, py));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(pw - 1, x0 + 1);
  const y1 = Math.min(ph - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const data = plane.data;
  const v00 = sampleNearness(data[y0 * pw + x0], min, max, invert);
  const v10 = sampleNearness(data[y0 * pw + x1], min, max, invert);
  const v01 = sampleNearness(data[y1 * pw + x0], min, max, invert);
  const v11 = sampleNearness(data[y1 * pw + x1], min, max, invert);
  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

// Bilinear sample of a blurred pyramidal level into a premultiplied scratch
// buffer (`out[0..3]`).
function sampleLevel(
  level: SmallLevel,
  x: number,
  y: number,
  out: Float32Array
): void {
  const dx = ((x + 0.5) / level.factor) - 0.5;
  const dy = ((y + 0.5) / level.factor) - 0.5;
  const cx = Math.max(0, Math.min(level.width - 1, dx));
  const cy = Math.max(0, Math.min(level.height - 1, dy));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(level.width - 1, x0 + 1);
  const y1 = Math.min(level.height - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const d = level.data;
  const o00 = (y0 * level.width + x0) * 4;
  const o10 = (y0 * level.width + x1) * 4;
  const o01 = (y1 * level.width + x0) * 4;
  const o11 = (y1 * level.width + x1) * 4;
  for (let c = 0; c < 4; c++) {
    const top = d[o00 + c] + (d[o10 + c] - d[o00 + c]) * fx;
    const bottom = d[o01 + c] + (d[o11 + c] - d[o01 + c]) * fx;
    out[c] = top + (bottom - top) * fy;
  }
}

/**
 * Applies additive depth-driven background blur to an RGBA raster.
 *
 * `depth` is expected in the same stored-pixel orientation as `image`
 * (container `irot`/`imir` transforms are already applied to the decoded
 * primary; EXIF-only orientation and crop/resize are applied later by
 * `renderAndEncode`, so this runs in stored pixels).
 */
export function applyPortraitBlur(
  image: PortraitImage,
  depth: DecodedDepth,
  options: PortraitBlurOptions
): Uint8ClampedArray {
  const { width, height } = image;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new HeicConverterError('render_encode_failed', Messages.InvalidDimensions(width, height));
  }
  const expectedLength = width * height * 4;
  if (image.data.length !== expectedLength) {
    throw new HeicConverterError(
      'render_encode_failed',
      Messages.DataLengthMismatch(expectedLength, width, height, image.data.length)
    );
  }
  const depthLength = depth.width * depth.height;
  if (
    !Number.isInteger(depth.width) ||
    !Number.isInteger(depth.height) ||
    depth.width <= 0 ||
    depth.height <= 0 ||
    depth.data.length !== depthLength
  ) {
    throw new HeicConverterError(
      'decode_failed',
      Messages.PortraitDepthInvalid(depth.width, depth.height, depthLength, depth.data.length)
    );
  }
  const matte = options.matte;
  if (matte !== undefined) {
    const matteLength = matte.width * matte.height;
    if (
      !Number.isInteger(matte.width) ||
      !Number.isInteger(matte.height) ||
      matte.width <= 0 ||
      matte.height <= 0 ||
      matte.data.length !== matteLength
    ) {
      throw new HeicConverterError(
        'decode_failed',
        Messages.PortraitMatteInvalid(matte.width, matte.height, matteLength, matte.data.length)
      );
    }
  }
  const inPlace = options.inPlace === true;
  const aperture = options.aperture;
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

  // CoC strength grows monotonically as aperture widens; f/16 is the no-op
  // endpoint (the stored image already contains whatever blur Apple baked in).
  const strength = clamp01(
    (1 / aperture - 1 / PORTRAIT_MAX_APERTURE) /
      (1 / PORTRAIT_MIN_APERTURE - 1 / PORTRAIT_MAX_APERTURE)
  );
  if (strength <= 0) {
    return inPlace ? image.data : new Uint8ClampedArray(image.data);
  }

  const maxRadius = Math.max(2, Math.min(width, height) * MAX_BLUR_RADIUS_FRACTION);
  const step = maxRadius / (MAX_BLUR_LEVELS - 1);
  const { min, max } = depthRange(depth);
  const invert = depth.representation === 'uniform-z';
  const hasExplicitFocus = options.focus !== undefined;
  const focus = hasExplicitFocus
    ? clamp01(options.focus!)
    : defaultFocus(depth, min, max, invert);
  const matteMax = matte ? (matte.bitDepth === 8 ? 255 : 65535) : 1;

  // Build blurred pyramid levels for fixed CoC radii step, 2*step, 3*step.
  const levels: SmallLevel[] = [];
  for (let k = 1; k < MAX_BLUR_LEVELS; k++) {
    const factor = 1 << k;
    const radius = Math.max(1, Math.round((step * k) / factor));
    levels.push(blurLevel(downsamplePremultiplied(image, factor), radius));
  }

  // Conversion's owned-decoder path passes `inPlace: true` so the renderer
  // reuses the already-consumed source raster (avoids a second full-res RGBA
  // allocation, ~256 MB at the 64 MP decode cap). Standalone callers get a
  // fresh buffer; zero-CoC pixels are copied when not in place.
  const out = inPlace ? image.data : new Uint8ClampedArray(expectedLength);
  const src = image.data;
  const p0 = new Float32Array(4);
  const p1 = new Float32Array(4);
  const maxAfter = MAX_BLUR_LEVELS - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const disparity = sampleMonochrome(depth, min, max, width, height, x, y, invert);
      let radius = strength * Math.abs(disparity - focus) * maxRadius;
      if (matte !== undefined && radius > 0) {
        const matteAlpha = sampleMonochrome(matte, 0, matteMax, width, height, x, y, false);
        // Apple's portrait effects matte encodes 1 = foreground subject (keep
        // sharp), 0 = background. With an explicit focus dragged well behind
        // the subject, relax matte damping so the subject can blur naturally.
        const protect = hasExplicitFocus
          ? matteAlpha * (1 - clamp01((disparity - focus) * 4))
          : matteAlpha;
        radius *= 1 - protect;
      }
      if (radius <= 0) {
        if (!inPlace) {
          out[o] = src[o];
          out[o + 1] = src[o + 1];
          out[o + 2] = src[o + 2];
          out[o + 3] = src[o + 3];
        }
        continue;
      }
      // Levels array holds blurred pyramids for k=1..maxAfter; source (k=0)
      // is read directly. Clamp to the last segment so a full-radius pixel
      // blends to t=1 at the deepest pyramid level.
      const pos = radius / step;
      const k = Math.min(maxAfter - 1, Math.floor(pos));
      const t = Math.min(1, pos - k);
      if (k === 0) {
        const a = src[o + 3];
        const an = a / 255;
        p0[0] = src[o] * an;
        p0[1] = src[o + 1] * an;
        p0[2] = src[o + 2] * an;
        p0[3] = a;
      } else {
        sampleLevel(levels[k - 1], x, y, p0);
      }
      sampleLevel(levels[k], x, y, p1);
      const pr = p0[0] + (p1[0] - p0[0]) * t;
      const pg = p0[1] + (p1[1] - p0[1]) * t;
      const pb = p0[2] + (p1[2] - p0[2]) * t;
      const pa = p0[3] + (p1[3] - p0[3]) * t;
      if (pa <= 0.5) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
        out[o + 3] = 0;
      } else {
        const scale = 255 / pa;
        out[o] = Math.round(pr * scale);
        out[o + 1] = Math.round(pg * scale);
        out[o + 2] = Math.round(pb * scale);
        out[o + 3] = Math.round(pa);
      }
    }
  }
  return out;
}
