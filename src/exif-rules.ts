/**
 * Shared pure EXIF predicates — the contract validation, decode strategy and
 * the render stage all consult.
 *
 * Kept separate from `exif-policy.ts` (which plans the conversion edit
 * pre-pass) so raw-decode and worker graphs that only validate options do not
 * carry edit-plan code in their shared closure.
 */

/** Whether `preserveExif` requests preservation (either boolean `true` or `'safe'`). */
export function preservesExif(value: boolean | 'safe' | undefined): boolean {
  return value === true || value === 'safe';
}

/**
 * The single source for "which target formats carry an EXIF block": jpeg/jpg
 * (APP1) and png (`eXIf`) — webp/svg/avif ignore EXIF.
 */
export function formatCarriesExif(format: string): boolean {
  const normalized = String(format).toLowerCase();
  return normalized === 'jpeg' || normalized === 'jpg' || normalized === 'png';
}

/**
 * Whether the injected orientation tag should be normalized to 1: a pending
 * tag rotation was applied (raster is upright), or there was no pending
 * rotation to describe; `applyOrientation: false` keeps the tag verbatim.
 */
export function shouldNormalizeExifOrientation(
  orientation: number | undefined,
  applyOrientation: boolean
): boolean {
  const pendingRotation = orientation !== undefined && orientation >= 2 && orientation <= 8;
  return !pendingRotation || applyOrientation;
}
