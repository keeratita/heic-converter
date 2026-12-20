import { Messages } from '../messages/core';
import { HeicConverterError } from '../errors';
import type { DepthMask, DepthPlane, ImageAdjustments } from '../types';
import {
  createCanvas,
  getContext2D,
  releaseCanvas,
  writeImageData,
} from './canvas';

/**
 * Depth-weighted blur — a LAZY chunk, fetched only when a conversion carries
 * a depth source (`adjustments.depthMask`, or a probed container depth plane
 * under `depthSource: 'auto'`; the opt-in-machinery precedent: encode-budget,
 * the EXIF editing machinery, and the native strategy all defer the same
 * way; the eager graph pays nothing for a feature most conversions never
 * touch). The helpers it needs live in the eager render stage; a lazy chunk
 * importing eager modules is the sanctioned edge direction.
 */

/** Default feather radius of the depth mask in source-image pixels — see `ImageAdjustments.depthFalloff`. */
const DEFAULT_DEPTH_FALLOFF = 48;

/**
 * Depth-weighted blur with either source. A usable container plane (unless
 * `depthSource: 'mask'`) is graded per pixel; otherwise the painted matte
 * plays the depth map's role — the subject (mask alpha, feathered by
 * `depthFalloff`) stays sharp, blur ramps across the feathered edge and
 * reaches `blur` px outside it. Both paths run at the full resolution of the
 * decoded raster in display orientation, BEFORE the output crop/resize
 * transform, so `blur` is in source-image pixels and the look is invariant
 * under output size. The render stage only fetches this chunk when a source
 * exists; the no-source return is defence in depth so a direct caller cannot
 * crash on it.
 */
export function applyDepthBlur(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  adjustments: ImageAdjustments,
  depthPlane: DepthPlane | null = null
): void {
  const radius = adjustments.blur as number;
  const plane = adjustments.depthSource === 'mask' ? null : depthPlane;
  if (plane !== null && plane.width > 0 && plane.height > 0) {
    applyDepthBlurFromPlane(ctx, canvas, adjustments, radius, plane);
    return;
  }
  const mask = adjustments.depthMask;
  if (mask === undefined) {
    return;
  }
  const falloff = adjustments.depthFalloff ?? DEFAULT_DEPTH_FALLOFF;

  // The painted matte, scaled to the full-resolution raster…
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

/**
 * Depth grading from the container's own depth plane: the portrait editors'
 * model, per pixel — blur weight from the depth distance to the focus point,
 * mixed between two levels (sharp and the full `blur` radius). Polarity is
 * deliberately ignored: |depth − focus| is invariant under a global flip, so
 * disparity and inverse-Z planes grade identically; `representation` stays
 * exposed to callers but does not change the mix. Two levels keep the
 * transient at three full-resolution buffers (raster, blurred layer, output
 * canvas); a true variable-radius pyramid would need K+1 and is out of
 * scope for a one-shot conversion.
 */
function applyDepthBlurFromPlane(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  adjustments: ImageAdjustments,
  radius: number,
  depthPlane: DepthPlane
): void {
  const w = canvas.width;
  const h = canvas.height;
  const { width: pw, height: ph, stride, plane } = depthPlane;
  // `stride` is libheif's row pitch in BYTES; 16-bit planes arrive as a
  // Uint16Array, so indexing in elements divides the byte width out.
  const row = stride / plane.BYTES_PER_ELEMENT;

  // Normalize the plane to 0..1. Polarity is deliberately NOT normalized:
  // the blur weight is |depth − focus| over max(focus, 1−focus), which is
  // invariant under a global flip, so near-high (disparity) and near-low (Z)
  // planes grade identically; `representation` stays exposed for callers.
  let min = Infinity;
  let max = -Infinity;
  for (let y = 0; y < ph; y++) {
    for (let x = 0; x < pw; x++) {
      const v = plane[y * row + x];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  const range = max - min;
  const invSpan = range === 0 ? 0 : 1 / range;
  const xs = new Int32Array(w);
  for (let x = 0; x < w; x++) {
    xs[x] = Math.min(pw - 1, Math.max(0, Math.floor((x / w) * pw)));
  }
  const focus = adjustments.focus ?? { x: 0.5, y: 0.5 };
  const focusPx = Math.min(pw - 1, Math.max(0, Math.floor(focus.x * pw)));
  const focusPy = Math.min(ph - 1, Math.max(0, Math.floor(focus.y * ph)));
  const focusDepth = (plane[focusPy * row + focusPx] - min) * invSpan;
  // max(f, 1−f) ≥ 0.5 always, so the fallback is unreachable defence in depth.
  /* v8 ignore next 1 */
  const maxDelta = Math.max(focusDepth, 1 - focusDepth) || 1;
  // Precompute the ramp weight per raw plane value once: the per-pixel loop
  // runs at full resolution, so the pow belongs in a table.
  const weights = new Float32Array(range + 1);
  for (let d = 0; d <= range; d++) {
    const t = Math.min(1, Math.max(0, Math.abs(d * invSpan - focusDepth) / maxDelta));
    weights[d] = Math.pow(t, 1.3);
  }

  // Raster + full-radius layer.
  const raster = ctx.getImageData(0, 0, w, h);
  const blurredCanvas = createCanvas(w, h);
  const blurredCtx = getContext2D(blurredCanvas);
  if (!blurredCtx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  blurredCtx.filter = `blur(${radius}px)`;
  blurredCtx.drawImage(canvas, 0, 0);
  const blurred = blurredCtx.getImageData(0, 0, w, h);
  releaseCanvas(blurredCanvas);

  // Optional painted matte protects the subject on top of the depth ramp.
  let matte: Uint8ClampedArray | null = null;
  if (adjustments.depthMask !== undefined) {
    const mask = adjustments.depthMask as DepthMask;
    const maskCanvas = createCanvas(w, h);
    const maskCtx = getContext2D(maskCanvas);
    if (!maskCtx) {
      throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
    }
    const maskNative = createCanvas(mask.width, mask.height);
    const maskNativeCtx = getContext2D(maskNative);
    if (!maskNativeCtx) {
      throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
    }
    writeImageData(
      maskNativeCtx,
      mask.data instanceof Uint8ClampedArray ? mask.data : new Uint8ClampedArray(mask.data),
      mask.width,
      mask.height
    );
    maskCtx.drawImage(maskNative, 0, 0, w, h);
    matte = maskCtx.getImageData(0, 0, w, h).data;
    releaseCanvas(maskNative);
    releaseCanvas(maskCanvas);
  }

  // Reuse the raster ImageData as the output buffer to keep peak memory down
  // at full resolution.
  for (let y = 0; y < h; y++) {
    const py = Math.min(ph - 1, Math.max(0, Math.floor((y / h) * ph)));
    const rowBase = py * row;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let weight = weights[plane[rowBase + xs[x]] - min];
      if (matte !== null) {
        weight *= 1 - matte[i + 3] / 255;
      }
      // RGB only — the alpha channel is NOT mixed. The blur filter's kernel
      // samples outside the raster at the canvas edges, so the blurred layer
      // carries semi-transparent alpha there (a measured mean of ~248/255,
      // dipping to ~64 at the border); mixing it would leak that into the
      // output and the JPEG encoder would composite the translucent pixels
      // over black, darkening the whole frame (the "ash" cast). The decoded
      // raster's own alpha is the truth — a color blur must not change it.
      for (let c = 0; c < 3; c++) {
        raster.data[i + c] += (blurred.data[i + c] - raster.data[i + c]) * weight;
      }
    }
  }
  ctx.putImageData(raster, 0, 0);
}
