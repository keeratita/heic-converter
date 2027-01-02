import type {
  ConvertItemResult,
  ConvertOptions,
  ConvertResult,
  HeicInput,
  OutputShape,
} from './types';
import { Messages } from './messages/core';
import { WorkerMessages } from './messages/worker';
import { clampPercent, progressCallbackFor, progressGateFor } from './progress';
import { HeicConverterError } from './errors';
import { runBoundedBatch } from './batch';
import { assertWorkerAdmission } from './preconditions';
import { defaultMaxWorkers, workerPool } from './worker-pool';
import type { WorkerReleaser } from './worker-pool';
import { MAX_BATCH_CONCURRENCY } from './validate';

// Worker-only option validators live here, not in `./validate`: that module is
// eager, so a validator reading a `WorkerMessages` string there would drag
// worker text into the eager chunk. Same rules and error codes.

/** @throws `invalid_concurrency` for a `maxConcurrentWorkers` outside 1 to `MAX_BATCH_CONCURRENCY`. */
function validateMaxConcurrentWorkers(maxConcurrentWorkers: unknown): void {
  if (
    maxConcurrentWorkers !== undefined &&
    (!Number.isInteger(maxConcurrentWorkers) ||
      (maxConcurrentWorkers as number) < 1 ||
      (maxConcurrentWorkers as number) > MAX_BATCH_CONCURRENCY)
  ) {
    throw new HeicConverterError('invalid_concurrency', WorkerMessages.MaxConcurrentWorkersInvalid(maxConcurrentWorkers, MAX_BATCH_CONCURRENCY));
  }
}

/** @throws `invalid_input` for a negative or non-finite `timeoutMs`. */
function validateTimeoutMs(timeoutMs: unknown): void {
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
    throw new HeicConverterError('invalid_input', WorkerMessages.TimeoutInvalid(timeoutMs));
  }
}

export interface WorkerConvertOptions extends Omit<ConvertOptions, 'decoder'> {
  /**
   * URL of the worker script. Should be a compile-time constant (e.g.
   * `new URL('./worker.js', import.meta.url)` under a bundler); the script
   * runs with the page's privileges.
   */
  workerUrl: string | URL;

  /**
   * Milliseconds to wait for the worker result before rejecting with a
   * timeout. Queueing for a free worker slot counts toward this. Defaults to
   * 60000; 0 disables the timeout.
   */
  timeoutMs?: number;

  /**
   * Worker script type. Use `'module'` when the script uses ES module
   * imports (e.g. `import { convertHeic } from ...`); `'classic'`
   * scripts must be pre-bundled.
   * @default 'classic'
   */
  workerType?: 'classic' | 'module';

  /**
   * Upper bound on simultaneously live workers for this worker script; calls
   * beyond the bound queue until a slot frees, keeping bulk conversions from
   * exhausting memory or the browser's worker limit. Must be an integer from
   * 1 to 64 — each worker is a full WASM boot with its own heap, so an
   * unbounded value is a page-taking-down footgun, not capacity. Defaults to
   * `navigator.hardwareConcurrency` clamped to 1–8.
   */
  maxConcurrentWorkers?: number;
}

// Correlation token: every reply must echo the `id` of the request it answers.
// Workers are pooled, so a duplicate or late reply would otherwise settle the
// *next* lease with the previous item's result.
interface CorrelatedMessage {
  id: number;
}

/** Progress message a worker script posts to report decode progress. */
export interface WorkerProgressMessage extends CorrelatedMessage {
  type: 'progress';
  percent: number;
}

/** Result message a worker script posts to settle a conversion. */
export interface WorkerResultMessage extends CorrelatedMessage {
  type: 'result';
  ok: boolean;
  /**
   * The converted image as `convertHeic` returned it inside the worker:
   * `Blob`, data-URL string, or `ArrayBuffer`. The field name `blob` is kept
   * for protocol compatibility.
   */
  blob?: Blob | string | ArrayBuffer;
  error?: string;
}

export type WorkerMessage = WorkerProgressMessage | WorkerResultMessage;

interface ReceivedStats {
  progressMessages: number;
  lastPercent?: number;
  unknownType?: string;
  // Replies ignored for not echoing the current request id (see `CorrelatedMessage`).
  staleResults?: number;
  // Progress messages ignored for not echoing the current request id — a
  // misbehaving script can stream stale percentages while staying silent on
  // the live request, which would otherwise read as a simply-silent worker.
  staleProgress?: number;
}

// Per-workerUrl concurrency + reuse lives in the constructible WorkerPool:
// calls beyond the cap queue, a clean `ok: true` worker is parked (listeners
// detached) and adopted by the next grant, and anything less clean terminates.
// The transport closes over one shared production pool; direct semaphore
// tests build fresh `WorkerPool` instances while transport tests dispose the
// shared pool in `beforeEach` via `disposeAll()`.

// Monotonic per-page request id; replies echo it (see `CorrelatedMessage`).
let nextRequestId = 1;

function runWorkerConversion<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options: WorkerConvertOptions & { output?: S },
  admissionAlreadyChecked: boolean
): Promise<ConvertResult<S>> {
  return new Promise<ConvertResult<S>>((resolve, reject) => {
    if (typeof Worker === 'undefined') {
      reject(new HeicConverterError('worker_unsupported', WorkerMessages.WorkerUnsupported));
      return;
    }
    if ((options as ConvertOptions).decoder !== undefined) {
      reject(new HeicConverterError('invalid_input', WorkerMessages.WorkerDecoderUnsupported));
      return;
    }
    if (!admissionAlreadyChecked) {
      try {
        // Same up-front validation as the in-process APIs: a typo surfaces its
        // own error code on the main thread instead of stringified `worker_failed`.
        // The semantic CSS parse runs here too — the worker realm would reject
        // it as stringified `worker_failed` after paying a full boot, and the
        // in-process contract ("an unparsable value rejects up front") is the
        // one documented for all APIs.
        assertWorkerAdmission(options, 'single', () => {
          validateMaxConcurrentWorkers(options?.maxConcurrentWorkers);
          validateTimeoutMs(options?.timeoutMs);
        });
      } catch (error) {
        reject(error);
        return;
      }
    }
    if (options.signal?.aborted) {
      reject(new HeicConverterError('aborted', Messages.Aborted));
      return;
    }

    const stats: ReceivedStats = { progressMessages: 0 };
    const requestId = nextRequestId++;
    // One shared-gate instance per lease: identical clamp/withhold/record
    // semantics and "non-function is absent" policy as the in-process path
    // (see `progressGateFor`, src/progress.ts).
    const gate = progressGateFor(options.onProgress);
    let worker: Worker | undefined;
    let settled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let releaseSlot: WorkerReleaser | undefined;
    let adoptedLease = false;

    const cleanup = (recycle = false): void => {
      /* v8 ignore if -- each settle path calls cleanup once and removes listeners inline; double-settle is impossible single-threaded */
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (worker) {
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('messageerror', onMessageError);
        worker.removeEventListener('error', onError);
      }
      if (recycle && worker) {
        // Idle and listener-detached: park it for the next grant. Every
        // other settle path terminates, so a faulted module cannot leak into
        // the next item.
        releaseSlot?.(worker);
      } else {
        worker?.terminate();
        releaseSlot?.();
      }
    };

    const onAbort = (): void => {
      // `terminate()` kills even a still-decoding worker; this is the one
      // path where cancellation is immediate rather than boundary-based.
      cleanup();
      reject(new HeicConverterError('aborted', Messages.Aborted));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = options.timeoutMs ?? 60000;
    const queuedAt = Date.now();
    let startedAt: number | undefined;
    if (timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        cleanup();
        reject(
          new HeicConverterError(
            'worker_timeout',
            WorkerMessages.WorkerTimeout(timeoutMs, {
              progressMessages: stats.progressMessages,
              lastPercent: stats.lastPercent,
              unknownType: stats.unknownType,
              staleResults: stats.staleResults,
              staleProgress: stats.staleProgress,
              adopted: adoptedLease,
              workerUrl: options.workerUrl,
              startedAt,
              queueWaitMs: startedAt === undefined ? undefined : startedAt - queuedAt,
            })
          )
        );
      }, timeoutMs);
    }

    const onMessage = (event: MessageEvent): void => {
      const message = event.data as Partial<WorkerMessage> | undefined;
      if (message?.type === 'progress') {
        if (message.id !== requestId) {
          // Stale progress from a previous lease on an adopted worker. Counted
          // (like `staleResults`) so a script streaming stale percentages is
          // distinguishable from one that went genuinely silent.
          stats.staleProgress = (stats.staleProgress ?? 0) + 1;
          return;
        }
        stats.progressMessages += 1;
        const normalized = clampPercent(message.percent);
        stats.lastPercent = normalized;
        if (normalized >= 100) {
          return; // 100% is emitted on success only
        }
        gate?.report(normalized);
        const hostError = gate?.pendingError();
        if (hostError) {
          // A throwing progress callback must not leak the worker. The gate
          // records instead of throwing (shared contract with the in-process
          // path); this transport's timing policy is reject-and-terminate.
          cleanup();
          reject(hostError);
        }
        return;
      }
      if (message?.type !== 'result') {
        // Unknown message types are not terminal; only `result` settles.
        if (typeof message?.type === 'string') {
          stats.unknownType = message.type;
        }
        return;
      }
      if (message.id !== requestId) {
        // Duplicate or late reply from this pooled worker's previous lease —
        // exactly the message that would settle the wrong item. Counted for
        // the timeout diagnostic.
        stats.staleResults = (stats.staleResults ?? 0) + 1;
        return;
      }
      // Only a clean `ok: true` result recycles; an error result may well be
      // a faulted module inside the worker, so that path terminates.
      const clean = message.ok === true && message.blob !== undefined;
      cleanup(clean);
      if (clean) {
        try {
          gate?.complete(); // emits the withheld 100% (worker-side counterpart)
        } catch (error) {
          reject(error);
          return;
        }
        resolve(message.blob as ConvertResult<S>);
      } else {
        reject(
          new HeicConverterError('worker_failed', message.error ?? WorkerMessages.WorkerConversionFailed)
        );
      }
    };

    const onError = (event: ErrorEvent): void => {
      cleanup();
      const location = event.filename ? ` (${event.filename}:${event.lineno})` : '';
      reject(
        new HeicConverterError(
          'worker_failed',
          `${event.message || WorkerMessages.WorkerFailed(options.workerUrl)}${location}`
        )
      );
    };

    const onMessageError = (event: MessageEvent): void => {
      cleanup();
      const detail = event.data;
      reject(
        new HeicConverterError(
          'worker_failed',
          detail instanceof Error
            ? detail.message
            : detail !== undefined
              ? String(detail)
              : WorkerMessages.WorkerFailed(options.workerUrl),
          { cause: detail }
        )
      );
    };

    // Functions and class instances (`decoder`, `onProgress`, `signal`) are
    // not structured-cloneable; `workerUrl`/`timeoutMs`/`workerType`/
    // `maxConcurrentWorkers` are main-thread-only. The rest spread forwards
    // the remaining options.
    const {
      workerUrl,
      onProgress: _onProgress,
      timeoutMs: _timeoutMs,
      workerType: _workerType,
      maxConcurrentWorkers: _max,
      signal: _signal,
      ...convertOptions
    } = options;

    const start = (release: WorkerReleaser, recycled: Worker | undefined): void => {
      // Store the slot releaser first: `cleanup()` on the failure paths below
      // must hand the slot back even if the worker was never constructed.
      releaseSlot = release;
      // The call may already have timed out while queued; do not spawn a
      // worker for a settled promise.
      /* v8 ignore if -- release() prunes cancelled queue entries, so grant() never reaches a settled call */
      if (settled) {
        recycled?.terminate();
        return;
      }
      // Slot granted: distinguishes "timed out inside the worker" from "timed
      // out waiting for a worker" in the timeout diagnostic.
      startedAt = Date.now();
      adoptedLease = recycled !== undefined;
      try {
        worker =
          recycled ??
          new Worker(workerUrl, options.workerType === 'module' ? { type: 'module' } : undefined);
      } catch (error) {
        cleanup();
        reject(
          new HeicConverterError(
            'worker_create_failed',
            WorkerMessages.WorkerCreateFailed(error instanceof Error ? error.message : String(error)),
            { cause: error }
          )
        );
        return;
      }

      worker.addEventListener('message', onMessage);
      worker.addEventListener('messageerror', onMessageError);
      worker.addEventListener('error', onError);

      try {
        worker.postMessage({ id: requestId, input, options: convertOptions });
      } catch (error) {
        // A failed post (e.g. data clone error) must not leak the worker.
        cleanup();
        reject(
          new HeicConverterError(
            'worker_post_failed',
            WorkerMessages.WorkerPostFailed(error instanceof Error ? error.message : String(error)),
            { cause: error }
          )
        );
      }
    };

    const key = `${String(workerUrl)}|${options.workerType ?? 'classic'}`;
    const max = toRunnerConcurrency(options.maxConcurrentWorkers);
    releaseSlot = workerPool.reserve(key, max, start);
  });
}

/**
 * Implementation behind the public `convertHeicInWorker` wrapper in
 * `src/index.ts`, which carries the published JSDoc (worker-script protocol,
 * `workerType`/`decoder` rules, `timeoutMs` caveats) — that is what
 * `dist/index.d.ts` ships, so keep behaviour in sync with that doc.
 */
export function convertHeicInWorker<S extends OutputShape = 'blob'>(
  input: HeicInput,
  options: WorkerConvertOptions & { output?: S }
): Promise<ConvertResult<S>> {
  return runWorkerConversion(input, options, false);
}

/**
 * Options for {@link convertManyInWorker}: the {@link convertHeicInWorker}
 * worker options plus the batch semantics of `convertMany`.
 */
export interface WorkerBatchOptions extends Omit<WorkerConvertOptions, 'onProgress'> {
  /**
   * Per-item progress callback: receives the 0-based item index and its
   * progress percentage (normalized 0–100). Values below 100 may also be
   * reported for items that ultimately fail; the 100% event fires only for
   * items that succeed.
   */
  onProgress?: (index: number, percent: number) => void;

  /**
   * Resolve with per-item results instead of rejecting the batch on the
   * first failure; all items run to completion (see
   * `ConvertManyOptions.continueOnError`).
   * @default false
   */
  continueOnError?: boolean;
}

function toRunnerConcurrency(maxConcurrentWorkers: number | undefined): number {
  return typeof maxConcurrentWorkers === 'number' && Number.isInteger(maxConcurrentWorkers)
    ? Math.max(1, maxConcurrentWorkers)
    : defaultMaxWorkers();
}

/**
 * Implementation behind the public `convertManyInWorker` wrapper in
 * `src/index.ts`, which carries the published JSDoc — keep behaviour in sync
 * with that doc; the entry point just resolves the lazy chunk and forwards.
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
export async function convertManyInWorker<S extends OutputShape = 'blob'>(
  inputs: HeicInput[],
  options: WorkerBatchOptions & { output?: S }
): Promise<ConvertResult<S>[] | ConvertItemResult<ConvertResult<S>>[]> {
  if (!Array.isArray(inputs)) {
    throw new HeicConverterError('invalid_input', Messages.InputsMustBeArray);
  }
  if (typeof Worker === 'undefined') {
    throw new HeicConverterError('worker_unsupported', WorkerMessages.WorkerUnsupported);
  }
  if ((options as ConvertOptions).decoder !== undefined) {
    throw new HeicConverterError('invalid_input', WorkerMessages.WorkerDecoderUnsupported);
  }
  // Same up-front validation as convertMany: option typos surface their own
  // code on the main thread, not stringified `worker_failed`. Batch knobs go
  // through the shared admission module so both batch entry points enforce the
  // same rules — a knob registered on one side only is the drift it prevents.
  assertWorkerAdmission(options, 'batch', () => {
    validateMaxConcurrentWorkers(options.maxConcurrentWorkers);
    validateTimeoutMs(options.timeoutMs);
  });

  // Batch-only knobs stay out of the per-item worker options.
  const { onProgress, continueOnError: _continueOnError, ...perItemOptions } = options;
  // Same "non-function is absent" policy as convertMany (`progressCallbackFor`).
  const hostProgress = progressCallbackFor(onProgress);

  return runBoundedBatch<ConvertResult<S>>(
    inputs,
    toRunnerConcurrency(options.maxConcurrentWorkers),
    (input, index) =>
      // Shared batch admission already ran above; items skip the per-call
      // gates (mirroring convertMany's validated core) and still check abort.
      runWorkerConversion<S>(
        input as HeicInput,
        {
          ...perItemOptions,
          ...(hostProgress
            ? { onProgress: (percent: number): void => hostProgress(index, percent) }
            : {}),
        },
        true
      ),
    { continueOnError: options.continueOnError === true, signal: options.signal }
  ) as Promise<ConvertResult<S>[] | ConvertItemResult<ConvertResult<S>>[]>;
}
