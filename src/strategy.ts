import { LibheifDecoder } from './wasm';
import { Messages } from './messages/core';
import { preservesExif } from './exif-rules';
import type { ConvertOptions, IHeicDecoder } from './types';

/**
 * Decode-strategy selection — the policy half of the conversion pipeline.
 * Kept out of `index.ts` so the policy has one home (consulted by both
 * `convertHeic`'s strategy pick and `convertMany`'s pool gate) and the entry
 * module keeps only orchestration and lifecycle.
 */

/**
 * The `nativeDecode` selection policy — the single source consulted by both
 * `convertHeic`'s strategy pick and `convertMany`'s pool gate, so they cannot
 * drift. `true`, `'auto'`, and an ABSENT value all take the native path (only
 * an explicit `false` pins libheif); `true` and `'auto'` differ from an ABSENT
 * value only for the `convertMany` pool gate (`batchPoolEligible` pools unless
 * native is EXPLICITLY selected and eligible). The native path yields no Exif
 * item and cannot report stored geometry, so those options pin the libheif
 * path.
 */
export function nativeDecodeEligible(
  options:
    | Pick<ConvertOptions, 'nativeDecode' | 'preserveExif' | 'applyOrientation' | 'portrait'>
    | undefined
): boolean {
  return (
    // Default-flip (N7): `undefined` behaves as `'auto'` — only an explicit
    // `false` pins libheif.
    options?.nativeDecode !== false &&
    // The shared policy reading, not `!== false`: `'safe'` must pin libheif
    // like `true` (the native path yields no Exif item to strip), while an
    // absent or `false` value stays eligible — `!== false` would pin every
    // default conversion and defeat the native-first default.
    !preservesExif(options?.preserveExif) &&
    options?.applyOrientation !== false &&
    // Portrait rendering needs the depth auxiliary channel, which only the
    // libheif path exposes; pin libheif whenever the option is requested.
    options?.portrait === undefined
  );
}

/** True when the caller explicitly asked for the native strategy. */
function nativeDecodeExplicitlySelected(
  options: Pick<ConvertOptions, 'nativeDecode'> | undefined
): boolean {
  return options?.nativeDecode === true || options?.nativeDecode === 'auto';
}

/**
 * The single source for `convertMany`'s pool decision: `reuseDecoders: true`
 * pools the bundled libheif decoder whenever the native strategy is NOT
 * explicitly selected-and-eligible — default options pool (no failed native
 * attempt per item, one pooled WASM init), an explicit `nativeDecode: true |
 * 'auto'` on an eligible policy goes native and skips the pool, and pinning
 * options (`preserveExif` truthy / `applyOrientation: false`) pool regardless
 * of the flag. An injected `decoder` never pools (the caller owns it).
 */
export function batchPoolEligible(
  options:
    | Pick<
        ConvertOptions,
        'decoder' | 'nativeDecode' | 'preserveExif' | 'applyOrientation' | 'portrait'
      >
    | undefined,
  reuseDecoders: boolean | undefined
): boolean {
  return (
    reuseDecoders === true &&
    options?.decoder === undefined &&
    !(nativeDecodeExplicitlySelected(options) && nativeDecodeEligible(options))
  );
}

let nativeChunkWarned = false;

/**
 * A failed fetch of the native chunk is a deployment problem, not a platform
 * verdict: warn once and keep using libheif without caching a refusal.
 */
function warnNativeChunkLoad(reason: string): void {
  if (nativeChunkWarned) {
    return;
  }
  nativeChunkWarned = true;
  console.warn(Messages.NativeChunkLoadWarning(reason));
}

/** The decoder a conversion should run, plus the facts the caller needs. */
export interface DecodeStrategy {
  decoder: IHeicDecoder;
  /** False only for a user-injected decoder — the library never frees that. */
  ownsDecoder: boolean;
  /** True when the platform decoder won; its failure falls back to libheif. */
  usingNative: boolean;
  /**
   * The loaded native chunk module, needed to record a refusal when a native
   * attempt fails. Present exactly when `usingNative` is true.
   */
  nativeModule?: typeof import('./wasm/native');
}

/**
 * Picks the decode strategy for one conversion: an injected instance (incl.
 * the pooled lease) wins; else `nativeDecode` when the policy allows and the
 * lazy chunk loads without a cached refusal; else a fresh `LibheifDecoder`.
 */
export async function pickDecodeStrategy(
  options?: Pick<
    ConvertOptions,
    'decoder' | 'nativeDecode' | 'preserveExif' | 'applyOrientation' | 'portrait'
  >
): Promise<DecodeStrategy> {
  if (options?.decoder) {
    return { decoder: options.decoder, ownsDecoder: false, usingNative: false };
  }
  if (!nativeDecodeEligible(options)) {
    return { decoder: new LibheifDecoder(), ownsDecoder: true, usingNative: false };
  }
  // Capability lives in the lazy chunk; importing it is the native path's cost.
  let nativeModule: typeof import('./wasm/native') | undefined;
  try {
    nativeModule = await import('./wasm/native');
  } catch (cause) {
    /* v8 ignore next 1 -- hosts reject with Errors; the String(cause) arm is unreproducible */
    warnNativeChunkLoad(cause instanceof Error ? cause.message : String(cause));
  }
  if (nativeModule !== undefined && !nativeModule.isNativeHeicRefused()) {
    return {
      decoder: new nativeModule.NativeHeicDecoder(),
      ownsDecoder: true,
      usingNative: true,
      nativeModule,
    };
  }
  // A previous attempt refused, or the chunk is unavailable.
  return { decoder: new LibheifDecoder(), ownsDecoder: true, usingNative: false };
}
