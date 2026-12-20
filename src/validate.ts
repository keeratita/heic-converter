import { Messages } from './messages/core';
import { HeicConverterError } from './errors';
import { SUPPORTED_FORMATS } from './types';
import type { CropOptions, ExifEditOptions, ImageAdjustments, ImageFormat, ResizeOptions } from './types';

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
  preserveExif?: boolean | 'safe';
  nativeDecode?: boolean | 'auto';
  maxBytes?: number;
  colorSpace?: 'srgb' | 'display-p3';
  background?: string;
  adjustments?: ImageAdjustments;
  exif?: ExifEditOptions;
  maxWidth?: number;
  maxHeight?: number;
  scale?: number;
}): void {
  validateFormat(options?.to ?? 'jpeg');
  if (options?.quality !== undefined) {
    validateQuality(options.quality);
  }
  validateAdjustments(options?.adjustments);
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
  validatePreserveExif(options?.preserveExif);
  validateExifEdits(options);
  validateNativeDecode(options?.nativeDecode);
  validateColorSpace(options?.colorSpace);
  validateBackground(options?.background);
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

// `preserveExif` is a boolean | 'safe' union, so the generic boolean-flag
// validator would misdescribe a valid `'safe'` value; it gets its own message.
function validatePreserveExif(value: unknown): void {
  if (value !== undefined && value !== true && value !== false && value !== 'safe') {
    throw new HeicConverterError('invalid_input', Messages.PreserveExifInvalid(value));
  }
}

function validateColorSpace(value: unknown): void {
  if (value !== undefined && value !== 'srgb' && value !== 'display-p3') {
    throw new HeicConverterError('invalid_input', Messages.ColorSpaceInvalid(value));
  }
}

// Type-only up front: the SEMANTIC parse (a real CSS color the canvas
// accepts) is the pre-decode `assertBackgroundColor` gate in render/canvas.ts,
// which needs a canvas realm.
function validateBackground(value: unknown): void {
  if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
    throw new HeicConverterError('invalid_input', Messages.BackgroundInvalid(value));
  }
}

// Bounds are the canvas-filter contract's own edges: a negative blur or
// multiplier is invalid (engines would drop the whole filter string — a
// silent no-op the caller would misread as "applied"), and absurd radii or
// multipliers are outside what any engine composites usefully. Zero IS valid
// for the multipliers (brightness 0 = black, contrast 0 = gray, saturate 0
// = monochrome — all meaningful CSS). Unknown keys are ignored, matching the
// repo's unknown-option posture.
const ADJUSTMENT_MAX_BLUR = 4096;
const ADJUSTMENT_MAX_MULTIPLIER = 10;

function validateAdjustments(adjustments: unknown): void {
  if (adjustments === undefined) {
    return;
  }
  if (typeof adjustments !== 'object' || adjustments === null || Array.isArray(adjustments)) {
    throw new HeicConverterError('invalid_input', Messages.AdjustmentsInvalid(`expected an object, got: ${adjustments}`));
  }
  const bag = adjustments as Record<string, unknown>;
  const blur = bag.blur;
  if (blur !== undefined) {
    if (typeof blur !== 'number' || !Number.isFinite(blur) || blur < 0 || blur > ADJUSTMENT_MAX_BLUR) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(`blur must be a finite number in [0, ${ADJUSTMENT_MAX_BLUR}], got: ${blur}`)
      );
    }
  }
  for (const field of ['brightness', 'contrast', 'saturation'] as const) {
    const value = bag[field];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > ADJUSTMENT_MAX_MULTIPLIER) {
        throw new HeicConverterError(
          'invalid_input',
          Messages.AdjustmentsInvalid(
            `${field} must be a finite number in [0, ${ADJUSTMENT_MAX_MULTIPLIER}], got: ${value}`
          )
        );
      }
    }
  }
  const falloff = bag.depthFalloff;
  if (falloff !== undefined) {
    if (typeof falloff !== 'number' || !Number.isFinite(falloff) || falloff < 0 || falloff > ADJUSTMENT_MAX_BLUR) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(
          `depthFalloff must be a finite number in [0, ${ADJUSTMENT_MAX_BLUR}], got: ${falloff}`
        )
      );
    }
  }
  const mask = bag.depthMask;
  if (mask !== undefined) {
    if (typeof mask !== 'object' || mask === null || Array.isArray(mask)) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(`depthMask must be an object, got: ${mask}`)
      );
    }
    const { width, height, data } = mask as { width?: unknown; height?: unknown; data?: unknown };
    if (
      typeof width !== 'number' ||
      !Number.isInteger(width) ||
      width <= 0 ||
      typeof height !== 'number' ||
      !Number.isInteger(height) ||
      height <= 0
    ) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(`depthMask dimensions must be positive integers, got: ${width} × ${height}`)
      );
    }
    if (!(data instanceof Uint8Array) && !(data instanceof Uint8ClampedArray)) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(`depthMask.data must be a Uint8Array/Uint8ClampedArray, got: ${data}`)
      );
    }
    if (data.length !== width * height * 4) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(
          `depthMask.data length must be width × height × 4 = ${width * height * 4}, got: ${data.length}`
        )
      );
    }
  }
  const source = bag.depthSource;
  if (source !== undefined && source !== 'auto' && source !== 'mask') {
    throw new HeicConverterError(
      'invalid_input',
      Messages.AdjustmentsInvalid(`depthSource must be 'auto' or 'mask', got: ${source}`)
    );
  }
  const focus = bag.focus;
  if (focus !== undefined) {
    if (typeof focus !== 'object' || focus === null || Array.isArray(focus)) {
      throw new HeicConverterError(
        'invalid_input',
        Messages.AdjustmentsInvalid(`focus must be an object, got: ${focus}`)
      );
    }
    const { x, y } = focus as { x?: unknown; y?: unknown };
    for (const [name, value] of [
      ['x', x],
      ['y', y],
    ] as const) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new HeicConverterError(
          'invalid_input',
          Messages.AdjustmentsInvalid(`focus.${name} must be a finite number in [0, 1], got: ${value}`)
        );
      }
    }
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

const EXIF_SET_KEYS: readonly string[] = [
  'fNumber',
  'exposureTime',
  'iso',
  'focalLength',
  'dateTimeOriginal',
  'lensModel',
  'make',
  'model',
];

const EXIF_ASCII_KEYS = ['dateTimeOriginal', 'lensModel', 'make', 'model'] as const;

function invalidExif(detail: string): never {
  throw new HeicConverterError('invalid_input', Messages.ExifInvalid(detail));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateAsciiExifValue(key: string, value: unknown): void {
  if (typeof value !== 'string') {
    invalidExif(`${key} must be a string`);
  }
  const text = value as string;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      invalidExif(`${key} must contain ASCII characters only`);
    }
  }
}

function validateRationalNumber(key: string, value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    invalidExif(`${key} must be a positive finite number`);
  }
  const num = Math.round((value as number) * 10000);
  if (num < 1 || num > 0xffffffff) {
    invalidExif(`${key} is outside the representable RATIONAL range`);
  }
}

function validateExposureTime(value: unknown): void {
  if (typeof value === 'number') {
    validateRationalNumber('exposureTime', value);
    return;
  }
  if (typeof value === 'string') {
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
    if (!match) {
      invalidExif('exposureTime string must be a fraction like "1/120"');
    }
    const num = Number((match as RegExpExecArray)[1]);
    const den = Number((match as RegExpExecArray)[2]);
    if (num > 0xffffffff || den > 0xffffffff) {
      invalidExif('exposureTime numerator and denominator must fit in 32 bits');
    }
    return;
  }
  invalidExif('exposureTime must be a positive number or a fraction string');
}

function validateExifSet(set: unknown): void {
  if (!isPlainObject(set)) {
    invalidExif('exif.set must be an object');
  }
  const raw = set as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!EXIF_SET_KEYS.includes(key)) {
      invalidExif(`unknown exif edit "${key}"`);
    }
  }
  if (raw.fNumber !== undefined) {
    validateRationalNumber('fNumber', raw.fNumber);
  }
  if (raw.focalLength !== undefined) {
    validateRationalNumber('focalLength', raw.focalLength);
  }
  if (raw.iso !== undefined) {
    const iso = raw.iso;
    if (typeof iso !== 'number' || !Number.isInteger(iso) || iso <= 0 || iso > 0xffffffff) {
      invalidExif('iso must be a positive integer no larger than 4294967295');
    }
  }
  if (raw.exposureTime !== undefined) {
    validateExposureTime(raw.exposureTime);
  }
  for (const key of EXIF_ASCII_KEYS) {
    if (raw[key] !== undefined) {
      validateAsciiExifValue(key, raw[key]);
    }
  }
}

function validateExifStrip(strip: unknown): void {
  if (!Array.isArray(strip)) {
    invalidExif("exif.strip must be an array of 'gps' | 'serial'");
  }
  for (const item of strip as unknown[]) {
    if (item !== 'gps' && item !== 'serial') {
      invalidExif("exif.strip entries must be 'gps' or 'serial'");
    }
  }
}

/**
 * Validates `ConvertOptions.exif` (shape, editable values, required truthy
 * `preserveExif` — `true` or `'safe'` — and the JPEG/PNG-only format
 * contract). Runs on the main thread for all four conversion entry points,
 * before any decode.
 */
export function validateExifEdits(options?: {
  exif?: ExifEditOptions;
  preserveExif?: boolean | 'safe';
  to?: ImageFormat;
}): void {
  const exif = options?.exif;
  if (exif === undefined) {
    return;
  }
  if (!options?.preserveExif) {
    throw new HeicConverterError('invalid_input', Messages.ExifRequiresPreserveExif);
  }
  const format = String(options?.to ?? 'jpeg').toLowerCase();
  if (!formatCarriesExif(format)) {
    throw new HeicConverterError('invalid_format', Messages.ExifFormatConflict(format));
  }
  if (!isPlainObject(exif)) {
    invalidExif('exif must be an object');
  }
  const raw = exif as unknown as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'set' && key !== 'strip') {
      invalidExif(`unknown exif option "${key}"`);
    }
  }
  if (raw.set !== undefined) {
    validateExifSet(raw.set);
  }
  if (raw.strip !== undefined) {
    validateExifStrip(raw.strip);
  }
}

/** Case-insensitive check that the format is one of `SUPPORTED_FORMATS`. */
export function validateFormat(format: ImageFormat): void {
  const normalized = String(format).toLowerCase();
  if (!(SUPPORTED_FORMATS as readonly string[]).includes(normalized)) {
    throw new HeicConverterError('invalid_format', Messages.UnsupportedFormat(String(format)));
  }
}

/**
 * The single source for "which target formats carry an EXIF block": jpeg/jpg
 * (APP1) and png (`eXIf`) — webp/svg/avif ignore EXIF, which is why `exif`
 * rejects those targets up front and why the convertHeic edit pre-pass skips
 * them entirely (a strip request on a format that never injects the block
 * would otherwise pay a lazy-chunk fetch and could emit a misleading
 * chunk-warning). The render stage's injection dispatch stays structural
 * (its per-format branches ARE the dispatch); this predicate governs the
 * validation and pre-pass gates.
 */
export function formatCarriesExif(format: string): boolean {
  const normalized = String(format).toLowerCase();
  return normalized === 'jpeg' || normalized === 'jpg' || normalized === 'png';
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
