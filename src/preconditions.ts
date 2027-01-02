/**
 * Pre-decode admission gates — the one ordered list every conversion entry
 * point consults before any input I/O or decoder work.
 *
 * Browser entry points (`convertHeic`/`convertMany`) validate options, probe
 * the canvas environment and AVIF capability, parse the background color and
 * (single only) check abort. Worker entry points (`convertHeicInWorker`/
 * `convertManyInWorker`) share the option/background half and run their own
 * chunk-local knob checks through the callback, keeping worker message text
 * inside the lazy worker chunk.
 */
import {
  assertBackgroundColor,
  assertEncodeCapability,
  assertEncodeEnvironment
} from './render/canvas';
import {
  throwIfAborted,
  validateBatchOptions,
  validateConvertOptions
} from './validate';

export type AdmissionScope = 'single' | 'batch';

type AdmissionOptions = Parameters<typeof validateConvertOptions>[0] &
  Parameters<typeof validateBatchOptions>[0];

/**
 * Ordered browser admission: validate options, probe environment, probe AVIF
 * capability, parse background semantically, then check abort for a single
 * conversion. Batch admission spells the identical shared gates without the
 * up-front abort (its signal is handled by the bounded runner).
 */
export async function assertBrowserAdmission(
  options: AdmissionOptions,
  scope: AdmissionScope
): Promise<void> {
  validateConvertOptions(options);
  if (scope === 'batch') {
    validateBatchOptions(options);
  }
  assertEncodeEnvironment();
  await assertEncodeCapability(options?.to ?? 'jpeg');
  assertBackgroundColor(options?.background);
  if (scope === 'single') {
    throwIfAborted(options?.signal);
  }
}

/**
 * Worker admission: the shared option validation and background parse plus
 * optional batch knobs, with the worker-only checks injected so their text
 * stays in the lazy worker chunk. The callback runs in the documented order:
 * after options/background/batch fields, before the call returns.
 */
export function assertWorkerAdmission(
  options: AdmissionOptions,
  scope: AdmissionScope,
  checkWorkerKnobs: () => void
): void {
  validateConvertOptions(options);
  assertBackgroundColor(options?.background);
  if (scope === 'batch') {
    validateBatchOptions(options);
  }
  checkWorkerKnobs();
}
