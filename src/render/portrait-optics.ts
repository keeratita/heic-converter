/**
 * Shared pure portrait optical model: plane validation, aperture strength,
 * depth-range/nearness mapping, default focus heuristic, CoC radius inputs and
 * matte protection.
 *
 * Both portrait adapters consume this module for the JS-side model inputs.
 * Each adapter keeps its own CoC kernel and radius tuning (the pyramid and
 * disc renderers use different short-side fractions); the WebGL fragment
 * shader mirrors the scalar CoC/matte formula with the relief factor
 * interpolated from {@link MATTE_FOCUS_RELIEF_FACTOR}, and
 * `test/unit/portrait-webgl.test.ts` anchors that GLSL literal plus the
 * uniform wiring.
 */
import { HeicConverterError } from '../errors';
import { Messages } from '../messages/core';
import { PORTRAIT_MAX_APERTURE, PORTRAIT_MIN_APERTURE } from '../validate';
import type { DecodedDepth, DecodedMatte } from '../types';

/** Matte focus-relief multiplier shared with the GLSL `cocRadius` formula. */
export const MATTE_FOCUS_RELIEF_FACTOR = 4;

/** Structural validation for the raster, depth plane and optional matte. */
export function validatePortraitPlanes(
  image: { data: Uint8ClampedArray; width: number; height: number },
  depth: DecodedDepth,
  matte?: DecodedMatte
): void {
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
}

export function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Validates the simulated f-number and returns the monotonic CoC strength:
 * f/16 is the no-op endpoint, f/1.4 the maximum.
 */
export function portraitStrength(aperture: number): number {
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

/**
 * Normalized nearness in [0, 1] (0 = far, 1 = near): `uniform-z` maps larger
 * stored values to farther depths, so its samples are inverted.
 */
export function sampleNearness(
  sample: number,
  min: number,
  max: number,
  invert: boolean
): number {
  const norm = clamp01((sample - min) / (max - min));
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

/** Derived scalar inputs shared by a renderer's per-pixel loop. */
export interface PortraitOptics {
  min: number;
  max: number;
  invert: boolean;
  focus: number;
  hasExplicitFocus: boolean;
  maxRadius: number;
  matteMax: number;
}

export interface PortraitOpticsOptions {
  focus?: number;
  matte?: DecodedMatte;
  /**
   * Internal preview fast path: a default-focus plane already resolved for
   * this depth map. It leaves `hasExplicitFocus` false so matte-protection
   * semantics stay those of the default-focus heuristic; ignored when
   * `focus` is set.
   */
  resolvedDefaultFocus?: number;
}

/** Resolves the default focus plane (90th-percentile nearness) for a depth map. */
export function resolvePortraitDefaultFocus(depth: DecodedDepth): number {
  const { min, max } = depthRange(depth);
  return defaultFocus(depth, min, max, depth.representation === 'uniform-z');
}

/**
 * Resolves nearness range, focus plane, blur radius scale and matte range from
 * one depth plane and the caller's radius tuning.
 */
export function resolvePortraitOptics(
  depth: DecodedDepth,
  options: PortraitOpticsOptions,
  image: { width: number; height: number },
  maxRadiusFraction: number
): PortraitOptics {
  const { min, max } = depthRange(depth);
  const invert = depth.representation === 'uniform-z';
  const hasExplicitFocus = options.focus !== undefined;
  const focus = hasExplicitFocus
    ? clamp01(options.focus!)
    : options.resolvedDefaultFocus ?? defaultFocus(depth, min, max, invert);
  const maxRadius = Math.max(2, Math.min(image.width, image.height) * maxRadiusFraction);
  const matteMax = options.matte ? (options.matte.bitDepth === 8 ? 255 : 65535) : 1;
  return { min, max, invert, focus, hasExplicitFocus, maxRadius, matteMax };
}

/**
 * Matte damping factor: Apple's portrait effects matte encodes 1 = foreground
 * subject (keep sharp), 0 = background. With an explicit focus dragged well
 * behind the subject, relax damping so the subject can blur naturally.
 */
export function matteProtection(
  matteAlpha: number,
  disparity: number,
  focus: number,
  hasExplicitFocus: boolean
): number {
  return hasExplicitFocus
    ? matteAlpha * (1 - clamp01((disparity - focus) * MATTE_FOCUS_RELIEF_FACTOR))
    : matteAlpha;
}
