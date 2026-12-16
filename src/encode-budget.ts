/**
 * The quality binary-search behind `maxBytes` — deliberately a lazy chunk.
 *
 * The eager render path stays lean for consumers who never set a byte budget;
 * `renderAndEncode` fetches this module only when `maxBytes` is present, so
 * the search ships as `dist/encode-budget-*.mjs` and the first budgeted
 * conversion pays one small chunk fetch (alongside the decoder payload it
 * already pays). A fetch failure maps to `max_bytes_load_failed` in the
 * caller — there is no degraded path: the budget was requested explicitly.
 */

// The search spends at most this many encodes — the first at the requested
// quality plus at most six bisection steps — so the worst-case runtime and
// the `timeoutMs` budget stay deterministic. Below the floor quality the
// artifacts are accepted as the best-effort result.
const MAX_ENCODE_ATTEMPTS = 7;
const MIN_SEARCH_QUALITY = 0.1;

/**
 * Quality binary-search under a byte budget: re-encodes the SAME canvas
 * (the raster is never rebuilt) and measures the FINAL bytes of every
 * attempt (EXIF injection included). The first encode runs at the requested
 * quality and is returned untouched when it fits; otherwise the search
 * bisects `[MIN_SEARCH_QUALITY, requestedQuality]`, keeping the
 * highest-quality encode that fits. When nothing fits, the smallest encode
 * produced is returned — the budget is a target, not a guarantee. An aborted
 * signal is checked between attempts.
 */
export async function searchQuality(
  encodeRaster: (q: number) => Promise<Blob>,
  withFinalExif: (blob: Blob) => Promise<Blob>,
  requestedQuality: number,
  maxBytes: number,
  throwIfAborted: (signal?: AbortSignal) => void,
  signal?: AbortSignal
): Promise<Blob> {
  const attempt = async (q: number): Promise<Blob> => withFinalExif(await encodeRaster(q));
  const first = await attempt(requestedQuality);
  if (first.size <= maxBytes) return first;
  let smallest = first;
  let best: Blob | null = null;
  let lo = MIN_SEARCH_QUALITY;
  let hi = requestedQuality; // known to miss the budget
  let attempts = 1;
  while (attempts < MAX_ENCODE_ATTEMPTS && hi - lo > 1e-3) {
    throwIfAborted(signal);
    const mid = (lo + hi) / 2;
    const blob = await attempt(mid);
    attempts++;
    if (blob.size < smallest.size) smallest = blob;
    if (blob.size <= maxBytes) {
      best = blob; // fits — search for a higher quality above mid
      lo = mid;
    } else {
      hi = mid;
    }
  }
  throwIfAborted(signal);
  return best ?? smallest;
}
