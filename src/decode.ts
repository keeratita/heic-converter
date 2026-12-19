import { LibheifDecoder } from './wasm';
import { Messages } from './messages/core';
import { HeicConverterError } from './errors';
import { resolveInputBytes } from './input';
import { progressGateFor } from './progress';
import { throwIfAborted, validateDecodeOptions } from './validate';
import type { DecodeOptions, DecodedImage, HeicInput, IHeicDecoder } from './types';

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
 * - **libheif only.** The platform-native strategy stays an explicit opt-in
 *   on `convertHeic`; this entry point runs the bundled WASM decoder (or
 *   your injected `decoder`), so results are deterministic across realms.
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
 *   `invalid_input` (unsupported input type or option value),
 *   `decoder_init_failed` (WASM module could not load), `decode_failed`
 *   (invalid/corrupt HEIC), `aborted` (`options.signal` aborted), or
 *   `progress_callback_failed`.
 */
export async function decodeHeic(
  input: HeicInput,
  options?: DecodeOptions
): Promise<DecodedImage> {
  // Validate before any I/O, like every entry point: a bad option surfaces
  // its own code instead of an item-level or wrapped error.
  validateDecodeOptions(options);
  const signal = options?.signal;
  throwIfAborted(signal);

  const buffer = await resolveInputBytes(input);
  throwIfAborted(signal);

  // Injected instances belong to the caller; the library frees only what it
  // created (the same lifecycle contract `convertHeic` follows).
  const injected = options?.decoder;
  const decoder: IHeicDecoder = injected ?? new LibheifDecoder();
  const progress = progressGateFor(options?.onProgress);

  try {
    try {
      await decoder.initialize();
    } catch (error) {
      throw new HeicConverterError(
        'decoder_init_failed',
        Messages.DecoderInitFailed(error instanceof Error ? error.message : String(error)),
        { cause: error }
      );
    }
    throwIfAborted(signal);
    const decoded = await decoder.decode(buffer, progress ? progress.report : undefined);
    throwIfAborted(signal);
    // Aborted decodes must not report completion: check cancellation before
    // releasing the withheld 100%.
    progress?.complete();
    return decoded;
  } finally {
    if (!injected) {
      try {
        decoder.free();
      } catch {
        // Best-effort cleanup; there is nothing actionable if free() fails.
      }
    }
  }
}
