import { HeicConverterError } from './errors';
import type {
  ConvertItemResult,
  ConvertManyOptions,
  ConvertOptions,
  ConvertResult,
  DecodeAllOptions,
  DecodeMatteOptions,
  DecodeOptions,
  DecodedDepth,
  DecodedImage,
  DecodedMatte,
  HeicInput,
  IHeicDecoder,
  ImageFormat,
  LivePhotoParts,
  OutputShape,
} from './types';
import type { LibheifDecoderOptions } from './wasm/wrapper';
import type { WorkerBatchOptions, WorkerConvertOptions } from './worker';
import type { HeicInfo } from './inspect';
import type { PortraitPreviewOptions, PortraitPreviewSession } from './render/portrait-webgl';

export type {
  ConvertItemResult,
  ConvertManyOptions,
  ConvertOptions,
  ConvertResult,
  CropOptions,
  DecodeAllOptions,
  DecodeMatteOptions,
  DecodeOptions,
  DecodedDepth,
  DecodedImage,
  DecodedMatte,
  DepthRepresentation,
  DepthScale,
  ExifEditOptions,
  ExifEdits,
  HeicInput,
  IHeicDecoder,
  ImageFormat,
  LivePhotoParts,
  OutputShape,
  PortraitBokeh,
  PortraitOptions,
  ResizeOptions,
} from './types';
export type { PortraitPreviewOptions, PortraitPreviewSession } from './render/portrait-webgl';
export { HeicConverterError };
export type { HeicConverterErrorCode } from './errors';
export type { LibheifDecoderOptions } from './wasm/wrapper';
export type {
  WorkerConvertOptions,
  WorkerBatchOptions,
  WorkerResultMessage,
  WorkerProgressMessage,
} from './worker';
export type { HeicDepthSummary, HeicInfo, HeicExifSummary } from './inspect';

// These two runtime constants are inlined (rather than imported from
// `src/types.ts`) so the eager graph does not pull a shared constants chunk;
// `test/unit/bundle.test.ts` pins them equal to the `src/types.ts` exports.
/**
 * Formats accepted by {@link ConvertOptions.to} (case-insensitive).
 * `'jpg'` is an alias of `'jpeg'`. `'avif'` requires an environment whose
 * canvas can encode AVIF (Chromium/Firefox today); elsewhere it rejects with
 * `format_unsupported`.
 */
export const SUPPORTED_FORMATS: readonly ImageFormat[] = [
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp',
  'avif',
];

/** Default encoding quality used when `quality` is not provided. */
export const DEFAULT_QUALITY = 0.92;

// The public entry is a facade: every implementation module is fetched on
// first use so consumers pay only these wrappers up front. The dynamic
// specifiers are literal so bundlers can rewrite and emit the chunks.
type WrapperModule = typeof import('./wasm/wrapper');
type WrapperDecoder = InstanceType<WrapperModule['LibheifDecoder']>;

// A failed chunk fetch becomes a typed `module_load_failed` (original failure
// on `cause`), keeping the "every failure is a HeicConverterError" contract
// now that the implementation modules are lazy too.
const load = <T>(chunk: Promise<T>, name: string): Promise<T> =>
  chunk.catch((cause: unknown) => {
    throw new HeicConverterError('module_load_failed', `Failed to load ${name} chunk: ${String(cause)}`, {
      cause,
    });
  });

const loadConvert = (): Promise<typeof import('./convert')> => load(import('./convert'), 'convert');
const loadInspect = (): Promise<typeof import('./inspect')> => load(import('./inspect'), 'inspect');
const loadLivp = (): Promise<typeof import('./livp')> => load(import('./livp'), 'livp');
const loadDecode = (): Promise<typeof import('./decode')> => load(import('./decode'), 'decode');

// Exact `Messages.DecoderFreedDuringDecode` text, inlined so the eager facade
// does not pull the full Messages object into every consumer.
const DECODER_FREED = 'Decoder was freed before decoding completed; call initialize() again.';

/**
 * Default WASM decoder (`libheif` + `libde265`) exposing the raw C-ABI decode
 * surface: `initialize()`, `decode()`, `decodeDepth()`, `decodeAll()`, and
 * `free()`.
 *
 * Thin facade over the real class, which lives in a lazy chunk: the
 * constructor and `free()` are synchronous by contract, so the facade carries
 * the instance state and fetches the implementation on first async use; once
 * loaded it delegates directly. All methods and return shapes match the
 * documented decoder contract (`decode()` returns owned RGBA copies, never
 * WASM-heap views, so results survive `free()`). A `free()` during the chunk
 * fetch increments the generation so the in-flight call discards the
 * would-be instance instead of resurrecting state (mirrors the real class
 * race), and a failed chunk fetch is retryable on the next call.
 */
export class LibheifDecoder implements IHeicDecoder {
  private options: LibheifDecoderOptions | undefined;
  private impl: WrapperDecoder | undefined;
  private loading: Promise<WrapperModule> | undefined;
  private generation = 0;

  constructor(options?: LibheifDecoderOptions) {
    this.options = options;
  }

  private async connect(): Promise<WrapperDecoder | null> {
    if (this.impl) {
      return this.impl;
    }
    const generation = this.generation;
    if (!this.loading) {
      this.loading = import('./wasm/wrapper').catch((error) => {
        // A failed chunk fetch must stay retryable, like the real class's
        // failed module load.
        this.loading = undefined;
        throw error;
      });
    }
    const module = await this.loading;
    if (generation !== this.generation) {
      return null;
    }
    return (this.impl ??= new module.LibheifDecoder(this.options));
  }

  private async requireImpl(): Promise<WrapperDecoder> {
    const impl = await this.connect();
    if (!impl) {
      throw new HeicConverterError('decode_failed', DECODER_FREED);
    }
    return impl;
  }

  /**
   * Initializes the WebAssembly module (the raw C-ABI decoder surface).
   * Safe to call concurrently: the module is loaded at most once per instance;
   * a failed load is retryable.
   */
  async initialize(): Promise<void> {
    const impl = await this.connect();
    if (impl) {
      await impl.initialize();
    }
  }

  /**
   * Decodes HEIC binary data into raw RGBA pixel data.
   * @param data The HEIC file bytes.
   * @param onProgress Optional progress callback; receives percentages
   * normalized and clamped to 0-100.
   */
  async decode(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedImage> {
    return (await this.requireImpl()).decode(data, onProgress);
  }

  /**
   * Decodes every top-level image of one container, primary first; thumbnails,
   * grid tiles, and aux sources are excluded. Progress maps each image into a
   * global percentage band; cancellation is honored at image boundaries.
   * Returns owned RGBA copies, so results survive `free()`.
   */
  async decodeAll(
    data: Uint8Array,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal
  ): Promise<DecodedImage[]> {
    return (await this.requireImpl()).decodeAll(data, onProgress, signal);
  }

  /**
   * Decodes the primary image's depth auxiliary channel into owned samples,
   * or `null` when the container has no depth channel.
   */
  async decodeDepth(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedDepth | null> {
    return (await this.requireImpl()).decodeDepth(data, onProgress);
  }

  /**
   * Decodes a named auxiliary monochrome matte (defaults to Apple's portrait
   * effects matte URI) into owned samples, or `null` when absent.
   */
  async decodeMatte(
    data: Uint8Array,
    auxType?: string,
    onProgress?: (percent: number) => void
  ): Promise<DecodedMatte | null> {
    return (await this.requireImpl()).decodeMatte(data, auxType, onProgress);
  }

  /**
   * Cleans up the WebAssembly decoder resources. Idempotent. After `free()`,
   * the next `initialize()` — or `decode()` directly, which re-initializes
   * transparently — loads a fresh module. Safe during an in-flight
   * initialization.
   */
  free(): void {
    this.generation += 1;
    this.impl?.free();
    this.impl = undefined;
  }
}

/**
 * Converts a HEIC image inside a Web Worker so the main thread stays responsive
 * during the (potentially slow) WASM decode. The implementation lives in
 * `src/worker.ts`, fetched as a lazy chunk on the first call — a deployment
 * missing that chunk rejects with `worker_load_failed` (original failure on
 * `cause`) rather than a raw module-load error.
 *
 * The worker script is user-provided and must handle the following message
 * protocol (types are exported as {@link WorkerProgressMessage} and
 * {@link WorkerResultMessage}); the canonical reference implementation is
 * `docs/worker.js`, and this example is kept byte-equal to it (modulo the
 * import specifier) by `test/unit/docs-sync.test.ts`:
 *
 * ```js
 * // converter.worker.js
 * import { convertHeic } from '@keeratita/heic-converter';
 *
 * self.onmessage = async (event) => {
 *   const { id, input, options } = event.data;
 *   try {
 *     const blob = await convertHeic(input, {
 *       ...options,
 *       onProgress: (percent) => self.postMessage({ id, type: 'progress', percent }),
 *     });
 *     // With output: 'arrayBuffer' the payload is zero-copy via a transfer list.
 *     self.postMessage(
 *       { id, type: 'result', ok: true, blob },
 *       blob instanceof ArrayBuffer ? [blob] : []
 *     );
 *   } catch (error) {
 *     console.error('[converter.worker.js] conversion failed', error);
 *     self.postMessage({ id, type: 'result', ok: false, error: error?.message ?? String(error) });
 *   }
 * };
 * ```
 *
 * ```ts
 * const jpegBlob = await convertHeicInWorker(heicBlob, {
 *   workerUrl: new URL('./converter.worker.js', import.meta.url),
 *   workerType: 'module',
 *   to: 'jpeg',
 * });
 * ```
 *
 * Only `progress` and `result` messages are understood; any other message type
 * is ignored (the first unknown type is reported in the timeout diagnostic).
 * Use `workerType: 'module'` when the script uses ES module imports (as above);
 * `'classic'` scripts must be pre-bundled, since static ES imports are not
 * supported there.
 *
 * Notes that are easy to trip over:
 * - `decoder` is rejected — class instances cannot cross the worker boundary,
 *   so the worker creates its own.
 * - `timeoutMs` is a per-call deadline that **includes queueing** for a free
 *   worker slot, not just the conversion itself.
 * - An error raised *inside* the worker comes back stringified under
 *   `worker_failed`: the numeric `code` does not survive the boundary, so match
 *   on the message. Option validation happens here instead, so an invalid
 *   option keeps its own code.
 * - Workers are pooled per `workerUrl`, so concurrent callers to the same URL
 *   share one bounded set rather than spawning unbounded workers.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 * @param options Conversion options plus the worker script URL.
 * @returns The converted image as a Blob, data URL string, or ArrayBuffer
 *   depending on `options.output` (default Blob).
 */
export function convertHeicInWorker<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options: WorkerConvertOptions & { output?: S }
): Promise<ConvertResult<S>> {
  return loadConvert().then((m) => m.convertHeicInWorker<S>(input, options));
}

/**
 * Converts multiple HEIC images inside Web Workers, mirroring {@link convertMany}
 * semantics (input order, bounded concurrency, `batch_item_failed` aggregation
 * or `continueOnError` per-item results). Concurrency is bounded by
 * `maxConcurrentWorkers` (default `navigator.hardwareConcurrency` clamped to
 * 1–8), so a large batch never exhausts memory or the browser's worker limit;
 * workers are pooled per `workerUrl`, so items reuse live instances instead
 * of paying boot per item (the script must stay alive across requests — see
 * the protocol above). Runs via {@link convertHeicInWorker}: `decoder` cannot
 * be injected and `workerUrl` is required — see it for the protocol and the
 * `timeoutMs`, worker-boundary, and `worker_load_failed` caveats.
 *
 * ```ts
 * const blobs = await convertManyInWorker(heicFiles, {
 *   workerUrl: new URL('./converter.worker.js', import.meta.url),
 *   workerType: 'module',
 *   to: 'webp',
 *   continueOnError: true, // get per-item results instead of batch rejection
 * });
 * ```
 *
 * Overloads must mirror `convertManyInWorker` in `src/worker.ts`: the deferred
 * call below erases the union, so drift here is a public typing bug that `tsc`,
 * the unit tests and the bundle guard all fail to catch.
 *
 * @param inputs HEIC images as Blobs (incl. Files), ArrayBuffers, or ArrayBufferViews.
 * @param options Batch + worker conversion options (see {@link WorkerBatchOptions}).
 * @returns The converted images in input order, or per-item result entries
 *   when `continueOnError: true`.
 */
export function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S; continueOnError: true }
): Promise<ConvertItemResult<ConvertResult<S>>[]>;
export function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S; continueOnError?: false }
): Promise<ConvertResult<S>[]>;
export function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S; continueOnError: boolean }
): Promise<Array<ConvertResult<S> | ConvertItemResult<ConvertResult<S>>>>;
export function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S }
): Promise<Array<ConvertResult<S> | ConvertItemResult<ConvertResult<S>>>> {
  return loadConvert().then((m) =>
    m.convertManyInWorker<S>(
      inputs,
      options as WorkerBatchOptions & { output?: S; continueOnError: boolean }
    )
  );
}

/**
 * Releases any cached decoder resources.
 *
 * Decoders are now created and released per conversion, so there is no shared
 * instance to free. This function is kept for API compatibility.
 */
export function freeSharedDecoder(): void {
  // No-op: each conversion owns and frees its own decoder instance.
}

/**
 * Converts HEIC image data to a standard web format (JPEG, PNG, WebP, AVIF,
 * or SVG).
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 * @param options Conversion configuration options (see {@link ConvertOptions}).
 * @returns The converted image as a Blob, data URL string, or ArrayBuffer
 *   depending on `options.output` (default Blob).
 * @throws HeicConverterError with a machine-readable `code`:
 *   `invalid_input` (unsupported input type or option value),
 *   `invalid_quality`, `invalid_resize`, `invalid_crop`,
 *   `invalid_format` (unknown `to` value, `exif` with a non-EXIF target, or
 *   `maxBytes` with a `png`/`svg` target),
 *   `decoder_init_failed` (WASM module could not load),
 *   `decode_failed` (invalid/corrupt HEIC or depth plane),
 *   `no_depth` (`options.portrait` was set but the file has no depth channel),
 *   `module_load_failed` (a lazy implementation or Portrait renderer chunk
 *   could not be fetched), `unsupported_environment` (no canvas APIs — e.g.
 *   Node.js, where raw RGBA decoding via `LibheifDecoder` is the supported
 *   path), `format_unsupported` (environment cannot encode the format, e.g.
 *   AVIF in Safari), `aborted` (`options.signal` aborted), or
 *   `render_encode_failed`.
 */
export function convertHeic<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options?: ConvertOptions & { output?: S }
): Promise<ConvertResult<S>> {
  return loadConvert().then((m) => m.convertHeic<S>(input, options));
}

/**
 * Converts multiple HEIC images to a standard web format.
 *
 * Conversions run with a bounded concurrency (default 4) and results are
 * returned in the same order as the inputs. By default, if any conversion
 * fails, the returned promise rejects as soon as the failure is known
 * (in-flight conversions are allowed to finish in the background) with a
 * `batch_item_failed` HeicConverterError carrying `itemIndex`, `itemTotal`,
 * and `failedCount` — a batch is all-or-nothing. With
 * `options.continueOnError: true` the promise instead fulfills with
 * per-item `ConvertItemResult` entries and all items run to completion
 * (a mid-batch abort completes not-yet-started items with `aborted`
 * entries instead of launching them).
 *
 * @param inputs HEIC images as Blobs (incl. Files), ArrayBuffers, or ArrayBufferViews.
 * @param options Batch conversion options (see {@link ConvertManyOptions}).
 * @returns The converted images in input order: results array by default,
 *   or per-item result entries when `continueOnError: true`.
 */
export function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: ConvertManyOptions & { output?: S; continueOnError: true }
): Promise<ConvertItemResult<ConvertResult<S>>[]>;
export function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options?: ConvertManyOptions & { output?: S; continueOnError?: false }
): Promise<ConvertResult<S>[]>;
export function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: ConvertManyOptions & { output?: S; continueOnError: boolean }
): Promise<Array<ConvertResult<S> | ConvertItemResult<ConvertResult<S>>>>;
export async function convertMany<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options?: ConvertManyOptions & { output?: S }
): Promise<ConvertResult<S>[] | ConvertItemResult<ConvertResult<S>>[]> {
  return loadConvert().then(
    (m) =>
      m.convertMany<S>(
        inputs,
        options as ConvertManyOptions & { output?: S; continueOnError: boolean }
      ) as Promise<ConvertResult<S>[] | ConvertItemResult<ConvertResult<S>>[]>
  );
}

/**
 * Magic-byte verdict: does `input` carry a HEIC/HEIF `ftyp`? Extension and
 * MIME type are never consulted — a renamed `.jpg` that is really HEIC is a
 * HEIC, and Windows frequently reports no MIME type for one at all.
 *
 * Never throws for container content — bytes that do not yield a parseable
 * HEIF `ftyp` are simply `false` (a truncated file whose major brand is still
 * visible reports `true`: it is a HEIC, just incomplete); throws the library's
 * `invalid_input` only for an unsupported input TYPE, matching
 * `convertHeic`'s accepted forms (Blob incl. File, ArrayBuffer,
 * ArrayBufferView). The first call lazy-loads the small inspection module
 * (`dist/inspect-*.mjs`; a fetch failure rejects with `module_load_failed`),
 * never the WASM decoder; every later call reuses it.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 */
export function isHeic(input: HeicInput): Promise<boolean> {
  return loadInspect().then((m) => m.isHeic(input));
}

/**
 * Container peek: coded dimensions, orientation policy, transform presence,
 * top-level image count, gain-map presence, depth-channel presence and
 * summary ({@link HeicInfo.hasDepth} / {@link HeicInfo.depth}), the Exif
 * metadata summary ({@link HeicInfo.exif}), and brand — read from the
 * container without booting the WASM decoder. The orientation, transform and
 * summary facts come from one whole-buffer `Exif\0\0` + fourcc signature
 * scan (O(n) over the input, like the transform scan — not a header-only
 * parse). The first call
 * lazy-loads the inspection module (`dist/inspect-*.mjs`) and then the small
 * `dist/inspect-walker-*.mjs` chunk (deploy `dist/` as a whole); every later
 * call is pure JavaScript over bytes already in memory.
 *
 * Throws `invalid_input` when the input is definitively not HEIC (the
 * {@link isHeic} brand verdict, or an unsupported input type); throws
 * `module_load_failed` when the inspection module cannot be fetched and
 * `inspect_load_failed` when the walker chunk cannot be fetched; returns
 * `null` — never throws — when the container is HEIC-branded but malformed
 * or structurally unreadable.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 */
export function getHeicInfo(input: HeicInput): Promise<HeicInfo | null> {
  return loadInspect().then((m) => m.getHeicInfo(input));
}

/**
 * Structural verdict: does `input` parse as a ZIP whose central directory
 * lists at least one `.heic`/`.heif` entry? The check is name-based over a
 * VALIDATED central directory — it does not decode entry content, so a ZIP
 * with a `.heic` entry name returns true even if that entry's bytes are not
 * HEIC; validate content with `isHeic((await heicFromLivp(input)).heic)`.
 *
 * Never throws for content or malformed archives — those are simply `false`.
 * Throws `invalid_input` only for an unsupported input type (the `isHeic`
 * pattern), `module_load_failed` when the Live Photo module chunk cannot be
 * fetched, and `livp_load_failed` when the lazy walker chunk cannot be
 * fetched. ZIP64, encrypted, and multi-disk archives are out of scope and
 * report `false` rather than being misread.
 *
 * @param input The `.livp` archive as a Blob, ArrayBuffer, or ArrayBufferView.
 */
export function isLivp(input: HeicInput): Promise<boolean> {
  return loadLivp().then((m) => m.isLivp(input));
}

/**
 * Unpacks a `.livp` (ZIP) into its parts. In-memory only — no filesystem, no
 * zip-slip surface. Deflate entries use `DecompressionStream('deflate-raw')`
 * under a streaming cap (a lying declared size cannot blow memory); stored
 * entries are sliced directly. If several `.heic`/`.heif` entries exist, the
 * first in central-directory order wins; the first `.mov`/`.mp4` entry wins
 * for `mov`.
 *
 * Throws `invalid_input` for an unsupported input type, `invalid_livp` for a
 * malformed/unreadable/oversized archive (including one without a still),
 * `unsupported_environment` when a deflate entry must be unpacked but
 * `DecompressionStream('deflate-raw')` is unavailable, `module_load_failed`
 * when the Live Photo module chunk cannot be fetched, and `livp_load_failed`
 * when the lazy walker chunk cannot be fetched.
 *
 * @param input The `.livp` archive as a Blob, ArrayBuffer, or ArrayBufferView.
 */
export function heicFromLivp(input: HeicInput): Promise<LivePhotoParts> {
  return loadLivp().then((m) => m.heicFromLivp(input));
}

/**
 * Decodes HEIC image data to raw RGBA pixels — the {@link IHeicDecoder.decode}
 * `DecodedImage` contract as a one-shot entry point — without the render and
 * encode stage `convertHeic` runs. Use it when you want the pixels themselves:
 * a WebGL/compute pipeline, a custom encoder, or Node-side encoding via an
 * injected toolchain.
 *
 * Semantics worth knowing before calling:
 *
 * - **Stored pixels, orientation reported not applied.** `irot`/`imir`
 *   container transforms are applied by the decoder (dimensions come back
 *   swapped for those files, and no orientation is pending); an EXIF-only
 *   pending rotation is reported via `DecodedImage.orientation` and left for
 *   you to apply — `convertHeic` is where the library applies it.
 * - **libheif only.** The platform-native strategy is a `convertHeic`
 *   concern (native-first by default there) and does not apply to raw decode;
 *   this entry point runs the bundled WASM decoder (or your injected
 *   `decoder`), so results are deterministic across realms.
 * - **EXIF is carried, not injected.** `DecodedImage.exif` holds the raw
 *   block (normalized JPEG APP1 payload form) whenever the file has one;
 *   attaching it to your own encoder output is on you — there is no canvas
 *   stage to inject into.
 * - **Decoder lifecycle matches `convertHeic`:** an owned decoder is
 *   initialized, decoded, and freed before the promise settles (`free()` is
 *   idempotent); an injected decoder is never freed — the caller owns it.
 * - **Progress and abort match `convertHeic`:** percentages clamped to 0–100
 *   with the final 100% withheld until success, a throwing callback
 *   surfaces as `progress_callback_failed`, and `signal` is honored at
 *   stage boundaries (the synchronous WASM decode cannot be preempted
 *   mid-call).
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 * @param options Raw-decode options (see {@link DecodeOptions}).
 * @returns The decoded image: RGBA pixels, dimensions, and — when the file
 *   carries one — the raw EXIF block and the pending EXIF orientation.
 * @throws HeicConverterError with a machine-readable `code`:
 *   `module_load_failed` (lazy raw-decode chunk could not load),
 *   `invalid_input` (unsupported input type or option value),
 *   `decoder_init_failed` (WASM module could not load), `decode_failed`
 *   (invalid/corrupt HEIC), `aborted` (`options.signal` aborted), or
 *   `progress_callback_failed`.
 */
export function decodeHeic(
  input: HeicInput,
  options?: DecodeOptions
): Promise<DecodedImage> {
  return loadDecode().then((m) => m.decodeHeic(input, options));
}

/**
 * Decodes the primary image's depth auxiliary channel (iPhone Portrait
 * disparity/depth maps) without decoding the primary pixels, or resolves
 * `null` when the container has no depth channel.
 *
 * The returned `DecodedDepth` carries raw stored samples (8-bit
 * `Uint8Array` or 16-bit `Uint16Array`, stride padding stripped), libheif's
 * representation info when present (`representation`, `dMin`/`dMax`,
 * `zNear`/`zFar`), and the parsed `apdi`/`depthData` XMP `scale` plus
 * `simulatedAperture` when the depth item records one. A valid HEIC without
 * a depth auxiliary item resolves `null`; non-HEIC/malformed input rejects
 * with the typed errors shared with {@link decodeHeic}: `invalid_input`,
 * `decoder_init_failed`, `decode_failed`, `aborted`, or
 * `progress_callback_failed`.
 *
 * The depth map is independent of the primary render: this entry point is
 * available in browsers and Node (WASM-only), while re-rendering a Portrait
 * effect belongs to the browser-only `portrait` conversion option.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 * @param options Decode options: `signal`, `onProgress`, and an optional
 *   injected decoder implementing `decodeDepth` (the bundled `LibheifDecoder`
 *   implements it).
 * @returns The depth map, or `null` when the file has no depth channel.
 * @throws HeicConverterError with a machine-readable `code`:
 *   `module_load_failed` (lazy raw-decode chunk could not load),
 *   `invalid_input` (unsupported input type/option, or an injected decoder
 *   without `decodeDepth`), `decoder_init_failed` (WASM module could not
 *   load), `decode_failed` (invalid/corrupt HEIC or malformed depth plane),
 *   `aborted` (`options.signal` aborted), or `progress_callback_failed`.
 */
export function decodeHeicDepth(
  input: HeicInput,
  options?: DecodeOptions
): Promise<DecodedDepth | null> {
  return loadDecode().then((m) => m.decodeHeicDepth(input, options));
}

/**
 * Decodes a named auxiliary monochrome matte (defaults to Apple's portrait
 * effects matte `urn:com:apple:photo:2018:aux:portraiteffectsmatte`), or
 * resolves `null` when the container carries no matching matte.
 */
export function decodeHeicMatte(
  input: HeicInput,
  options?: DecodeMatteOptions
): Promise<DecodedMatte | null> {
  return loadDecode().then((m) => m.decodeHeicMatte(input, options));
}

/**
 * Creates a reusable interactive Portrait preview session backed by WebGL
 * Vogel-disc bokeh (falling back to the pure-JS pyramid renderer when WebGL
 * is unavailable). Uploads the decoded image, depth map, and optional matte
 * once so aperture/focus slider updates run without re-decoding.
 */
export function createPortraitPreview(
  image: DecodedImage,
  depth: DecodedDepth,
  options?: PortraitPreviewOptions
): Promise<PortraitPreviewSession> {
  return load(import('./render/portrait-webgl'), 'preview').then((m) =>
    m.createPortraitPreview(image, depth, options)
  );
}

/**
 * Decodes every top-level image of a HEIC container to raw RGBA pixels —
 * the multi-image counterpart of {@link decodeHeic} for burst-shaped
 * containers (HEIC collections, image sequences saved as multiple items).
 * Thumbnails, grid tiles, and aux sources are excluded (libheif's
 * top-level enumeration); the primary item comes first: `images[0]` is
 * always what {@link decodeHeic} returns for the same file. Enumeration
 * matches `getHeicInfo`'s `imageCount` on standard containers, but exotic
 * ones can diverge — libheif additionally enumerates item types this build
 * cannot decode (`jpeg`, `j2k1`, `vvc1`, error items such as `unci`) and
 * omits hidden items, while the walker counts only its format whitelist
 * and ignores the hidden flag. Enumeration is bounded by libheif's
 * `max_items` security limit (1000 in the pinned 1.23.7); containers above
 * it fail with `decode_failed` carrying libheif's own detail.
 *
 * Per-image semantics are exactly {@link decodeHeic}'s: stored pixels,
 * orientation reported not applied, the raw EXIF block carried when the
 * image carries one. Each image's WASM-side result is released before the
 * next begins — but the returned array retains every image's pixels. The
 * cumulative payload (pixels + EXIF bytes) is capped at
 * `MAX_DECODE_ALL_PAYLOAD_BYTES` (1 GiB ≈ 4× the single-image RGBA cap);
 * exceeding it rejects the whole call with `decode_failed` before the next
 * copy is paid for.
 *
 * Scheduling: between images the loop yields a macrotask so progress events
 * can paint and input can drain; each image's WASM decode itself stays
 * synchronous. Cancellation is honored at those image boundaries — an
 * aborted call stops launching further images instead of burning the whole
 * container and discarding it. For a fully responsive UI on large
 * collections, call this entry point inside a Web Worker.
 *
 * libheif-only, like {@link decodeHeic} — no decoder injection: the public
 * `IHeicDecoder` contract is single-image, so the multi-image surface lives
 * on the bundled decoder. Custom WASM hosting (CDN route, pre-compiled
 * bytes) multi-images by calling `LibheifDecoder.decodeAll()` directly on
 * an instance configured with `locateFile`/`wasmBinary`.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView
 *   (typed array or DataView).
 * @param options Multi-image decode options (see {@link DecodeAllOptions}).
 * @returns One {@link DecodedImage} per top-level image, primary first, in
 *   container order. A container that parses but holds no top-level images
 *   resolves to an empty array.
 * @throws HeicConverterError with a machine-readable `code`:
 *   `module_load_failed` (lazy raw-decode chunk could not load),
 *   `invalid_input` (unsupported input type or option value),
 *   `decoder_init_failed` (WASM module could not load), `decode_failed`
 *   (invalid/corrupt HEIC, or a container that cannot be parsed),
 *   `aborted` (`options.signal` aborted), or `progress_callback_failed`.
 */
export function decodeHeicAll(
  input: HeicInput,
  options?: DecodeAllOptions
): Promise<DecodedImage[]> {
  return loadDecode().then((m) => m.decodeHeicAll(input, options));
}
