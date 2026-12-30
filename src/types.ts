export interface DecodedImage {
  width: number;
  height: number;
  /**
   * RGBA pixel data, interleaved, row-major, 4 bytes per pixel. Always a
   * plain `ArrayBuffer` owned by the returned array — never a WASM-heap
   * view — so it stays valid after `LibheifDecoder.free()` and passes
   * directly to `new ImageData(...)` / `putImageData`, including the
   * `ImageData` overload that requires `Uint8ClampedArray<ArrayBuffer>`
   * under TS >= 5.7.
   */
  data: Uint8ClampedArray;

  /**
   * Raw EXIF block copied from the source file, normalized to the JPEG APP1
   * payload form: `"Exif\0\0"` followed by the TIFF structure. Present
   * whenever the file carries an Exif item — including files where libheif
   * already applied `irot`/`imir` (reported independently of
   * {@link DecodedImage.orientation}). `convertHeic` re-injects it into
   * JPEG (APP1) and PNG (`eXIf`) output when `preserveExif: true`;
   * raw-decode consumers can attach it to their own encoder output (e.g.
   * `sharp`'s `.withMetadata({ exif })`). Owned by the returned object,
   * never a WASM-heap view.
   */
  exif?: Uint8Array;

  /**
   * EXIF orientation of the **stored** pixels (1–8, EXIF tag 274 semantics;
   * 1 = upright). Absent or 1 means no rotation is pending. libheif applies
   * `irot`/`imir` container transforms at decode — for those files this is
   * 1 and the pixels are upright. A value > 1 means the orientation comes
   * only from the Exif item: `convertHeic` applies it automatically unless
   * `applyOrientation: false`; raw `decode()` consumers get stored pixels
   * and must apply it themselves. Decoders that do not report orientation
   * may omit this field.
   */
  orientation?: number;
}

/** libheif's depth-representation encoding, mapped to stable strings. */
export type DepthRepresentation =
  | 'uniform-inverse-z'
  | 'uniform-disparity'
  | 'uniform-z'
  | 'nonuniform-disparity';

/**
 * Apple `apdi`/`depthData` XMP fields attached to the depth auxiliary item.
 * Every field is optional and parsed fail-safe: absent, malformed, or
 * out-of-range values are omitted, never thrown.
 */
export interface DepthScale {
  /** Stored pixel format, e.g. `"L008"` (8-bit luminance). */
  storedFormat?: string;
  /** Native disparity/depth format, e.g. `"hdis"` (half-float disparity). */
  nativeFormat?: string;
  /** Stored integer minimum (usually 0). */
  intMinValue?: number;
  /** Stored integer maximum (usually 255 for 8-bit). */
  intMaxValue?: number;
  /** Value represented by `intMinValue`. */
  floatMinValue?: number;
  /** Value represented by `intMaxValue`. */
  floatMaxValue?: number;
  /** `depthData:Accuracy` (e.g. `"relative"` or `"absolute"`). */
  accuracy?: string;
  /** `depthData:Quality` (e.g. `"high"`). */
  quality?: string;
  /** `depthData:Filtered` boolean. */
  filtered?: boolean;
}

/**
 * The decoded depth/disparity auxiliary image of a HEIC container, returned
 * by `decodeHeicDepth()`.
 *
 * `data` holds the raw stored samples copied out of the WASM heap (`8`-bit →
 * `Uint8Array`, `16`-bit → `Uint16Array`, row-major with stride padding
 * stripped). The decoder does not interpret them: the `apdi` XMP scale
 * (`scale.floatMinValue`/`floatMaxValue` map `intMinValue`/`intMaxValue` onto
 * disparity) and libheif's `representation`/`dMin`/`dMax` describe the
 * mapping. Depth maps are usually far smaller than the primary image
 * (iPhone Portrait maps are ~576×768).
 */
export interface DecodedDepth {
  width: number;
  height: number;
  /** Storage bits per sample: 8 (`Uint8Array`) or 16 (`Uint16Array`). */
  bitDepth: 8 | 16;
  /** Raw stored samples, row-major, stride padding stripped. */
  data: Uint8Array | Uint16Array;
  /** libheif depth representation info, when the container carries it. */
  representation?: DepthRepresentation;
  /** Minimum disparity/depth value from the representation info. */
  dMin?: number;
  /** Maximum disparity/depth value from the representation info. */
  dMax?: number;
  /** Near depth bound from the representation info, when declared. */
  zNear?: number;
  /** Far depth bound from the representation info, when declared. */
  zFar?: number;
  /** Parsed XMP scale/metadata attached to the depth item (fail-safe). */
  scale?: DepthScale;
  /**
   * Simulated f-number the photo was edited with on the phone
   * (`depthBlurEffect:SimulatedAperture`, roughly 1.4–16). Absent on files
   * that do not record it (newer iPhone capture pipelines may omit it) or
   * when the XMP value is malformed/out of range.
   */
  simulatedAperture?: number;
}

/**
 * Decoded monochrome auxiliary matte returned by `decodeHeicMatte()` (such as
 * Apple's portrait effects matte `urn:com:apple:photo:2018:aux:portraiteffectsmatte`
 * or semantic segmentation mattes for hair, skin, teeth, glasses, and sky).
 *
 * Apple mattes use `1.0` (white) for the foreground/selected region and `0.0`
 * (black) for the background.
 */
export interface DecodedMatte {
  width: number;
  height: number;
  /** Storage bits per sample: 8 (`Uint8Array`) or 16 (`Uint16Array`). */
  bitDepth: 8 | 16;
  /** Raw stored samples, row-major, stride padding stripped. */
  data: Uint8Array | Uint16Array;
  /** Auxiliary type URI matched in the container's `auxC` property. */
  auxType: string;
}

/**
 * Decoder contract used by {@link ConvertOptions.decoder} /
 * {@link ConvertManyOptions.decoder} and implemented by `LibheifDecoder`.
 *
 * Lifecycle rules followed by the library (implementations may rely on them):
 * - `initialize()` is called before every `decode()`; repeated/concurrent
 *   calls must be cheap (e.g. memoize the load promise).
 * - `decode()` is awaited before the library calls `free()`; the returned
 *   `DecodedImage` must therefore not reference decoder-owned memory that
 *   `free()` releases (copy pixels out, as `LibheifDecoder` does).
 * - `free()` is called at most once per conversion. Decoders **injected**
 *   via options are never freed by the library — the caller owns their
 *   lifetime.
 *
 * Concurrency: with `convertMany`, a single injected decoder is shared by
 * all concurrent conversions, so `decode()` must be safe to call concurrently
 * on one instance (no shared mutable state across in-flight decodes).
 */
export interface IHeicDecoder {
  /** Initializes the decoder (e.g. loading the WebAssembly module). */
  initialize(): Promise<void>;

  /**
   * Decodes HEIC binary data into raw RGBA pixel data; `onProgress`
   * receives the progress percentage.
   */
  decode(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedImage>;

  /**
   * Optional depth-channel decode: returns the container's depth auxiliary
   * map, or `null` when it has none. Implemented by `LibheifDecoder`;
   * injected decoder implementations may omit it (the `portrait` conversion
   * option and `decodeHeicDepth` reject such decoders with `invalid_input`).
   */
  decodeDepth?(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedDepth | null>;

  /**
   * Optional auxiliary matte decode (e.g. Apple's portrait effects matte or
   * semantic segmentation mattes). Returns `null` when the container carries
   * no matching matte. Implemented by `LibheifDecoder`.
   */
  decodeMatte?(
    data: Uint8Array,
    auxType?: string,
    onProgress?: (percent: number) => void
  ): Promise<DecodedMatte | null>;

  /** Cleans up allocated resources. Idempotent: safe to call multiple times. */
  free(): void;
}

export type ImageFormat = 'jpeg' | 'jpg' | 'png' | 'svg' | 'webp' | 'avif';

/**
 * Formats accepted by {@link ConvertOptions.to} (case-insensitive).
 * `'jpg'` is an alias of `'jpeg'`. `'avif'` requires an environment whose
 * canvas can encode AVIF (Chromium/Firefox today); elsewhere it rejects with
 * `format_unsupported`.
 */
export const SUPPORTED_FORMATS: readonly ImageFormat[] = [
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp',
  'avif',
];

/** Default encoding quality used when `quality` is not provided. */
export const DEFAULT_QUALITY = 0.92;

/**
 * Accepted input for every convert entry point. `ArrayBufferView` is a
 * declared (tested) surface: `DataView` and non-Uint8 typed arrays are read
 * as raw bytes via byteOffset/byteLength, SharedArrayBuffer-backed views
 * included. Cross-realm Blob-likes (anything exposing `arrayBuffer()`, e.g.
 * a Blob from another frame) are accepted at runtime even though
 * `instanceof Blob` cannot see them.
 */
export type HeicInput = Blob | ArrayBuffer | ArrayBufferView;

/**
 * How {@link convertHeic} returns the converted image.
 * - `'blob'` — a `Blob` (the default; browser-native, works everywhere)
 * - `'dataUrl'` — a `data:image/...;base64,…` string (previews, `<img src>`)
 * - `'arrayBuffer'` — raw bytes (uploads, WebCodecs, Node-friendly transfer)
 */
export type OutputShape = 'blob' | 'dataUrl' | 'arrayBuffer';

/** Resolved return type of `convertHeic`/`convertMany` for an output shape. */
export type ConvertResult<S extends OutputShape> = S extends 'dataUrl'
  ? string
  : S extends 'arrayBuffer'
    ? ArrayBuffer
    : Blob;

/** Crop rectangle in **post-orientation display pixels** (top-left origin). */
export interface CropOptions {
  /** Left edge of the crop box. @default 0 */
  x?: number;
  /** Top edge of the crop box. @default 0 */
  y?: number;
  /** Crop width in pixels. Must be a positive integer and fit inside the image. */
  width: number;
  /** Crop height in pixels. Must be a positive integer and fit inside the image. */
  height: number;
}

/** Per-item outcome when `continueOnError: true`. */
export type ConvertItemResult<T = Blob> =
  | { index: number; ok: true; result: T }
  | { index: number; ok: false; error: Error };

export interface ResizeOptions {
  /**
   * Maximum width in pixels; downscaled to fit while preserving the aspect
   * ratio. Images smaller than the bound are never upscaled.
   */
  maxWidth?: number;

  /**
   * Maximum height in pixels; downscaled to fit while preserving the aspect
   * ratio. Images smaller than the bound are never upscaled.
   */
  maxHeight?: number;

  /**
   * Uniform scale factor for both dimensions (e.g. 0.5 halves the image).
   * Takes precedence over `maxWidth`/`maxHeight` when set.
   */
  scale?: number;
}

/**
 * EXIF tag rewrites for {@link ConvertOptions.exif}. Every field is optional;
 * an edit applies only when the tag already exists in an editable TIFF type
 * and the new value fits its fixed-size field — otherwise it is skipped
 * silently (metadata loss never fails a conversion). Numeric RATIONAL fields
 * (`fNumber`, `focalLength`, and numeric `exposureTime`) are written with
 * 1e-4 precision (`num = round(value * 10000)`, `den = 10000`).
 */
export interface ExifEdits {
  /** Aperture f-number (e.g. `2.8`), written to `FNumber` (tag 33437). */
  fNumber?: number;
  /**
   * Shutter time in seconds as a finite positive number (or `'1/120'`-style
   * fraction string), written to `ExposureTime` (tag 33434).
   */
  exposureTime?: number | string;
  /** ISO speed as a positive integer, written to `ISOSpeedRatings` (tag 34855). */
  iso?: number;
  /** Focal length in millimetres, written to `FocalLength` (tag 37386). */
  focalLength?: number;
  /** ASCII timestamp written to `DateTimeOriginal` (tag 36867). */
  dateTimeOriginal?: string;
  /** ASCII lens description written to `LensModel` (tag 42036). */
  lensModel?: string;
  /** ASCII camera make written to `Make` in IFD0 (tag 271). */
  make?: string;
  /** ASCII camera model written to `Model` in IFD0 (tag 272). */
  model?: string;
}

/** EXIF rewrite/strip request for {@link ConvertOptions.exif}. */
export interface ExifEditOptions {
  /**
   * Rewrite existing tags. Best-effort: an edit applies only when the tag
   * exists with an editable type and the value fits; otherwise it is skipped
   * (never an error). ASCII values must fit the tag's declared field size
   * (`count - 1` bytes, NUL-terminated); tags are never created or resized.
   */
  set?: ExifEdits;
  /**
   * Privacy strip targets. `'gps'` zeroes the GPS IFD, the external data it
   * references, and the IFD0 GPSInfo pointer; `'serial'` zeroes the standard
   * EXIF 2.3 ASCII identifier tags (CameraOwnerName, BodySerialNumber,
   * LensSerialNumber, ImageUniqueID) while keeping their entries. A
   * malformed or overlapping structure is skipped, never partially zeroed.
   */
  strip?: Array<'gps' | 'serial'>;
}

/** Blur kernel style for Portrait depth rendering. */
export type PortraitBokeh = 'pyramid' | 'disc';

/**
 * Portrait-effect options for {@link ConvertOptions.portrait}.
 *
 * `aperture` is a simulated f-number in `[1.4, 16]`. Smaller values add more
 * depth-driven background blur; `16` returns the stored raster unchanged. The
 * stored primary of an iPhone Portrait HEIC already contains the default
 * portrait blur, so this option only **adds** blur relative to that image
 * unless {@link PortraitOptions.source} provides the unblurred original.
 */
export interface PortraitOptions {
  /** Simulated f-number in `[1.4, 16]`; smaller = more added blur. */
  aperture: number;
  /**
   * Optional normalized nearness focus plane in `[0, 1]` (`0` = far,
   * `1` = near). Defaults to the 90th-percentile nearness heuristic. On a
   * baked Portrait HEIC without {@link PortraitOptions.source}, shifting focus
   * only keeps that plane untouched while blurring other depths.
   */
  focus?: number;
  /**
   * Optional unblurred original image (e.g. `IMG_XXXX.HEIC`) supplying the
   * sharp primary pixels while the main `input` supplies the depth map and
   * optional portrait matte. Enables bidirectional blur from sharp (`f/16`)
   * to shallow (`f/1.4`). Should match the framing and orientation of `input`.
   */
  source?: HeicInput;
  /**
   * Bokeh renderer style: `'pyramid'` (default, fast pure-JS premultiplied-alpha
   * pyramid) or `'disc'` (WebGL Vogel-disc bokeh shader with depth-aware bleed
   * suppression, falling back to `'pyramid'` when WebGL is unavailable).
   * @default 'pyramid'
   */
  bokeh?: PortraitBokeh;
}

export interface ConvertOptions extends ResizeOptions {
  /**
   * Target format; must be one of {@link SUPPORTED_FORMATS}. An unknown
   * value is rejected up front, before the input is decoded.
   * @default 'jpeg'
   */
  to?: ImageFormat;

  /**
   * Quality between 0.0 and 1.0 (inclusive). Applies to `'jpeg'`, `'jpg'`,
   * `'webp'` and `'avif'` but is validated for every format: an out-of-range
   * value (e.g. `90` from a 0-100 scale) throws regardless of `to`.
   * @default 0.92
   */
  quality?: number;

  /**
   * Target size of the encoded output, in bytes — an upload-cap gate. The
   * library searches encoder quality downward (floor `0.1`, at most 7 encode
   * attempts in total) and returns the highest-quality encode that fits;
   * when even the floor misses the budget, the smallest encode produced is
   * returned without throwing — the budget is a target, not a guarantee.
   * Measured on the encoded image AFTER EXIF injection, so
   * `preserveExif: true` counts the injected block against the cap; with
   * `output: 'dataUrl'`, base64 inflates the bytes by ~33%. Lossy targets
   * only: combining with `to: 'png'` or `'svg'` throws `invalid_format`
   * (canvas PNG encoding ignores quality; SVG wraps the raster at its
   * lossless size). A non-positive, non-integer, or non-finite value throws
   * `invalid_max_bytes`. In the worker APIs `timeoutMs` covers the whole
   * search — one per-call deadline including queue wait, decode, and every
   * encode attempt.
   */
  maxBytes?: number;

  /**
   * Canvas color space for the render stage: `'srgb'` (default) or
   * `'display-p3'`. `'display-p3'` requests a P3-tagged 2D context via the
   * context-creation settings; engines that ignore the request silently
   * yield an sRGB context (no probe, no error — a JPEG from an sRGB context
   * is still a valid JPEG, just narrower gamut). The option tags the
   * canvas/encode path wider; it does NOT color-convert decoded sRGB pixel
   * values, and whether the encoder embeds a P3 ICC profile is engine-
   * dependent (a `toBlob` output may be untagged P3 — consumers may need
   * external tagging). Recommended for P3-tagged sources; verify per engine.
   * Every canvas of one conversion is created with the same requested space.
   * Any value outside the union rejects up front with `invalid_input`.
   * @default 'srgb'
   */
  colorSpace?: 'srgb' | 'display-p3';

  /**
   * CSS color (e.g. `'#000'`, `'white'`, `'rgb(10 20 30)'`) the raster is
   * composited over before encode — useful for formats that drop alpha
   * (JPEG/WebP/AVIF) or for intentional matte effects. The color is parsed
   * on a throwaway canvas BEFORE any decode work: an unparsable value
   * rejects with `invalid_input` without booting the decoder. Works for
   * every target format; with `applyOrientation`/`crop`/`resize` the fill
   * covers the post-transform target geometry.
   */
  background?: string;

  /**
   * Optional depth-driven Portrait blur (browser-only; requires a HEIC with a
   * depth auxiliary map such as an iPhone Portrait capture). Applies additional
   * blur to the decoded primary according to the depth/disparity map before
   * orientation/crop/resize/encoding; rejects `no_depth` when the file has no
   * depth channel. Pins the libheif decoder (native-first is bypassed) and
   * requires an injected decoder implementing `decodeDepth`. See
   * {@link PortraitOptions} for the f-stop semantics and the baked-blur caveat.
   */
  portrait?: PortraitOptions;

  /**
   * Custom decoder to inject; a default `LibheifDecoder` is used otherwise.
   * The library never calls `free()` on an injected decoder.
   */
  decoder?: IHeicDecoder;

  /**
   * Progress callback receiving percentages normalized and clamped to
   * 0–100; the final 100% is emitted only when the conversion succeeds. A
   * callback that throws rejects the conversion with
   * `progress_callback_failed`.
   */
  onProgress?: (percent: number) => void;

  /**
   * Rotate/flip the output to match the source's EXIF orientation, applied
   * as a canvas transform during rendering; `irot`/`imir` container
   * transforms are already applied by the decoder and never stacked on top.
   * `false` keeps the exact stored-pixel geometry. A non-boolean value is
   * rejected up front with `invalid_input`.
   * @default true
   */
  applyOrientation?: boolean;

  /**
   * Representation of the converted image. See {@link OutputShape}.
   * @default 'blob'
   */
  output?: OutputShape;

  /**
   * Cancels the conversion at stage boundaries (input read, decoder init,
   * before/after decode, before encode). `convertHeicInWorker` aborts
   * immediately by terminating the worker; the synchronous WASM decode
   * itself cannot be preempted mid-call. An aborted signal rejects with
   * code `aborted`.
   */
  signal?: AbortSignal;

  /**
   * Crop rectangle in post-orientation display pixels (the geometry the
   * image will be displayed in). Applied before resize: `scale`/`maxWidth`/
   * `maxHeight` then downscale the cropped region. Out-of-bounds crops
   * reject with `invalid_crop`.
   */
  crop?: CropOptions;

  /**
   * Copy the source HEIC's EXIF block into JPEG (APP1) and PNG (`eXIf`
   * chunk) output so converted files keep camera metadata (orientation, GPS,
   * timestamps). `'safe'` additionally strips GPS coordinates and the
   * standard EXIF owner/serial/unique-id identifiers before injection —
   * privacy-first preservation. Plain `true` **preserves private data** like
   * GPS — set it deliberately. Ignored for `webp`/`svg` output.
   * @default false
   */
  preserveExif?: boolean | 'safe';

  /**
   * Rewrite or strip EXIF tags in the preserved block before it is injected
   * into JPEG/PNG output. Requires a truthy `preserveExif` (`true` or
   * `'safe'`; otherwise `invalid_input`) and an EXIF-carrying target format —
   * `jpeg`/`jpg` or `png` (otherwise `invalid_format`), both checked up
   * front before decode. Edits are best-effort at runtime: inapplicable tags
   * are skipped silently. `'safe'` composes with `strip` as the union of the
   * preset (`['gps', 'serial']`) and the explicit list. See
   * {@link ExifEditOptions} for the strip contract.
   */
  exif?: ExifEditOptions;

  /**
   * Decode with the platform's native HEIC stack (`createImageBitmap` on
   * Safari/iOS, Edge, Windows) instead of the bundled libheif WASM decoder,
   * skipping its ~300 KB payload. Hosts without native HEIC support fall
   * back to libheif on the same conversion; the refusal is cached per realm.
   * Ignored (libheif used) with an injected `decoder`, any truthy
   * `preserveExif` (incl. `'safe'`), or `applyOrientation: false`. Native
   * output is upright and progress fires only at completion (tile progress
   * is a libheif feature).
   *
   * Native-first is the DEFAULT posture: an absent value behaves as
   * `'auto'` — try the platform decoder, fall back to libheif on any
   * failure. On Safari/iOS (the HEIC-originating segment) that skips the
   * entire WASM payload and decodes ~4× faster; on engines without a native
   * HEIC decoder every conversion pays one failed `createImageBitmap`
   * attempt before the libheif fallback — a decode-class refusal never marks
   * the realm, so one bad upload cannot cost the page native speed. An
   * explicit `false` pins libheif (no native attempt at all). Any value
   * outside `true`/`false`/`'auto'` rejects with `invalid_input`.
   * @default 'auto' (absent behaves as `'auto'`)
   */
  nativeDecode?: boolean | 'auto';
}

export interface ConvertManyOptions extends Omit<ConvertOptions, 'onProgress'> {
  /**
   * Maximum number of conversions running concurrently.
   * @default 4
   */
  concurrency?: number;

  /**
   * Progress callback receiving the 0-based item index and its percentage
   * (normalized to 0–100) during decoding.
   */
  onProgress?: (index: number, percent: number) => void;

  /**
   * Custom decoder to inject; the same instance is shared by all concurrent
   * conversions, so it must be safe for concurrent `decode()` calls (see
   * {@link IHeicDecoder}). A fresh default `LibheifDecoder` is created per
   * item otherwise.
   */
  decoder?: IHeicDecoder;

  /**
   * Resolve with `ConvertItemResult[]` in input order instead of rejecting
   * the whole batch on the first failure; all items run to completion.
   * Up-front option validation failures still reject normally (a typo is a
   * caller bug, not an item failure).
   * @default false
   */
  continueOnError?: boolean;

  /**
   * Reuse one library-owned `LibheifDecoder` per concurrent runner across
   * items instead of creating (and WASM-initializing) a fresh instance per
   * item — amortizes the module load in large batches while preserving the
   * exclusive-use invariant (an instance is only ever held by one runner,
   * never decodes concurrently). Ignored when `decoder` is injected.
   *
   * Precedence with `nativeDecode` (single source: `batchPoolEligible`):
   * the batch pools whenever the native strategy is NOT explicitly selected
   * and eligible — default options (absent `nativeDecode`) plus
   * `reuseDecoders: true` use the pooled libheif path (no failed native
   * attempt per item); an explicit `nativeDecode: true | 'auto'` on an
   * eligible policy goes native and skips the pool; pinning options
   * (truthy `preserveExif`, `applyOrientation: false`) pool regardless.
   * @default false
   */
  reuseDecoders?: boolean;
}

/**
 * Options for `decodeHeic` — the raw-decode entry point. Deliberately
 * minimal: it produces pixels, not encoded images, so there is no
 * format/quality/resize surface. libheif-only in v1 — the platform-native
 * strategy is a `convertHeic` concern (native-first by default there) and
 * does not apply to raw decode.
 */
export interface DecodeOptions {
  /**
   * Custom decoder to use instead of a fresh `LibheifDecoder`. The library
   * never calls `free()` on an injected decoder — same lifecycle contract as
   * `ConvertOptions.decoder`.
   */
  decoder?: IHeicDecoder;

  /**
   * Progress callback; same contract as `ConvertOptions.onProgress`:
   * percentages clamped to 0–100, the final 100% emitted only when the
   * decode succeeds, a throwing callback surfaced as
   * `progress_callback_failed`.
   */
  onProgress?: (percent: number) => void;

  /**
   * Cooperative cancellation at stage boundaries (input read, decoder init,
   * before/after decode); the synchronous WASM decode itself cannot be
   * preempted mid-call. An aborted signal rejects with code `aborted`.
   */
  signal?: AbortSignal;
}

/** Options for `decodeHeicMatte`. */
export interface DecodeMatteOptions extends DecodeOptions {
  /**
   * Auxiliary image type URI to decode. Defaults to Apple's portrait effects
   * matte (`urn:com:apple:photo:2018:aux:portraiteffectsmatte`).
   */
  auxType?: string;
}

/**
 * Options for `decodeHeicAll` — the multi-image raw-decode entry point.
 * Deliberately minimal, like {@link DecodeOptions}, and with one structural
 * difference: no `decoder` injection. The multi-image surface belongs to
 * `LibheifDecoder` (the public `IHeicDecoder` contract stays single-image),
 * so this entry point always runs the bundled WASM decoder.
 */
export interface DecodeAllOptions {
  /**
   * Progress callback; one monotonic 0–100 percentage across the whole
   * container — each image's internal events (0–100 within image i) are
   * mapped into its `[i, i+1)/count` band before reaching the callback.
   * Otherwise the same contract as `ConvertOptions.onProgress`: clamped,
   * the final 100% withheld until success, a throwing callback surfaced as
   * `progress_callback_failed`.
   */
  onProgress?: (percent: number) => void;

  /**
   * Cooperative cancellation, honored at IMAGE BOUNDARIES: checked before
   * the first image and after each inter-image yield, so an aborted call
   * stops launching further images instead of burning the whole container.
   * A single image's WASM decode still cannot be preempted mid-call. An
   * aborted signal rejects with code `aborted`.
   */
  signal?: AbortSignal;
}

/**
 * The unpacked contents of a `.livp` Live Photo archive, returned by
 * `heicFromLivp`. In-memory only — no filesystem, no zip-slip surface.
 */
export interface LivePhotoParts {
  /**
   * The still image: the first `.heic`/`.heif` entry in central-directory
   * order. Required — an archive without one rejects with `invalid_livp`.
   * Validate the bytes with `isHeic` (or decode them); entry names alone are
   * not a content guarantee.
   */
  heic: Uint8Array;
  /**
   * The video: the first `.mov`/`.mp4` entry in central-directory order, or
   * `null` when the archive carries none.
   */
  mov: Uint8Array | null;
  /**
   * Apple ContentIdentifier, read ONLY from the extracted `.mov`'s
   * QuickTime metadata key `com.apple.quicktime.content.identifier` (the
   * still-image MakerNote ContentIdentifier is deliberately not read —
   * maker-note parsing is out of scope). Absent when the MOV lacks the key,
   * its metadata is malformed, or no MOV was extracted. Pairs a still with
   * its video across AirDrop/email re-exports that rename the files.
   */
  contentIdentifier?: string;
}
