import { LibheifDecoder } from './wasm';
import { DecoderPool } from './wasm/pool';
import { batchPoolEligible, pickDecodeStrategy } from './strategy';
import { decodePortraitAux, initializeDecoder } from './decode';
import type { PortraitAuxiliaries } from './decode';
import {
  asRenderEncodeError,
  renderAndEncode,
  blobToBase64,
  notifyExifChunkLoadFailure,
  notifyExifStripWithheld,
} from './render/canvas';
import { renderPortrait } from './render/portrait-stage';
import { Messages } from './messages/core';
import { progressCallbackFor, progressGateFor } from './progress';
import { HeicConverterError } from './errors';
import { resolveInputBytes } from './input';
import { runBoundedBatch } from './batch';
import { planExif } from './exif-policy';
import { assertBrowserAdmission } from './preconditions';
import { throwIfAborted, validateConcurrency } from './validate';
import type {
  ConvertItemResult,
  ConvertManyOptions,
  ConvertOptions,
  ConvertResult,
  DecodedImage,
  HeicInput,
  IHeicDecoder,
  OutputShape,
  PortraitOptions,
} from './types';
import { DEFAULT_QUALITY } from './types';
import type { WorkerBatchOptions, WorkerConvertOptions } from './worker';

/**
 * Lazily loads the worker chunk so in-process callers never pay for the worker
 * transport. The host caches `import()` per specifier, so all callers share
 * one module — and one per-URL worker semaphore. Keep it dynamic: a static
 * import would push the transport into the eager chunk (guarded by
 * test/unit/bundle.test.ts). A failed chunk *fetch* becomes
 * `worker_load_failed`; worker-internal errors pass through, so these entry
 * points only ever reject with a `HeicConverterError`.
 */
function loadWorkerModule(): Promise<typeof import('./worker')> {
  return import('./worker').catch((cause: unknown) => {
    /* v8 ignore next 1 -- real hosts and vitest's mocker both reject with Errors; the String(cause) arm is unreproducible */
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new HeicConverterError('worker_load_failed', Messages.WorkerChunkLoadFailed(reason), {
      cause
    });
  });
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
 *     self.postMessage({ id, type: 'result', ok: false, error: error?.stack ?? error?.message ?? String(error) });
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
  return loadWorkerModule().then((worker) => worker.convertHeicInWorker<S>(input, options));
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
  // Widened to the boolean overload so the deferred call's union return matches the public signature.
  return loadWorkerModule().then((worker) =>
    worker.convertManyInWorker<S>(
      inputs,
      options as WorkerBatchOptions & { output?: S; continueOnError: boolean }
    )
  );
}

/** Reshapes a Blob to the requested output; base64 reuses the canvas module's `blobToBase64`. */
async function shapeOutput<S extends OutputShape>(blob: Blob, output: S): Promise<ConvertResult<S>> {
  if (output === 'dataUrl') {
    return (await blobToBase64(blob)) as ConvertResult<S>;
  }
  if (output === 'arrayBuffer') {
    return (await blob.arrayBuffer()) as ConvertResult<S>;
  }
  return blob as ConvertResult<S>;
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
 *   `decoder_init_failed` (WASM
 *   module could not load), `decode_failed` (invalid/corrupt HEIC),
 *   `unsupported_environment` (no canvas APIs — e.g. Node.js, where raw RGBA
 *   decoding via `LibheifDecoder` is the supported path),
 *   `format_unsupported` (environment cannot encode the format, e.g. AVIF
 *   in Safari), `aborted` (`options.signal` aborted), or
 *   `render_encode_failed`.
 */
export async function convertHeic<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options?: ConvertOptions & { output?: S }
): Promise<ConvertResult<S>> {
  // Admission gates run once here: validate, probe environment and format
  // capability, parse background, check abort — one ordered module shared by
  // all entry points so the sequence cannot drift.
  await assertBrowserAdmission(options, 'single');
  return convertValidated<S>(input, options);
}

// The conversion core assumes the admission gates have passed; `convertMany`
// calls it directly per item so a batch crosses the gates once, not per item.
async function convertValidated<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options?: ConvertOptions & { output?: S }
): Promise<ConvertResult<S>> {
  const format = options?.to ?? 'jpeg';
  const signal = options?.signal;
  throwIfAborted(signal);

  // The options object doubles as the resize carrier (ConvertOptions extends
  // ResizeOptions): validateResize/computeTargetSize no-op without a knob, so
  // re-gating on "any knob exists" here would only create a drift opportunity.
  const resizeOptions = options;

  // 2. Resolve input to a Uint8Array.
  const buffer = await resolveInputBytes(input);
  throwIfAborted(signal);

  // Optional unblurred original supplying primary pixels while `buffer` keeps
  // supplying the Portrait depth map (and optional portrait matte).
  const sourceBuffer =
    options?.portrait?.source !== undefined
      ? await resolveInputBytes(options.portrait.source)
      : buffer;
  throwIfAborted(signal);

  // 3. Select the decode strategy (policy lives in src/strategy.ts): an
  // injected instance (incl. the pooled lease) wins; else nativeDecode when
  // the policy allows. Owned instances stay exclusive here.
  const strategy = await pickDecodeStrategy(options);
  let decoder: IHeicDecoder = strategy.decoder;
  const ownsDecoder = strategy.ownsDecoder;
  let usingNative = strategy.usingNative;
  const nativeModule = strategy.nativeModule;

  // Release the owned decoder right after decode() (before the memory-hungry
  // render/encode stage) and again in finally; never free a user-injected one.
  // free() is idempotent.
  let decoderFreed = false;
  const freeDecoder = (): void => {
    if (!ownsDecoder || decoderFreed) {
      return;
    }
    decoderFreed = true;
    try {
      decoder.free();
    } catch {
      // Best-effort cleanup; there is nothing actionable if free() fails.
    }
  };

  try {
    // 4. Initialize and decode. A failed native attempt degrades
    // transparently: retry once with libheif, the reference decoder.
    const progress = progressGateFor(options?.onProgress);
    const initAndDecode = async (candidate: IHeicDecoder): Promise<DecodedImage> => {
      await initializeDecoder(candidate);
      throwIfAborted(signal);
      return candidate.decode(sourceBuffer, progress ? progress.report : undefined);
    };

    let decoded: DecodedImage;
    try {
      decoded = await initAndDecode(decoder);
    } catch (error) {
      if (!usingNative) {
        throw error;
      }
      if (error instanceof HeicConverterError && error.code === 'aborted') {
        // Cancellation is not a capability verdict: never mark on it.
        throw error;
      }
      if (error instanceof HeicConverterError && error.code === 'decoder_init_failed') {
        // Environment-class failure (missing platform API) is stable for the
        // realm, so cache it. Decode-class failures are input properties —
        // one bad upload must not cost the whole page native speed.
        nativeModule!.markNativeHeicRefused();
      }
      throwIfAborted(signal); // do not pay for a WASM load on a cancelled conversion
      freeDecoder();
      decoder = new LibheifDecoder();
      decoderFreed = false;
      usingNative = false;
      decoded = await initAndDecode(decoder);
    }

    // Cancellation during the primary decode must not pay for a depth decode
    // (or let a depth error mask `aborted`).
    throwIfAborted(signal);

    // Portrait needs the depth auxiliary channel from the same decoder before
    // it is released; the depth plane is an owned copy that survives free().
    // Decoded without progress events so the primary's withheld 100% gate
    // stays monotonic.
    let portraitState: { options: PortraitOptions; aux: PortraitAuxiliaries } | null = null;
    if (options?.portrait !== undefined) {
      portraitState = {
        options: options.portrait,
        aux: await decodePortraitAux(decoder, buffer, signal)
      };
    }

    // Pixel data is heap-independent (see LibheifDecoder), so freeing the
    // decoder here is safe.
    freeDecoder();
    throwIfAborted(signal);

    // 4b. Portrait depth-driven blur runs on stored pixels before orientation,
    // crop, resize, and encode, so the depth map stays aligned with the primary
    // and the existing transform stage handles display geometry. The renderer
    // is a lazy chunk loaded only when the option is requested.
    if (portraitState !== null) {
      const blurred = await renderPortrait({
        decoded,
        depth: portraitState.aux.depth,
        matte: portraitState.aux.matte,
        portrait: portraitState.options,
        ownsDecoder,
        signal,
        format
      });
      decoded = { ...decoded, data: blurred };
    }
    throwIfAborted(signal);

    // 4c. Apply EXIF rewrites/strips before render+inject. The pre-pass
    // decision — resolved spec, pre-pass gate and fail-closed strip rule —
    // comes from one pure policy plan; `'safe'` rides the same pre-pass with
    // the `{ strip: ['gps', 'serial'] }` preset. The gate skips formats that
    // never carry the block, so they never pay the chunk fetch nor warn about
    // it. A plain `preserveExif: true` without edits keeps the original block.
    // STRIP requests fail CLOSED: when the machinery could not run (chunk
    // fetch failed) or the strip could not be verified (malformed structure,
    // hostile overlap, incomplete scan), injection is withheld — shipping no
    // metadata beats shipping unstripped metadata. Set-only requests keep the
    // documented degrade-to-unedited behavior. The render stage normalizes
    // tag 274 through its own shared orientation predicate.
    const exifPlan = planExif(options, {
      format,
      hasExif: Boolean(decoded.exif)
    });
    let withholdExif = false;
    if (exifPlan.needsPrepass) {
      const exifModule = await import('./render/exif').catch(() => null);
      if (!exifModule) {
        notifyExifChunkLoadFailure();
        if (exifPlan.failClosed) {
          withholdExif = true;
        }
      } else {
        // needsPrepass implies the decoded image carries an Exif block.
        const result = exifModule.editExifBlock(decoded.exif!, exifPlan.spec);
        if (result.block !== decoded.exif) {
          decoded = { ...decoded, exif: result.block };
        }
        if (!result.stripVerified) {
          withholdExif = true;
          // The chunk warning's principle applies to the structural path
          // too: a withheld injection must not look like a file with no Exif
          // item. stripVerified is false only for a requested strip (set-only
          // requests are vacuously verified), so the warn never fires for a
          // caller who asked to keep their metadata.
          notifyExifStripWithheld();
        }
      }
    }
    throwIfAborted(signal);

    // 5. Render to canvas and encode to target format.
    const quality = options?.quality !== undefined ? options.quality : DEFAULT_QUALITY;

    // The render-options bag rides ONLY when a render-stage option is set:
    // conversions that never touch `colorSpace`/`background` keep the frozen
    // nine-positional call shape (their tests pin it), and the bag's named
    // fields give future render options a churn-free home.
    const renderOptions =
      options?.colorSpace !== undefined || options?.background !== undefined
        ? { colorSpace: options?.colorSpace, background: options?.background }
        : undefined;
    const renderTail =
      renderOptions !== undefined ? ([renderOptions] as const) : ([] as const);

    let blob: Blob;
    try {
      blob = await renderAndEncode(
        decoded,
        format,
        quality,
        resizeOptions,
        options?.applyOrientation ?? true,
        options?.crop,
        exifPlan.preserve && !withholdExif,
        options?.maxBytes,
        signal,
        ...renderTail
      );
    } catch (error) {
      asRenderEncodeError(error, format);
    }
    // Aborted conversions must not report completion: check cancellation
    // before releasing the withheld 100%.
    throwIfAborted(signal);
    progress?.complete(); // emits the withheld 100% (or the recorded host error)
    return shapeOutput(blob, (options?.output ?? 'blob') as S);
  } finally {
    freeDecoder();
  }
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
  if (!Array.isArray(inputs)) {
    throw new HeicConverterError('invalid_input', Messages.InputsMustBeArray);
  }

  const concurrency = options?.concurrency ?? 4;
  validateConcurrency(concurrency);

  // Validate the shared options once, up front, so invalid values (and a
  // canvas-less or AVIF-incapable environment) surface their own error code
  // instead of being wrapped in batch_item_failed by the first failing item.
  await assertBrowserAdmission(options, 'batch');

  // Keep batch-only knobs out of the per-item options spread.
  const {
    concurrency: _concurrency,
    onProgress,
    continueOnError: _continueOnError,
    reuseDecoders,
    ...itemOptions
  } = options ?? {};
  const hostProgress = progressCallbackFor(onProgress);

  // The pool leases LibheifDecoder instances — leasing one into a batch that
  // takes the native path would silently defeat nativeDecode. The decision is
  // `batchPoolEligible`'s single source: default options pool (the native
  // strategy is not explicitly selected), explicit native on an eligible
  // policy goes native, pinning options pool regardless.
  const usePool = batchPoolEligible(options, reuseDecoders);
  const pool = usePool ? new DecoderPool() : null;

  try {
    return (await runBoundedBatch<ConvertResult<S>>(
      inputs,
      concurrency,
      async (input, index) => {
        const leased = pool ? pool.acquire() : null;
        try {
          return await convertValidated<S>(input as HeicInput, {
            ...itemOptions,
            ...(leased ? { decoder: leased } : {}),
            // One typeof decision for the whole batch (progressCallbackFor:
            // non-function counts as absent), bound per item to the
            // documented (index, percent) signature.
            onProgress: hostProgress ? (percent: number) => hostProgress(index, percent) : undefined,
          });
        } finally {
          if (leased) {
            pool!.release(leased);
          }
        }
      },
      { continueOnError: options?.continueOnError === true, signal: options?.signal }
    )) as ConvertResult<S>[] | ConvertItemResult<ConvertResult<S>>[];
  } finally {
    pool?.dispose();
  }
}
