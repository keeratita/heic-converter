/**
 * Pure EXIF conversion plan: resolves the edit spec (explicit edits plus the
 * `'safe'` strip preset) and decides whether the conversion pre-pass must run
 * and whether a strip failure must withhold injection.
 *
 * Shared predicates live in `./exif-rules`; the lazy TIFF editing machinery
 * lives in `render/exif.ts` and no messages are thrown here.
 */
import { formatCarriesExif, preservesExif } from './exif-rules';
import type { ExifEditOptions, ExifEdits } from './types';

/** Strip targets recognised by {@link ExifEditSpec.strip}. */
export type ExifStripTarget = 'gps' | 'serial';

/** Edit request accepted by `editExifBlock`; both fields may be omitted. */
export interface ExifEditSpec {
  set?: ExifEdits;
  strip?: ExifStripTarget[];
}

/** Resolved edit request: both fields are concrete after resolution. */
export interface ResolvedExifEditSpec {
  set: ExifEdits;
  strip: ExifStripTarget[];
}

/**
 * Merges the user's `exif` option with the `'safe'` preserveExif preset into
 * one edit spec. The strip list is the union of the preset and explicit
 * targets; `set` is passed through. Pure: the input options are never mutated.
 */
export function resolveExifEdits(options: {
  exif?: ExifEditOptions;
  preserveExif?: boolean | 'safe';
}): ResolvedExifEditSpec {
  const set = options.exif?.set ?? {};
  const strip = new Set<ExifStripTarget>();
  if (options.preserveExif === 'safe') {
    strip.add('gps');
    strip.add('serial');
  }
  for (const target of options.exif?.strip ?? []) {
    strip.add(target);
  }
  return { set, strip: [...strip] };
}

/** Context needed to decide whether the conversion pre-pass runs. */
export interface ExifPlanContext {
  /** Normalized target format (`to ?? 'jpeg'`). */
  format: string;
  /** Whether the decoded image carries an Exif block. */
  hasExif: boolean;
}

/** Resolved EXIF handling for one conversion. */
export interface ExifPolicyPlan {
  /** Truthy preserveExif: gates the render-stage injector. */
  preserve: boolean;
  /** Merged explicit edits plus the `'safe'` preset. */
  spec: ResolvedExifEditSpec;
  /** Failure to run or verify a strip must withhold injection. */
  failClosed: boolean;
  /** The conversion pre-pass must fetch the lazy exif chunk and edit the block. */
  needsPrepass: boolean;
}

/**
 * Plans the pre-pass gate: either preservation or an explicit edit request,
 * an Exif block present, and a target format that carries the block. Strip
 * requests fail closed (whether explicit or from `'safe'`).
 */
export function planExif(
  options: { preserveExif?: boolean | 'safe'; exif?: ExifEditOptions } | undefined,
  context: ExifPlanContext
): ExifPolicyPlan {
  const preserve = preservesExif(options?.preserveExif);
  const spec = resolveExifEdits(options ?? {});
  const needsPrepass =
    (preserve || options?.exif !== undefined) &&
    context.hasExif &&
    formatCarriesExif(context.format);
  return { preserve, spec, failClosed: spec.strip.length > 0, needsPrepass };
}
