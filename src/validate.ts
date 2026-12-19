import { Messages } from './messages/core';
import { HeicConverterError } from './errors';
import { SUPPORTED_FORMATS } from './types';
import type { CropOptions, ImageFormat, ResizeOptions } from './types';

/**
 * Option validators shared by `index.ts` (`convertHeic`/`convertMany`) and
 * `worker.ts` — the `*InWorker` APIs run the same up-front checks so a typo
 * surfaces its own error code on the main thread instead of coming back
 * stringified as `worker_failed`. Own module keeps `index` ↔ `worker`
 * import-free; the render layer imports these too for its re-checks, so
 * validation lives in exactly one place.
 */

/**
 * Ceiling for `concurrency`/`maxConcurrentWorkers`. Each unit of concurrency
 * is a full WASM boot (its own instantiated module and grown heap), so a
 * runaway config value — a query param, a queue-size setting — would boot
 * hundreds of decoders and take the page down. Default paths clamp to 8;
 * explicit values may reach this ceiling.
 */
export const MAX_BATCH_CONCURRENCY = 64;

/** Validates every per-conversion option shared by all four entry points. */
export function validateConvertOptions(options?: {
  to?: ImageFormat;
  quality?: number;
  applyOrientation?: boolean;
  output?: unknown;
  signal?: AbortSignal;
  crop?: CropOptions;
  preserveExif?: boolean;
  nativeDecode?: boolean | 'auto';
  maxBytes?: number;
  maxWidth?: number;
  maxHeight?: number;
  scale?: number;
}): void {
  validateFormat(options?.to ?? 'jpeg');
  if (options?.quality !== undefined) {
    validateQuality(options.quality);
  }
  if (options?.maxBytes !== undefined) {
    validateMaxBytes(options.maxBytes);
    // The search only works on encoders that honor quality; png ignores it
    // and svg wraps the raster losslessly-sized, so the combination is a
    // format conflict rather than a silently ignored option.
    if (options.to === 'png' || options.to === 'svg') {
      throw new HeicConverterError('invalid_format', Messages.MaxBytesFormatConflict(options.to));
    }
  }
  validateBooleanFlag('applyOrientation', options?.applyOrientation);
  validateOutputShape(options?.output);
  validateSignal(options?.signal);
  validateCrop(options?.crop);
  validateBooleanFlag('preserveExif', options?.preserveExif);
  validateNativeDecode(options?.nativeDecode);
  // `validateResize` no-ops when no knob is set — a "does any knob exist"
  // pre-check would duplicate that knowledge at every call site.
  validateResize(options);
}

/**
 * Batch knobs shared by both batch entry points (`convertMany`,
 * `convertManyInWorker`). The worker-only knobs (`maxConcurrentWorkers`,
 * `timeoutMs`) validate in `src/worker.ts`, so their message text stays in
 * the lazy worker chunk.
 */
export function validateBatchOptions(options?: {
  continueOnError?: boolean;
  reuseDecoders?: boolean;
}): void {
  validateBooleanFlag('continueOnError', options?.continueOnError);
  validateBooleanFlag('reuseDecoders', options?.reuseDecoders);
}

/**
 * Raw-decode entry point (`decodeHeic`) option validation. Only `signal`
 * needs checking — `onProgress` follows the "non-function counts as absent"
 * policy (`progressCallbackFor`), and an injected `decoder` is structurally
 * trusted exactly as in `validateConvertOptions`. A named seam so the
 * up-front-validation rule ("every entry point validates on the main thread")
 * stays visible and future fields have a home.
 */
export function validateDecodeOptions(options?: { signal?: AbortSignal }): void {
  validateSignal(options?.signal);
}

/** @throws `invalid_concurrency` for a `concurrency` outside 1..MAX_BATCH_CONCURRENCY. */
export function validateConcurrency(concurrency: number): void {
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_BATCH_CONCURRENCY
  ) {
    throw new HeicConverterError('invalid_concurrency', Messages.ConcurrencyInvalid(concurrency, MAX_BATCH_CONCURRENCY));
  }
}

// Throws `invalid_quality` if quality is not between 0.0 and 1.0.
function validateQuality(quality: unknown): void {
  if (typeof quality !== 'number' || !Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new HeicConverterError('invalid_quality', Messages.QualityInvalid(quality));
  }
}

// Throws `invalid_max_bytes` unless maxBytes is a positive safe integer —
// the budget drives a deterministic encode search, so fractional or
// non-finite caps would make attempt counts and results machine-dependent.
function validateMaxBytes(maxBytes: unknown): void {
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new HeicConverterError('invalid_max_bytes', Messages.MaxBytesInvalid(maxBytes));
  }
}

// Throws `invalid_input` for an output shape outside the `OutputShape` union.
function validateOutputShape(output: unknown): void {
  if (
    output !== undefined &&
    output !== 'blob' &&
    output !== 'dataUrl' &&
    output !== 'arrayBuffer'
  ) {
    throw new HeicConverterError('invalid_input', Messages.OutputShapeInvalid(output));
  }
}

// The five boolean option knobs differ only in name, so they share one check
// and one message template: `Messages` is a single object literal esbuild
// cannot tree-shake per property, so five near-identical literal strings
// would each ship permanently, whereas parameterized text ships once.
// Throws `invalid_input` for a non-boolean flag.
function validateBooleanFlag(name: string, value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new HeicConverterError('invalid_input', Messages.BooleanOptionInvalid(name, value));
  }
}

// `nativeDecode` accepts the two booleans plus the probe-first `'auto'`
// value; the generic boolean message would misdescribe it, so it gets its
// own validation and message.
function validateNativeDecode(value: unknown): void {
  if (value !== undefined && value !== true && value !== false && value !== 'auto') {
    throw new HeicConverterError('invalid_input', Messages.NativeDecodeInvalid(value));
  }
}

// Structural signal check so a non-AbortSignal value fails fast with
// `invalid_input` instead of throwing TypeError deep in the pipeline (or
// being silently ignored).
function validateSignal(signal: unknown): void {
  if (
    signal !== undefined &&
    (typeof signal !== 'object' ||
      signal === null ||
      typeof (signal as AbortSignal).addEventListener !== 'function')
  ) {
    throw new HeicConverterError('invalid_input', Messages.SignalInvalid(signal));
  }
}

/** Boundary check for cooperative cancellation (sync WASM decode cannot be preempted). */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HeicConverterError('aborted', Messages.Aborted);
  }
}

/** Case-insensitive check that the format is one of `SUPPORTED_FORMATS`. */
export function validateFormat(format: ImageFormat): void {
  const normalized = String(format).toLowerCase();
  if (!(SUPPORTED_FORMATS as readonly string[]).includes(normalized)) {
    throw new HeicConverterError('invalid_format', Messages.UnsupportedFormat(String(format)));
  }
}

/** Throws if any resize knob is set to a value that is not a positive finite number. */
export function validateResize(resize?: ResizeOptions): void {
  if (!resize) {
    return;
  }
  const { maxWidth, maxHeight, scale } = resize;
  if (scale !== undefined && (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)) {
    throw new HeicConverterError('invalid_resize', Messages.ScaleInvalid(scale));
  }
  if (
    maxWidth !== undefined &&
    (typeof maxWidth !== 'number' || !Number.isFinite(maxWidth) || maxWidth <= 0)
  ) {
    throw new HeicConverterError('invalid_resize', Messages.MaxWidthInvalid(maxWidth));
  }
  if (
    maxHeight !== undefined &&
    (typeof maxHeight !== 'number' || !Number.isFinite(maxHeight) || maxHeight <= 0)
  ) {
    throw new HeicConverterError('invalid_resize', Messages.MaxHeightInvalid(maxHeight));
  }
}

/**
 * Validates the crop rectangle *shape* (integer, positive, non-negative).
 * Range checking against the image size happens in `renderAndEncode`, once
 * the post-orientation display dimensions are known.
 */
export function validateCrop(crop?: CropOptions): void {
  if (!crop) {
    return;
  }
  const { x = 0, y = 0, width, height } = crop;
  if (!Number.isInteger(width) || width <= 0) {
    throw new HeicConverterError('invalid_crop', Messages.CropInvalid('width', width));
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new HeicConverterError('invalid_crop', Messages.CropInvalid('height', height));
  }
  if (!Number.isInteger(x) || x < 0) {
    throw new HeicConverterError('invalid_crop', Messages.CropInvalid('x', x));
  }
  if (!Number.isInteger(y) || y < 0) {
    throw new HeicConverterError('invalid_crop', Messages.CropInvalid('y', y));
  }
}
