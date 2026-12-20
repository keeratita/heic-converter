/**
 * Live Photo (`.livp`) helpers. The eager side is deliberately thin: an
 * input-type check plus the lazy-chunk fetch mapping. All ZIP/EOCD/CD
 * parsing, extraction, and the MOV metadata reader live in `src/livp-walker.ts`
 * (a lazy chunk fetched on the first call), so no ZIP parser ships to
 * consumers who never touch Live Photos — and the verdict logic exists in
 * exactly one place (no eager-verdict/lazy-walker duplication to drift).
 *
 * A `.livp` is a ZIP archive holding the still image (`.heic`/`.heif`) and
 * the short video (`.mov`/`.mp4`) of an Apple Live Photo. Both helpers work
 * in memory only — no filesystem, no zip-slip surface.
 */
import { HeicConverterError } from './errors';
import { Messages } from './messages/core';
import { resolveInputBytes } from './input';
import type { HeicInput, LivePhotoParts } from './types';

async function loadWalker(): Promise<typeof import('./livp-walker')> {
  try {
    return await import('./livp-walker');
  } catch (cause) {
    throw new HeicConverterError('livp_load_failed', Messages.LivpLoadFailed(String(cause)), {
      cause,
    });
  }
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
 * pattern) and `livp_load_failed` when the lazy walker chunk cannot be
 * fetched. ZIP64, encrypted, and multi-disk archives are out of scope and
 * report `false` rather than being misread.
 */
export async function isLivp(input: HeicInput): Promise<boolean> {
  const bytes = await resolveInputBytes(input);
  const walker = await loadWalker();
  return walker.sniffLivp(bytes);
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
 * `DecompressionStream('deflate-raw')` is unavailable, and `livp_load_failed`
 * when the lazy walker chunk cannot be fetched.
 */
export async function heicFromLivp(input: HeicInput): Promise<LivePhotoParts> {
  const bytes = await resolveInputBytes(input);
  const walker = await loadWalker();
  return walker.extractLivp(bytes);
}
