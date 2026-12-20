import type { CropOptions, DecodedImage, DepthPlane, ImageAdjustments, ImageFormat, ResizeOptions } from '../types';
import { Messages } from '../messages/core';
import { HeicConverterError } from '../errors';
import { throwIfAborted, validateCrop, validateFormat, validateResize } from '../validate';

// Option validators live in `src/validate.ts`, the single source of truth
// shared with the orchestration layer; the render stage imports them directly
// for its up-front re-checks.

/**
 * Max canvas dimension per side (browsers cap around this): turns absurd scale
 * factors into a clear error instead of an allocation failure. The WASM
 * wrapper (`main.cpp`) and the native strategy apply the same cap before
 * allocating — keep them in sync.
 */
export const MAX_CANVAS_DIMENSION = 16384;

/**
 * Cheap probe safe to call before an expensive decode. Throws unwrapped (with
 * an actionable message) in environments with neither `OffscreenCanvas` nor
 * `HTMLCanvasElement` — notably plain Node.js, where encoding is unsupported
 * even though decoding works.
 */
export function assertEncodeEnvironment(): void {
  if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') {
    throw new HeicConverterError('unsupported_environment', Messages.CanvasUnsupported);
  }
}

// Environment probe: some browsers cannot encode AVIF via canvas (e.g.
// Safari) and per spec `toBlob` silently falls back to PNG — trusting the
// requested type would emit a PNG under an AVIF label. Probed once. `false`
// is a definitive refusal (the only verdict that may produce
// `format_unsupported`); `undefined` is indeterminate (wedged `toBlob`,
// throwing canvas under memory pressure) — callers proceed and let the
// encode-time `blob.type` check decide.
type AvifSupport = boolean | undefined;

let avifSupport: Promise<AvifSupport> | null = null;

/** How long the probe's `toBlob` may take before the attempt is deemed indeterminate. Exported so tests control the window. */
export const AVIF_PROBE_TIMEOUT_MS = 5000;

/**
 * An indeterminate verdict is never cached as truth, but re-probing per call
 * would make a starved host pay the full timeout each time; the latest "don't
 * know" is honoured for this cooldown. Exported so tests advance past it, not
 * around it.
 */
export const AVIF_INDETERMINATE_COOLDOWN_MS = 10000;
let indeterminateUntil = 0;

async function runAvifProbe(): Promise<AvifSupport> {
  let probe: HTMLCanvasElement | OffscreenCanvas;
  try {
    probe = createCanvas(1, 1);
  } catch {
    // Could not even allocate the 1×1 canvas (memory pressure): that says
    // nothing about AVIF support, so leave the cache unset and re-probe.
    return undefined;
  }
  const pending = canvasToBlob(probe, 'image/avif');
  // `toBlob` callbacks can be starved (backgrounded tabs): race against a
  // deadline so a wedged probe can neither hang later conversions nor poison
  // the cache with a false negative.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), AVIF_PROBE_TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([pending, deadline]);
    // `undefined` = indeterminate: a starved 1×1 `toBlob` says nothing about
    // support; awaiters must not reject `format_unsupported` on it.
    return result === 'timeout' ? undefined : result.type === 'image/avif' && result.size > 0;
  } finally {
    /* v8 ignore else -- the deadline executor assigns timer synchronously */
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    releaseCanvas(probe);
  }
}

export function canEncodeAvif(): Promise<AvifSupport> {
  if (avifSupport === null) {
    if (Date.now() < indeterminateUntil) {
      return Promise.resolve(undefined);
    }
    // An encode *rejection* (null `toBlob` callback, `convertToBlob()`
    // EncodingError) is what engines do under memory/GPU pressure, not a
    // support verdict — it maps to indeterminate like a starved callback.
    // Only a completed probe producing a non-AVIF (or empty) blob is a
    // definitive `false`; indeterminate stays uncached but starts the
    // cooldown so a burst shares one starved window.
    const attempt = runAvifProbe().catch(() => undefined);
    avifSupport = attempt;
    void attempt.then((result) => {
      if (result === undefined && avifSupport === attempt) {
        avifSupport = null;
        indeterminateUntil = Date.now() + AVIF_INDETERMINATE_COOLDOWN_MS;
      }
    });
  }
  return avifSupport;
}

/**
 * Up-front capability gate for the chosen output format, safe to call before
 * an expensive decode. Only a definitive `false` rejects here; indeterminate
 * defers to the encode-time `blob.type` re-check in `renderAndEncode`.
 */
export async function assertEncodeCapability(format: ImageFormat): Promise<void> {
  validateFormat(format);
  if (String(format).toLowerCase() === 'avif' && (await canEncodeAvif()) === false) {
    throw new HeicConverterError('format_unsupported', Messages.FormatUnsupported('avif'));
  }
}

/** @internal Reset the cached AVIF capability probe (tests only). */
export function __resetAvifProbe(): void {
  avifSupport = null;
  indeterminateUntil = 0;
}

/** @internal Re-arm the one-shot EXIF-chunk warning (tests only). */
export function __resetExifChunkWarning(): void {
  exifChunkWarned = false;
}

/** @internal Re-arm the one-shot EXIF-strip-withheld warning (tests only). */
export function __resetExifStripWithheldWarning(): void {
  exifStripWithheldWarned = false;
}

let depthBlurChunkWarned = false;

/**
 * @internal Records a failed `depth-blur` chunk fetch, warning once per
 * realm: the conversion degrades to the uniform blur, and the warning keeps
 * that degradation distinguishable from a conversion that never asked for
 * depth-weighted blur at all.
 */
export function notifyDepthBlurChunkLoadFailure(): void {
  if (depthBlurChunkWarned) {
    return;
  }
  depthBlurChunkWarned = true;
  console.warn(Messages.DepthBlurChunkWarning);
}

/** @internal Re-arm the one-shot depth-blur chunk warning (tests only). */
export function __resetDepthBlurChunkWarning(): void {
  depthBlurChunkWarned = false;
}

/**
 * Computes the target dimensions for the given resize options.
 * `scale` takes precedence over `maxWidth`/`maxHeight`; the latter only
 * downscale (never upscale) while preserving the aspect ratio.
 */
export function computeTargetSize(
  width: number,
  height: number,
  resize?: ResizeOptions
): { width: number; height: number } {
  validateResize(resize);
  if (!resize) {
    return { width, height };
  }

  const { maxWidth, maxHeight, scale } = resize;

  if (scale !== undefined) {
    const targetWidth = Math.max(1, Math.round(width * scale));
    const targetHeight = Math.max(1, Math.round(height * scale));
    validateTargetSize(targetWidth, targetHeight);
    return { width: targetWidth, height: targetHeight };
  }

  if (maxWidth === undefined && maxHeight === undefined) {
    return { width, height };
  }

  const ratio = Math.min(
    maxWidth !== undefined ? maxWidth / width : Number.POSITIVE_INFINITY,
    maxHeight !== undefined ? maxHeight / height : Number.POSITIVE_INFINITY
  );

  if (ratio >= 1) {
    return { width, height };
  }

  // Clamp the constrained dimension so rounding can never exceed the
  // requested bound (relevant for fractional bounds).
  const targetWidth = Math.min(
    Math.max(1, Math.round(width * ratio)),
    maxWidth !== undefined ? Math.floor(maxWidth) : Number.POSITIVE_INFINITY
  );
  const targetHeight = Math.min(
    Math.max(1, Math.round(height * ratio)),
    maxHeight !== undefined ? Math.floor(maxHeight) : Number.POSITIVE_INFINITY
  );

  validateTargetSize(targetWidth, targetHeight);
  return { width: targetWidth, height: targetHeight };
}

function validateTargetSize(width: number, height: number): void {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width > MAX_CANVAS_DIMENSION ||
    height > MAX_CANVAS_DIMENSION
  ) {
    throw new HeicConverterError('invalid_resize', Messages.TargetSizeTooLarge(width, height, MAX_CANVAS_DIMENSION));
  }
}

/**
 * Converts a Blob to a base64 data URL (`blob.arrayBuffer()` + `btoa`; both
 * present on every host that reaches the render stage). Encoding failure is a
 * `render_encode_failed`.
 */
export async function blobToBase64(blob: Blob): Promise<string> {
  try {
    const arrayBuffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);

    // Convert in chunks to avoid "Maximum call stack size exceeded" when
    // spreading large byte arrays (e.g. high-resolution HEIC photos).
    let binary = '';
    const chunkSize = 0x8000; // 32KB
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }

    const base64 = btoa(binary);
    return `data:${blob.type};base64,${base64}`;
  } catch (error) {
    throw new HeicConverterError(
      'render_encode_failed',
      Messages.BlobToBase64FailedWithCause(error instanceof Error ? error.message : String(error)),
      { cause: error }
    );
  }
}

/**
 * Encodes a canvas via the encoder it exposes — `convertToBlob` for an
 * `OffscreenCanvas`, `toBlob` for an `HTMLCanvasElement`. A null blob from
 * the latter is a `render_encode_failed`.
 */
export function canvasToBlob(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  type: string,
  quality?: number
): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return canvas.convertToBlob({ type, quality });
  }

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new HeicConverterError('render_encode_failed', Messages.CanvasToBlobFailed(type)));
        }
      },
      type,
      quality
    );
  });
}

// Creates a canvas of the given size, preferring `OffscreenCanvas`.
export function createCanvas(width: number, height: number): HTMLCanvasElement | OffscreenCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  throw new HeicConverterError('unsupported_environment', Messages.CanvasUnsupported);
}

/**
 * The render-stage options bag — the 10th `renderAndEncode` parameter. Named
 * fields so future render options never churn the frozen nine-positional
 * prefix. Internal: not re-exported from the package entry.
 */
export interface RenderOptions {
  colorSpace?: 'srgb' | 'display-p3';
  background?: string;
  adjustments?: ImageAdjustments;
  /**
   * The container's decoded depth plane when the caller probed one (see
   * `IHeicDecoder.decodeDepth`); the depth-weighted blur grades per pixel
   * from it. Null/absent falls back to the painted matte, then the uniform
   * sweep.
   */
  depthPlane?: DepthPlane | null;
}

/**
 * The effective container depth plane: honored only when the caller has not
 * forced the painted matte (`depthSource: 'mask'`) and the plane is usable.
 * A probe can hand back a zero-dimension plane for a malformed depth item,
 * and an injected decoder can return mismatched dimensions/stride/data; any
 * of those must fall through to the matte/uniform paths, not grade from
 * nothing (or loop on a non-finite dimension).
 */
function effectiveDepthPlane(
  adjustments: ImageAdjustments | undefined,
  depthPlane: DepthPlane | null | undefined
): DepthPlane | null {
  if (adjustments?.depthSource === 'mask') {
    return null;
  }
  if (depthPlane === null || depthPlane === undefined) {
    return null;
  }
  const { width, height, stride } = depthPlane;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    return null;
  }
  // `plane` is untrusted at runtime (an injected decoder can return anything):
  // a missing/non-view plane or one whose element width is not 1 or 2 bytes
  // must be rejected rather than throwing on `.BYTES_PER_ELEMENT`/indexing.
  const plane: unknown = depthPlane.plane;
  if (!ArrayBuffer.isView(plane)) {
    return null;
  }
  const elementBytes = (plane as { BYTES_PER_ELEMENT?: unknown }).BYTES_PER_ELEMENT;
  if (elementBytes !== 1 && elementBytes !== 2) {
    return null;
  }
  const length = (plane as Uint8Array | Uint16Array).length;
  if (!Number.isInteger(stride) || stride <= 0 || stride % elementBytes !== 0) {
    return null;
  }
  const row = stride / elementBytes;
  if (row < width || length < (height - 1) * row + width) {
    return null;
  }
  return depthPlane;
}

/**
 * Whether the depth-weighted pass will run: `blur > 0` with a usable depth
 * source — the container plane unless `depthSource: 'mask'`, otherwise the
 * painted matte. One definition shared by the render stage and
 * `buildAdjustmentFilter`, so the uniform `blur()` and the depth pass can
 * never both apply.
 */
export function depthPassActive(
  adjustments: ImageAdjustments,
  depthPlane: DepthPlane | null = null
): boolean {
  if ((adjustments.blur ?? 0) <= 0) {
    return false;
  }
  return effectiveDepthPlane(adjustments, depthPlane) !== null || adjustments.depthMask !== undefined;
}

/**
 * The canvas-filter string for an adjustments bag: components in a fixed
 * order, defaults omitted (a blur of `0` or a multiplier of `1` contributes
 * nothing), so an all-default bag yields `''` — which `ctx.filter` reads as
 * "none" and costs nothing. Exported for the unit tests; the order is part
 * of the contract (blur before the tone multipliers). Pass the same plane the
 * render stage received so `blur()` is omitted whenever the depth pass takes
 * it over (a mask, or a usable container plane).
 */
export function buildAdjustmentFilter(
  adjustments: ImageAdjustments,
  depthPlane: DepthPlane | null = null
): string {
  const parts: string[] = [];
  // With a depth source, `blur` is the depth ramp's outer radius applied by
  // the depth pass — not a uniform filter component (double-applying would
  // blur the subject too).
  if (!depthPassActive(adjustments, depthPlane) && adjustments.blur !== undefined && adjustments.blur > 0) {
    parts.push(`blur(${adjustments.blur}px)`);
  }
  if (adjustments.brightness !== undefined && adjustments.brightness !== 1) {
    parts.push(`brightness(${adjustments.brightness})`);
  }
  if (adjustments.contrast !== undefined && adjustments.contrast !== 1) {
    parts.push(`contrast(${adjustments.contrast})`);
  }
  if (adjustments.saturation !== undefined && adjustments.saturation !== 1) {
    parts.push(`saturate(${adjustments.saturation})`);
  }
  return parts.join(' ');
}

// The single 2D-context seam: the color space rides on the creation-time
// settings (the OffscreenCanvas constructor takes only (width, height) —
// there is no constructor-level color space). Engines that ignore the request
// yield an sRGB context and we proceed silently — unlike AVIF there is no
// mislabel hazard. The settings argument is passed ONLY when requested so
// existing getContext('2d') call shapes (and their test mocks) stay exact.
export function getContext2D(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  colorSpace?: 'srgb' | 'display-p3'
): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (colorSpace !== undefined) {
    return canvas.getContext('2d', { colorSpace }) as
      | CanvasRenderingContext2D
      | OffscreenCanvasRenderingContext2D
      | null;
  }
  return canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
}

/**
 * Pre-decode semantic gate for `background`: parses the CSS color on a
 * throwaway 1×1 canvas so an unparsable value rejects with `invalid_input`
 * BEFORE any decoder work (the repo's validate-before-decode rule). An
 * unparsable assignment leaves `fillStyle` unchanged, so the candidate is
 * tried against two DISTINCT canaries. The invariant: a valid candidate's
 * serialization equals at most ONE distinct canary, so at least one
 * iteration moves `fillStyle` off the canary; an invalid one never moves
 * (every iteration fails → reject). A third canary would be dead weight —
 * its iteration only ever runs for unparsable inputs, where it cannot change
 * the verdict. DOM-less realms never reach here — the environment gate
 * (`assertEncodeEnvironment`) fires first, as with every canvas-dependent path.
 */
export function assertBackgroundColor(background?: string): void {
  if (background === undefined) return;
  const canvas = createCanvas(1, 1);
  const ctx = getContext2D(canvas);
  if (!ctx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }
  let parsed = false;
  for (const canary of ['#f0f1f2', '#e0e1e2']) {
    ctx.fillStyle = canary;
    ctx.fillStyle = background;
    if (ctx.fillStyle !== canary) {
      parsed = true;
      break;
    }
  }
  releaseCanvas(canvas);
  if (!parsed) {
    throw new HeicConverterError('invalid_input', Messages.BackgroundInvalid(background));
  }
}

// Releases the backing store of a canvas so its memory can be reclaimed
// before a long-running encode step.
export function releaseCanvas(canvas: HTMLCanvasElement | OffscreenCanvas): void {
  // `OffscreenCanvas.close()` exists at runtime but is missing from the
  // TypeScript DOM lib, so probe it structurally.
  const closable = canvas as OffscreenCanvas & { close?: () => void };
  if (typeof closable.close === 'function') {
    closable.close();
  } else {
    (canvas as HTMLCanvasElement).width = 0;
  }
}

export function writeImageData(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  data: Uint8ClampedArray,
  width: number,
  height: number
): void {
  if (typeof ImageData !== 'undefined') {
    // The WASM decoder produces a standard `ArrayBuffer`-backed
    // `Uint8ClampedArray`; the cast only papers over TypeScript's
    // `ArrayBufferLike` view of it.
    ctx.putImageData(
      new ImageData(data as unknown as Uint8ClampedArray<ArrayBuffer>, width, height),
      0,
      0
    );
  } else {
    // Fallback for environments without the `ImageData` constructor but with
    // `ctx.createImageData`.
    const created = ctx.createImageData(width, height);
    created.data.set(data);
    ctx.putImageData(created, 0, 0);
  }
}

// Canvas transform matrices mapping stored `w×h` pixels into their
// EXIF-orientation display space (orientations 2–8; 5–8 swap the axes).
// Returns null for orientation 1 (identity). Composed with the resize scale
// before `setTransform`, so rotation and downscale share one `drawImage`.
function orientationMatrix(
  orientation: number,
  w: number,
  h: number
): readonly [number, number, number, number, number, number] | null {
  switch (orientation) {
    case 2:
      return [-1, 0, 0, 1, w, 0];
    case 3:
      return [-1, 0, 0, -1, w, h];
    case 4:
      return [1, 0, 0, -1, 0, h];
    case 5:
      return [0, 1, 1, 0, 0, 0];
    case 6:
      return [0, 1, -1, 0, h, 0];
    case 7:
      return [0, -1, -1, 0, h, w];
    case 8:
      return [0, -1, 1, 0, 0, w];
    default:
      return null;
  }
}

// Normalizes a `DecodedImage` orientation to a usable EXIF value (1-8).
// Anything else (absent, injected decoder, garbage) means identity.
function effectiveOrientation(orientation: number | undefined, apply: boolean): number {
  if (!apply || typeof orientation !== 'number' || !Number.isInteger(orientation)) {
    return 1;
  }
  return orientation >= 1 && orientation <= 8 ? orientation : 1;
}

let exifChunkWarned = false;

/**
 * @internal Marks the lazy `exif` chunk as unavailable, warning once per
 * realm. Shared by `withExif` and `convertHeic`'s pre-render edit pass so a
 * failed fetch never emits two warnings for the same conversion.
 */
export function notifyExifChunkLoadFailure(): void {
  if (exifChunkWarned) {
    return;
  }
  exifChunkWarned = true;
  console.warn(Messages.ExifChunkLoadWarning);
}

let exifStripWithheldWarned = false;

/**
 * @internal Records a fail-closed EXIF withhold (a requested strip whose
 * verification failed), warning once per realm. The chunk warning's
 * indistinguishability principle applies to the structural path too: a
 * withheld injection must not look like a file with no Exif item — and a
 * `'safe'` caller silently losing the camera parameters it was promised is
 * exactly the kind of degradation an operator needs a breadcrumb for.
 */
export function notifyExifStripWithheld(): void {
  if (exifStripWithheldWarned) {
    return;
  }
  exifStripWithheldWarned = true;
  console.warn(Messages.ExifStripWithheldWarning);
}

// Re-injects the source EXIF block into freshly encoded JPEG/PNG bytes when
// `preserveExif` is on. Fail-safe: returns the original blob when the flag is
// off, no block was decoded, or the injector refused to modify unparsable
// output — metadata loss beats a corrupt image, always.
async function withExif(
  blob: Blob,
  decoded: DecodedImage,
  preserveExif: boolean,
  kind: 'jpeg' | 'png',
  normalizeOrientation: boolean
): Promise<Blob> {
  const rawExif = decoded.exif;
  if (!preserveExif || !rawExif || rawExif.length === 0) {
    return blob;
  }
  // Opt-in (metadata can carry GPS), so the injectors are a lazy chunk. A
  // failed fetch is part of the fail-safe contract: convert without EXIF, but
  // say so once — a missing `dist/exif-*.mjs` must not look like a file with
  // no Exif item.
  const exifModule = await import('./exif').catch(() => null);
  if (!exifModule) {
    notifyExifChunkLoadFailure();
    return blob;
  }
  const { injectExifIntoJpeg, injectExifIntoPng, normalizeOrientationTag } = exifModule;
  // The rendered raster is upright whenever the pending rotation was applied
  // (or none was): the tag must say "normal" or consumers rotate a second
  // time. With `applyOrientation: false` the tag legitimately describes the
  // stored geometry — keep it verbatim.
  const exif = normalizeOrientation ? normalizeOrientationTag(rawExif) : rawExif;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const injected =
    kind === 'jpeg' ? injectExifIntoJpeg(bytes, exif) : injectExifIntoPng(bytes, exif);
  if (injected === bytes) {
    return blob;
  }
  // `injected` is only distinct from `bytes` when the injector built a fresh
  // whole-buffer `Uint8Array`, so `.buffer` is its complete payload.
  return new Blob([injected.buffer as ArrayBuffer], { type: blob.type });
}

/**
 * Renders `DecodedImage` pixel data onto a canvas and encodes it into the
 * target format. `maxBytes` (validated lossy-only) turns the encode stage
 * into a bounded quality search over the SAME raster; `signal` lets an
 * abort land between encode attempts. `renderOptions` (the 10th, trailing
 * bag) carries the render-stage options that must not churn the frozen
 * nine-positional prefix: `colorSpace` tags every canvas of the conversion
 * through the context-creation settings, and `background` composites the
 * raster over a matte color before encode.
 */
export async function renderAndEncode(
  decoded: DecodedImage,
  format: ImageFormat,
  quality: number,
  resize?: ResizeOptions,
  applyOrientation = true,
  crop?: CropOptions,
  preserveExif = false,
  maxBytes?: number,
  signal?: AbortSignal,
  renderOptions?: RenderOptions
): Promise<Blob> {
  // Reject unknown formats before any canvas or pixel work.
  validateFormat(format);
  validateCrop(crop);

  const normalizedFormat = format.toLowerCase();
  // AVIF cannot be encoded by every canvas implementation and a failed
  // `toBlob()` would silently emit a PNG. Only a definitive `false` rejects;
  // indeterminate defers to the `blob.type` check below.
  if (normalizedFormat === 'avif' && (await canEncodeAvif()) === false) {
    throw new HeicConverterError('format_unsupported', Messages.FormatUnsupported('avif'));
  }

  const { width, height, data } = decoded;

  // Dimensions must be positive integers before they are used for buffer
  // sizing, canvas allocation, and SVG serialization.
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new HeicConverterError('render_encode_failed', Messages.InvalidDimensions(width, height));
  }

  const expectedLength = width * height * 4;
  if (data.length !== expectedLength) {
    throw new HeicConverterError(
      'render_encode_failed',
      Messages.DataLengthMismatch(expectedLength, width, height, data.length)
    );
  }

  const orientation = effectiveOrientation(decoded.orientation, applyOrientation);
  // The injected EXIF may keep its orientation tag verbatim only when a
  // pending rotation was NOT applied (`applyOrientation: false` keeps the
  // stored geometry); upright output needs tag 274 normalized to 1.
  const pendingRotation =
    decoded.orientation !== undefined && decoded.orientation >= 2 && decoded.orientation <= 8;
  const normalizeExifOrientation = !pendingRotation || applyOrientation;
  const matrix = orientationMatrix(orientation, width, height);
  const swapsAxes = orientation >= 5;
  const displayWidth = swapsAxes ? height : width;
  const displayHeight = swapsAxes ? width : height;

  // Crop operates on the display geometry (what the user sees); the crop
  // region then becomes the input space for resize.
  const cropX = crop?.x ?? 0;
  const cropY = crop?.y ?? 0;
  const regionWidth = crop ? crop.width : displayWidth;
  const regionHeight = crop ? crop.height : displayHeight;
  if (crop && (cropX + regionWidth > displayWidth || cropY + regionHeight > displayHeight)) {
    throw new HeicConverterError(
      'invalid_crop',
      Messages.CropOutOfBounds(cropX, cropY, regionWidth, regionHeight, displayWidth, displayHeight)
    );
  }

  const target = computeTargetSize(regionWidth, regionHeight, resize);
  const needsResize = target.width !== regionWidth || target.height !== regionHeight;
  const needsTransform = matrix !== null || crop !== undefined;

  const colorSpace = renderOptions?.colorSpace;
  const background = renderOptions?.background;
  const adjustments = renderOptions?.adjustments;
  const depthPlane = renderOptions?.depthPlane ?? null;
  const depthWanted = adjustments !== undefined && depthPassActive(adjustments, depthPlane);
  // Fetch the depth pass BEFORE drawing: a failed fetch must leave `blur()`
  // in the filtered draw as the uniform fallback, which means the filter
  // string has to know whether the depth pass is available.
  const depthModule = depthWanted ? await import('./depth-blur').catch(() => null) : null;
  // When the depth chunk failed to load, drop the depth source from the
  // filter inputs so `buildAdjustmentFilter` keeps the uniform `blur()`.
  const filterAdjustments =
    depthWanted && depthModule === null && adjustments !== undefined
      ? { ...adjustments, depthMask: undefined, depthSource: 'mask' as const }
      : adjustments;
  const canvas = createCanvas(target.width, target.height);
  const ctx = getContext2D(canvas, colorSpace);
  if (!ctx) {
    throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
  }

  // `background` forces the source-canvas path even without transform/resize:
  // `putImageData` on the target would OVERWRITE the matte, so the raster is
  // drawn through instead (alpha composites naturally over the fill).
  // `adjustments` force the same path: `putImageData` IGNORES `ctx.filter`,
  // so the tuning needs a filtered draw — at native resolution, which makes
  // the blur radius source-pixels and scale-invariant under the later
  // transform/resize draws.
  if (needsTransform || needsResize || background !== undefined || adjustments !== undefined) {
    // Pixels land on a full-resolution source canvas first; the browser's
    // high-quality resampling (and, when pending, the EXIF orientation and
    // the crop translation) is applied by drawing it through a transform.
    const sourceCanvas = createCanvas(width, height);
    const sourceCtx = getContext2D(sourceCanvas, colorSpace);
    if (!sourceCtx) {
      throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
    }
    if (adjustments !== undefined) {
      // Scratch canvas holds the raw raster; the filtered draw applies the
      // adjustments at 1:1 scale (identity transform — unambiguous filter
      // semantics, blur radius in source pixels).
      const scratch = createCanvas(width, height);
      const scratchCtx = getContext2D(scratch, colorSpace);
      if (!scratchCtx) {
        throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
      }
      writeImageData(scratchCtx, data, width, height);
      sourceCtx.filter = buildAdjustmentFilter(
        filterAdjustments as ImageAdjustments,
        depthModule === null ? null : depthPlane
      );
      sourceCtx.drawImage(scratch, 0, 0);
      releaseCanvas(scratch);
    } else {
      writeImageData(sourceCtx, data, width, height);
    }
    if (background !== undefined) {
      // Fill BEFORE any transform/draw: the fill covers the post-transform
      // target geometry in device space, and the source then composites
      // over it. (The target ctx has no transform set yet at this point.)
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, target.width, target.height);
    }
    // Depth-weighted blur grades the FULL-RESOLUTION raster BEFORE the
    // output crop/resize transform, so `blur` is a source-image-pixel radius
    // and the look is invariant under the output size (preview and Original
    // export carry the same depth treatment). A pending EXIF orientation is
    // baked into a display-space canvas first: the focus point and the depth
    // plane are display-space quantities, and grading the stored orientation
    // would rotate the ramp away from where the user tapped.
    let gradedCanvas = sourceCanvas;
    let gradedCtx = sourceCtx;
    if (depthWanted && adjustments !== undefined) {
      if (depthModule) {
        if (matrix !== null) {
          gradedCanvas = createCanvas(displayWidth, displayHeight);
          const displayCtx = getContext2D(gradedCanvas, colorSpace);
          if (!displayCtx) {
            throw new HeicConverterError('render_encode_failed', Messages.ContextUnavailable);
          }
          gradedCtx = displayCtx;
          gradedCtx.setTransform(matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5]);
          gradedCtx.drawImage(sourceCanvas, 0, 0);
          releaseCanvas(sourceCanvas);
        }
        // `applyDepthBlur` re-applies the `depthSource` policy; handing it
        // the effective plane keeps a forced matte from ever grading the
        // file's.
        depthModule.applyDepthBlur(
          gradedCtx,
          gradedCanvas,
          adjustments,
          effectiveDepthPlane(adjustments, depthPlane)
        );
      } else {
        // A failed fetch already kept the uniform `blur()` in the filtered
        // draw above; the one-time warning naming the missing file makes
        // that fallback distinguishable from a conversion that simply never
        // asked for depth-weighted blur.
        notifyDepthBlurChunkLoadFailure();
      }
    }
    if (needsTransform) {
      // Compose crop translate → resize scale in one canvas transform:
      // `setTransform` maps pixel p=(px,py) to (A·px + C·py + E, B·px + D·py
      // + F). When the depth pass ran in display space the orientation is
      // already baked into `gradedCanvas`, so its matrix drops out here.
      const sx = target.width / regionWidth;
      const sy = target.height / regionHeight;
      const srcMatrix = gradedCanvas === sourceCanvas ? matrix : null;
      const a = srcMatrix ? srcMatrix[0] : 1;
      const b = srcMatrix ? srcMatrix[1] : 0;
      const c = srcMatrix ? srcMatrix[2] : 0;
      const d = srcMatrix ? srcMatrix[3] : 1;
      const e = srcMatrix ? srcMatrix[4] : 0;
      const f = srcMatrix ? srcMatrix[5] : 0;
      ctx.setTransform(a * sx, b * sy, c * sx, d * sy, sx * (e - cropX), sy * (f - cropY));
      ctx.drawImage(gradedCanvas, 0, 0);
    } else {
      ctx.drawImage(gradedCanvas, 0, 0, target.width, target.height);
    }
    // The full-resolution source canvas is no longer needed; release it
    // before the (potentially slow) encode step to cap peak memory.
    releaseCanvas(gradedCanvas);
  } else {
    writeImageData(ctx, data, width, height);
  }

  if (normalizedFormat === 'png') {
    const blob = await canvasToBlob(canvas, 'image/png');
    releaseCanvas(canvas);
    return withExif(blob, decoded, preserveExif, 'png', normalizeExifOrientation);
  }
  if (normalizedFormat === 'svg') {
    // SVG wrapping of the raster image (an `<image>` element embedding a
    // PNG — a wrapper format, not vector output; PNG is smaller).
    const pngBlob = await canvasToBlob(canvas, 'image/png');
    // The canvas is fully consumed by encode; release its backing store
    // before the base64/SVG assembly, which is the memory-heavy stage.
    releaseCanvas(canvas);
    const base64Url = await blobToBase64(pngBlob);
    const svgPrefix = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${target.width} ${target.height}" width="${target.width}" height="${target.height}">
  <image width="${target.width}" height="${target.height}" href="`;
    const svgSuffix = `" />
</svg>`;
    // Assemble the Blob from parts so the base64 payload is never copied
    // into an intermediate full-size concatenated string.
    return new Blob([svgPrefix, base64Url, svgSuffix], { type: 'image/svg+xml' });
  }
  // jpeg/jpg/webp/avif reach here (png/svg returned above). All honor
  // `quality`; only these can honor `maxBytes` — validation rejects the
  // combination with png/svg up front.
  const encodeRaster = async (q: number): Promise<Blob> => {
    const type =
      normalizedFormat === 'webp' ? 'image/webp' : normalizedFormat === 'avif' ? 'image/avif' : 'image/jpeg';
    const blob = await canvasToBlob(canvas, type, q);
    if (type === 'image/avif' && blob.type !== 'image/avif') {
      // Defensive: the probe passed but this encode fell back to another
      // type — never label the result AVIF when it is not.
      throw new HeicConverterError('format_unsupported', Messages.FormatUnsupported('avif'));
    }
    return blob;
  };
  // The budget measures FINAL bytes: with preserveExif the injected EXIF
  // counts against the cap, so every attempt runs through the injection
  // before the size comparison. webp/avif carry no EXIF.
  const withFinalExif = async (blob: Blob): Promise<Blob> =>
    normalizedFormat === 'jpeg' || normalizedFormat === 'jpg'
      ? withExif(blob, decoded, preserveExif, 'jpeg', normalizeExifOrientation)
      : blob;
  if (maxBytes === undefined) {
    const blob = await withFinalExif(await encodeRaster(quality));
    releaseCanvas(canvas);
    return blob;
  }
  // The budget search ships as a lazy chunk: consumers who never set a byte
  // budget do not pay its bytes in the eager graph. There is no degraded
  // path — the budget was requested explicitly, so a fetch failure is a
  // typed error, never a silent budget-less conversion.
  let searchQuality: typeof import('../encode-budget').searchQuality;
  try {
    ({ searchQuality } = await import('../encode-budget'));
  } catch (cause) {
    throw new HeicConverterError(
      'max_bytes_load_failed',
      Messages.MaxBytesLoadFailed(String(cause)),
      { cause }
    );
  }
  const blob = await searchQuality(encodeRaster, withFinalExif, quality, maxBytes, throwIfAborted, signal);
  releaseCanvas(canvas);
  return blob;
}
