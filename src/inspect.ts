/**
 * Magic-byte HEIC detection and the header-peek entry point.
 *
 * Split by budget: the brand verdict (`isHeic`) and the throw/peek decision
 * are eager — a few hundred bytes that every consumer may call before paying
 * anything — while the container walker (`./inspect-walker`, fetched on the
 * first `getHeicInfo` call) does the ISO-BMFF parse. Neither side ever
 * touches the WASM decoder: the peek exists to answer before the decoder
 * boots. Reported dimensions are the coded `ispe` extents of the primary
 * item — an upper bound on `convertHeic` output display dimensions modulo
 * the orientation axis swap: clean-aperture crops and grid composition can
 * only shrink or rearrange them, never grow.
 *
 * Fail-safe posture: a HEIC-branded but malformed container yields `null`
 * rather than throwing; only a definitive non-HEIC brand verdict throws
 * `invalid_input`.
 */
import { HeicConverterError } from './errors';
import { resolveInputBytes } from './input';
import { Messages } from './messages/core';
import type { HeicInput } from './types';

// Brand verdict vocabulary, pinned by test/unit/inspect.test.ts. AVIF brands
// disqualify because AVIF containers also list `mif1` (the generic HEIF
// brand), so a HEIF-only check would call an AVIF file a HEIC.
const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'heim',
  'heis',
  'heit',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
  'miaf',
]);
const AVIF_BRANDS = new Set(['avif', 'avis']);

/** Depth-channel summary reported by {@link HeicInfo.depth}. */
export interface HeicDepthSummary {
  /** Coded width of the depth auxiliary item (`ispe`). */
  width: number;
  /** Coded height of the depth auxiliary item (`ispe`). */
  height: number;
  /** First channel's `pixi` bit depth, when declared (usually 8). */
  bitDepth?: number;
  /** `apdi:FloatMinValue` from the depth item's XMP, when present. */
  floatMinValue?: number;
  /** `apdi:FloatMaxValue` from the depth item's XMP, when present. */
  floatMaxValue?: number;
  /** `depthBlurEffect:SimulatedAperture` (f/0.5–64), when recorded. */
  simulatedAperture?: number;
  /** `depthData:Accuracy` (e.g. `"relative"`), when present. */
  accuracy?: string;
}

/** What {@link getHeicInfo} reports about a HEIC/HEIF container. */
export interface HeicInfo {
  /**
   * Coded width (the primary item's `ispe` extent). Together with
   * {@link HeicInfo.height} this is an UPPER BOUND on the display dimensions
   * `convertHeic` produces, modulo the orientation axis swap: clean-aperture
   * crops and grid composition can only shrink or rearrange these values.
   */
  width: number;
  /** Coded height — see {@link HeicInfo.width}. */
  height: number;
  /**
   * EXIF tag 274 (2–8; 1 and absent both mean upright), reported ONLY when no
   * `irot`/`imir` appears in the container — the same suppression policy as
   * {@link DecodedImage.orientation}, so the two agree by construction.
   */
  orientation?: number;
  /**
   * True when an `irot` or `imir` fourcc appears anywhere in the container
   * (presence semantics matching the decoder's own whole-container scan; an
   * identity rotation counts). When true, {@link HeicInfo.orientation} is
   * withheld — worst case "not rotated", never "double-rotated".
   */
  hasTransform: boolean;
  /**
   * Top-level image items: `iinf` entries in an image format (`hvc1`/`avc1`/
   * `av01`/`grid`) minus items referenced as `dimg` tiles by another image
   * item (a `tmap` gain map deriving from the photo does not exclude it),
   * minus `auxl` auxiliary sources (gain maps, masks — the referencing
   * side), minus `thmb` thumbnails (the referencing side). A single-photo
   * HEIC reports 1 even when the container holds dozens of tiles and aux
   * items.
   */
  imageCount: number;
  /**
   * True when the container declares an Apple gain-map item (`iinf` type
   * `tmap` — the UDR marker on iPhone 17 Pro Max and later). Informational
   * only: libheif 1.23.7's C API exposes no gain-map surface, so
   * `convertHeic` renders the base layer — a valid SDR image whose HDR
   * highlights are not tone-mapped.
   */
  hasGainMap: boolean;
  /**
   * True when an auxiliary item with a depth `auxC` type
   * (`urn:mpeg:hevc:2015:auxid:2` or MIAF depth) is linked to the primary
   * image via `auxl`. iPhone Portrait photos carry this disparity map; its
   * pixels are accessible through `decodeHeicDepth()`.
   */
  hasDepth: boolean;
  /**
   * Structural + metadata summary of the depth auxiliary item, present when
   * {@link HeicInfo.hasDepth} is true and the item's `ispe` is readable and
   * non-zero (zero/missing `ispe` still reports `hasDepth: true` with `depth`
   * undefined). XMP-derived fields are optional and fail-safe (malformed XMP
   * omits them, never fails the peek).
   */
  depth?: HeicDepthSummary;
  /**
   * Apple auxiliary matte URIs linked to the primary image via `auxl` (e.g.
   * `urn:com:apple:photo:2018:aux:portraiteffectsmatte` or semantic mattes),
   * omitted when none are present. Pixels are accessible via `decodeHeicMatte()`.
   */
  matteTypes?: string[];
  /**
   * Shooting-metadata summary read from the Exif item during the same
   * whole-buffer signature scan that produces {@link HeicInfo.orientation} —
   * O(n) over the input like the transform scan, not a header-only parse.
   * Absent when the container carries no Exif item or the TIFF is unparsable:
   * the peek never throws for content, it just reports less.
   */
  exif?: HeicExifSummary;
  /** The `ftyp` major brand four-character string (e.g. `heic`). */
  brand: string;
}

/**
 * The fields {@link HeicInfo.exif} reports, read from IFD0 (Make/Model, the
 * GPSInfo pointer) and the Exif sub-IFD (shooting parameters). Every field
 * except {@link HeicExifSummary.hasGps} is optional: an absent tag, an
 * unreadable value, or a zero-denominator RATIONAL simply omits it.
 */
export interface HeicExifSummary {
  /** FNumber (33437) as a float, e.g. 2.8. */
  fNumber?: number;
  /** ISOSpeedRatings (34855), SHORT or LONG. */
  iso?: number;
  /** FocalLength (37386) in millimetres, as a float. */
  focalLength?: number;
  /** DateTimeOriginal (36867), NUL-trimmed. */
  dateTimeOriginal?: string;
  /** LensModel (42036), NUL-trimmed. */
  lensModel?: string;
  /** Make (271) from IFD0, NUL-trimmed. */
  make?: string;
  /** Model (272) from IFD0, NUL-trimmed. */
  model?: string;
  /**
   * True when IFD0 carries a GPSInfo pointer (tag 34853) that is non-zero,
   * ≥ 8, in bounds, and points at a readable IFD table. False when the tag
   * is absent or the pointer was zeroed by a `preserveExif: 'safe'` /
   * `strip: ['gps']` conversion — a stripped file peeks `hasGps: false`.
   */
  hasGps: boolean;
}

interface Ftyp {
  major: string;
  brands: string[];
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function fourcc(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

function parseFtyp(b: Uint8Array): Ftyp | null {
  if (b.length < 12) return null;
  if (fourcc(b, 4) !== 'ftyp') return null;
  let size = u32(b, 0);
  if (size === 0) size = b.length; // ISO: a zero size runs to the end of the scope
  if (size < 12) return null; // includes the largesize marker — no real ftyp uses one
  // A truncated file still yields a verdict from its visible brands.
  const end = Math.min(size, b.length);
  const brands: string[] = [];
  for (let o = 12; o + 4 <= end; o += 4) brands.push(fourcc(b, o));
  return { major: fourcc(b, 8), brands };
}

function heicVerdict(ftyp: Ftyp): boolean {
  const all = [ftyp.major, ...ftyp.brands];
  if (all.some((brand) => AVIF_BRANDS.has(brand))) return false;
  return all.some((brand) => HEIF_BRANDS.has(brand));
}

/**
 * Magic-byte verdict: does `input` carry a HEIC/HEIF `ftyp`? Extension and
 * MIME type are never consulted — a renamed `.jpg` that is really HEIC is a
 * HEIC, and Windows frequently reports no MIME type for one at all.
 *
 * Never throws for container content — bytes that do not yield a parseable
 * HEIF `ftyp` are simply `false` (a truncated file whose major brand is still
 * visible reports `true`: it is a HEIC, just incomplete); throws the library's
 * `invalid_input` only for an unsupported input TYPE, matching
 * `convertHeic`'s accepted forms (Blob incl. File, ArrayBuffer,
 * ArrayBufferView).
 */
export async function isHeic(input: HeicInput): Promise<boolean> {
  const bytes = await resolveInputBytes(input);
  const ftyp = parseFtyp(bytes);
  return ftyp !== null && heicVerdict(ftyp);
}

/**
 * Container peek: coded dimensions, orientation policy, transform presence,
 * top-level image count, gain-map presence, the Exif metadata summary
 * ({@link HeicInfo.exif}), and brand — read from the container without
 * booting the WASM decoder. The orientation/transform/summary facts come
 * from one whole-buffer `Exif\0\0` + fourcc signature scan (O(n) over the
 * input, like the transform scan — not a header-only parse). The first call
 * lazy-loads the small `dist/inspect-walker-*.mjs` chunk (deploy `dist/` as
 * a whole); every later call is pure JavaScript over the bytes already in
 * memory. This is the recommended pre-decode gate for large uploads: admit
 * or refuse before paying decoder-boot cost, and compare against the
 * decoder's own caps before allocating.
 *
 * Throws `invalid_input` when the input is definitively not HEIC (the
 * {@link isHeic} brand verdict, or an unsupported input type); throws
 * `inspect_load_failed` when the walker chunk itself cannot be fetched;
 * returns `null` — never throws — when the container is HEIC-branded but
 * malformed or structurally unreadable.
 */
export async function getHeicInfo(input: HeicInput): Promise<HeicInfo | null> {
  const bytes = await resolveInputBytes(input);
  const ftyp = parseFtyp(bytes);
  if (ftyp === null || !heicVerdict(ftyp)) {
    throw new HeicConverterError('invalid_input', Messages.NotHeicInput(ftyp?.major ?? 'none'));
  }
  let peekContainer: (bytes: Uint8Array, brand: string) => HeicInfo | null;
  try {
    ({ peekContainer } = await import('./inspect-walker'));
  } catch (cause) {
    throw new HeicConverterError('inspect_load_failed', Messages.InspectLoadFailed(String(cause)), {
      cause,
    });
  }
  return peekContainer(bytes, ftyp.major);
}
