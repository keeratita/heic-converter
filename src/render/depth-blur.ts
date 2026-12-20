import { Messages } from '../messages/core';
import { HeicConverterError } from '../errors';
import type { DepthMask, ImageAdjustments } from '../types';
import {
  createCanvas,
  getContext2D,
  releaseCanvas,
  writeImageData,
} from './canvas';

/**
 * Depth-weighted blur — a LAZY chunk, fetched only when a conversion carries
 * `adjustments.depthMask` (the opt-in-machinery precedent: encode-budget,
 * the EXIF editing machinery, and the native strategy all defer the same
 * way; the eager graph pays nothing for a feature most conversions never
 * touch). The helpers it needs live in the eager render stage; a lazy chunk
 * importing eager modules is the sanctioned edge direction.
 */

/** Default feather radius of the depth mask in target pixels — see `ImageAdjustments.depthFalloff`. */
const DEFAULT_DEPTH_FALLOFF = 48;

/**
 * Depth-weighted blur: the matte plays the depth map's role. The subject
 * (mask alpha, feathered by `depthFalloff`) stays sharp; blur ramps across
 * the feathered edge and reaches `blur` px outside it — the Portrait
 * interaction shape without a depth map in the file (an exported HEIC does
 * not carry one). Canvas-ops only (no per-pixel JS), at target resolution in
 * DISPLAY orientation: the matte never touches stored-pixel coordinates.
 */
export function applyDepthBlur(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  adjustments: ImageAdjustments
): void {
  const mask = adjustments.depthMask as DepthMask;
  const radius = adjustments.blur as number;
  const falloff = adjustments.depthFalloff ?? DEFAULT_DEPTH_FALLOFF;

  // The painted matte, scaled to the target raster…
  const maskNative = createCanvas(mask.width, mask.height);
  const maskNativeCtx = getContext2D(maskNative);
  if (!maskNativeCtx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  // `ImageData` demands a clamped view — a plain Uint8Array mask is copied.
  writeImageData(
    maskNativeCtx,
    mask.data instanceof Uint8ClampedArray ? mask.data : new Uint8ClampedArray(mask.data),
    mask.width,
    mask.height
  );
  // …then feathered: the mask's own blur radius IS the ramp width between
  // subject and full blur. Self-draw is spec-safe (the source is snapshotted).
  const maskCanvas = createCanvas(canvas.width, canvas.height);
  const maskCtx = getContext2D(maskCanvas);
  if (!maskCtx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  maskCtx.drawImage(maskNative, 0, 0, maskCanvas.width, maskCanvas.height);
  maskCtx.filter = `blur(${falloff}px)`;
  maskCtx.drawImage(maskCanvas, 0, 0);

  // Full-radius blurred layer, plus the sharp raster masked by the feather.
  const blurred = createCanvas(canvas.width, canvas.height);
  const blurredCtx = getContext2D(blurred);
  if (!blurredCtx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  blurredCtx.filter = `blur(${radius}px)`;
  blurredCtx.drawImage(canvas, 0, 0);
  const sharp = createCanvas(canvas.width, canvas.height);
  const sharpCtx = getContext2D(sharp);
  if (!sharpCtx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  sharpCtx.drawImage(canvas, 0, 0);
  sharpCtx.globalCompositeOperation = 'destination-in';
  sharpCtx.drawImage(maskCanvas, 0, 0);

  // Replace the raster with the blurred layer, then lay the sharp overlay.
  ctx.globalCompositeOperation = 'copy';
  ctx.drawImage(blurred, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.drawImage(sharp, 0, 0);

  releaseCanvas(maskNative);
  releaseCanvas(maskCanvas);
  releaseCanvas(blurred);
  releaseCanvas(sharp);
}
