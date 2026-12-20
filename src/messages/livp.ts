/**
 * Error strings thrown from `src/livp-walker.ts`, the lazily loaded Live
 * Photo walker chunk. Add text here when the *chunk* throws it — the eager
 * `src/livp.ts` wrappers map a failed chunk fetch to `Messages.LivpLoadFailed`
 * in `./core`, which stays eager because both wrappers throw it before the
 * chunk exists (the which-chunk-throws rule, same as `WorkerMessages`).
 */
export const LivpMessages = {
  /** Malformed/unreadable/oversized container, bad local header, encrypted
   *  entry, ZIP64, unsupported compression method, missing still, or a cap
   *  breach. All extraction-time rejections are `invalid_livp`. */
  InvalidLivp: (detail: string): string => `Invalid .livp archive: ${detail}`,
  /** `DecompressionStream('deflate-raw')` is absent or refuses the format —
   *  a valid .livp on an old realm is not an invalid container, so this maps
   *  to `unsupported_environment`, not `invalid_livp`. */
  DecompressionUnsupported:
    'DecompressionStream with the deflate-raw format is not available in this environment, ' +
    'so .livp archives with deflate entries cannot be unpacked here (stored-only archives ' +
    'still work)',
};
