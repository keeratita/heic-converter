import { LibheifDecoder } from './wasm';
import { Messages } from './messages/core';
import { HeicConverterError } from './errors';
import { resolveInputBytes } from './input';
import { progressGateFor } from './progress';
import {
  throwIfAborted,
  validateDecodeOptions,
  validateDepthCapableDecoder,
  validateMatteCapableDecoder,
  validateMatteOptions,
} from './validate';
import type {
  DecodeAllOptions,
  DecodeMatteOptions,
  DecodeOptions,
  DecodedDepth,
  DecodedImage,
  DecodedMatte,
  HeicInput,
  IHeicDecoder,
} from './types';

/**
 * The shared initialize wrap for the raw-decode entry points (and
 * `convertHeic`'s decode stage): a failure to load the WASM module is a
 * `decoder_init_failed` with the original error on `cause`. The contract is
 * pinned by three suites, so it exists once and cannot drift.
 */
export async function initializeDecoder(decoder: IHeicDecoder): Promise<void> {
  try {
    await decoder.initialize();
  } catch (error) {
    throw new HeicConverterError(
      'decoder_init_failed',
      Messages.DecoderInitFailed(error instanceof Error ? error.message : String(error)),
      { cause: error }
    );
  }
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
    await initializeDecoder(decoder);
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

/**
 * Decodes the primary image's depth auxiliary image to raw samples, or
 * returns `null` when the container has no depth channel.
 *
 * Mirrors {@link decodeHeic}'s validation/abort/progress/decoder-lifecycle
 * contract. `data` holds stored samples (8-bit `Uint8Array` or 16-bit
 * `Uint16Array`); `scale` / `representation` / `dMin` / `dMax` describe the
 * value mapping and `simulatedAperture` is present when the depth item's XMP
 * records it. An injected decoder must implement the optional `decodeDepth`
 * method (`LibheifDecoder` does); one without it rejects with `invalid_input`.
 *
 * @param input HEIC image as a Blob (incl. File), ArrayBuffer, or ArrayBufferView.
 * @param options Decode options (signal, progress, optional injected decoder).
 * @returns The decoded depth map, or `null` when the file carries none.
 */
export async function decodeHeicDepth(
  input: HeicInput,
  options?: DecodeOptions
): Promise<DecodedDepth | null> {
  validateDecodeOptions(options);
  validateDepthCapableDecoder(options?.decoder, Messages.DepthDecoderUnsupported);
  const signal = options?.signal;
  throwIfAborted(signal);

  const buffer = await resolveInputBytes(input);
  throwIfAborted(signal);

  const injected = options?.decoder;
  const decoder: IHeicDecoder = injected ?? new LibheifDecoder();
  const progress = progressGateFor(options?.onProgress);
  // Capability was validated above (including nullish decoder -> fresh
  // LibheifDecoder); the non-null assertion mirrors convertHeic's portrait path.
  const decodeDepth = decoder.decodeDepth!;

  try {
    await initializeDecoder(decoder);
    throwIfAborted(signal);
    const depth = await decodeDepth.call(decoder, buffer, progress ? progress.report : undefined);
    throwIfAborted(signal);
    progress?.complete();
    return depth;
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

/**
 * Decodes a named auxiliary monochrome matte attached to the primary image
 * (defaults to Apple's portrait effects matte
 * `urn:com:apple:photo:2018:aux:portraiteffectsmatte`), or returns `null` when
 * the container carries no matching matte.
 *
 * Mirrors {@link decodeHeicDepth}'s validation/abort/progress/decoder-lifecycle
 * contract.
 */
export async function decodeHeicMatte(
  input: HeicInput,
  options?: DecodeMatteOptions
): Promise<DecodedMatte | null> {
  validateMatteOptions(options);
  validateMatteCapableDecoder(options?.decoder, Messages.MatteDecoderUnsupported);
  const signal = options?.signal;
  throwIfAborted(signal);

  const buffer = await resolveInputBytes(input);
  throwIfAborted(signal);

  const injected = options?.decoder;
  const decoder: IHeicDecoder = injected ?? new LibheifDecoder();
  const progress = progressGateFor(options?.onProgress);
  const decodeMatte = decoder.decodeMatte!;

  try {
    await initializeDecoder(decoder);
    throwIfAborted(signal);
    const matte = await decodeMatte.call(
      decoder,
      buffer,
      options?.auxType,
      progress ? progress.report : undefined
    );
    throwIfAborted(signal);
    progress?.complete();
    return matte;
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
 *   `invalid_input` (unsupported input type or option value),
 *   `decoder_init_failed` (WASM module could not load), `decode_failed`
 *   (invalid/corrupt HEIC, or a container that cannot be parsed),
 *   `aborted` (`options.signal` aborted), or `progress_callback_failed`.
 */
export async function decodeHeicAll(
  input: HeicInput,
  options?: DecodeAllOptions
): Promise<DecodedImage[]> {
  validateDecodeOptions(options);
  const signal = options?.signal;
  throwIfAborted(signal);

  const buffer = await resolveInputBytes(input);
  throwIfAborted(signal);

  const decoder = new LibheifDecoder();
  const progress = progressGateFor(options?.onProgress);

  try {
    await initializeDecoder(decoder);
    throwIfAborted(signal);
    // decodeAll maps each image's 0-100 events into one global percentage;
    // the gate withholds the final 100 until the whole loop succeeds. The
    // signal rides along so the loop can honor cancellation at image
    // boundaries instead of burning the whole container.
    const images = await decoder.decodeAll(
      buffer,
      progress ? progress.report : undefined,
      signal
    );
    throwIfAborted(signal);
    progress?.complete();
    return images;
  } finally {
    try {
      decoder.free();
    } catch {
      // Best-effort cleanup; there is nothing actionable if free() fails.
    }
  }
}
