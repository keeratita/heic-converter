/**
 * Constructible AVIF capability probe cache.
 *
 * A probe instance owns one realm's verdict cache: a definitive boolean is
 * cached forever, an indeterminate verdict clears the cache and opens a
 * cooldown window so a burst on a starved host shares one expensive check
 * without ever denying AVIF. Production uses one module-level instance in
 * `render/canvas.ts`; tests construct fresh instances instead of resetting
 * hidden module state.
 */
export type AvifSupport = boolean | undefined;

export interface AvifProbe {
  /** Probe once (or return the cached verdict). */
  canEncode(): Promise<AvifSupport>;
}

export function createAvifProbe(
  check: () => Promise<AvifSupport>,
  cooldownMs: number
): AvifProbe {
  let cached: Promise<AvifSupport> | null = null;
  let indeterminateUntil = 0;
  return {
    canEncode(): Promise<AvifSupport> {
      if (cached === null) {
        if (Date.now() < indeterminateUntil) {
          return Promise.resolve(undefined);
        }
        // An encode rejection (null toBlob callback, EncodingError) is what
        // engines do under pressure, not a support verdict — map it to
        // indeterminate like a starved callback.
        const attempt = check().catch(() => undefined);
        cached = attempt;
        void attempt.then((result) => {
          if (result === undefined) {
            cached = null;
            indeterminateUntil = Date.now() + cooldownMs;
          }
        });
      }
      return cached;
    }
  };
}
