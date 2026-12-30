// Hand-maintained typings for the GENERATED Emscripten glue
// (src/wasm/wrapper/heic-decoder.js). Keep in sync with the extern "C" exports
// in build-wasm/wrapper/main.cpp when the wrapper API changes — this file is
// the single description of the glue surface: `src/wasm/wrapper.ts` imports
// these types instead of re-declaring them (a private copy here went stale
// once).
//
// The surface is the raw C ABI — the build links WITHOUT --bind, so no
// embind class is exported at all. The JS protocol: upload the file with
// _malloc + HEAPU8.set, call _heic_decode, read the returned DecodeResult
// header (36 bytes: nine 4-byte little-endian fields whose layout is
// static_asserted in main.cpp — widths/height/orientation as Int32, the rest
// as Uint32), copy the plane/exif out, then release the struct exactly once
// with _heic_result_free. The depth channel has its own entry point
// (_heic_decode_depth) and 80-byte DepthResult header (width/height/bit
// depth/representation/flags/plane/stride/xmp/error + four doubles dMin,
// dMax, zNear, zFar), released with _heic_depth_result_free.
export interface HeicDecoderModule {
  /** emmalloc entry point; returns 0 when the allocation fails. */
  _malloc: (size: number) => number;
  _free: (ptr: number) => void;
  /**
   * Decodes `len` HEIC bytes at heap address `heapPtr`, placed by the caller
   * via `_malloc` + `HEAPU8.set` and valid for the duration of this
   * synchronous call. Returns a heap pointer to the C++ DecodeResult, or 0
   * when even that allocation failed — treat as a module fault. On success
   * the plane and exif bytes stay valid until `_heic_result_free`: copy them
   * out first. A decode error is NOT an exception — it comes back as
   * `width === 0` with the utf8 detail in `error`/`error_len`. Re-read
   * `module.HEAPU8` afterwards: `ALLOW_MEMORY_GROWTH` may have replaced the
   * heap during decode.
   */
  _heic_decode: (heapPtr: number, len: number) => number;
  /**
   * Number of top-level images in the file at `heapPtr` (thumbnails, grid
   * tiles, and aux sources excluded — libheif's semantics; matches the JS
   * container walker's `imageCount` on standard containers, exotic item
   * types can diverge). `-1` when the container cannot be parsed — the int32
   * ABI carries no detail channel; the JS wrapper routes the failure through
   * `_heic_decode` to surface libheif's own detail. Same input protocol as
   * `_heic_decode`: the bytes must be on the heap and stay valid for the
   * duration of this synchronous call.
   */
  _heic_image_count: (heapPtr: number, len: number) => number;
  /**
   * Decodes the image at `index` of the primary-first top-level order
   * `_heic_image_count` counts. Same result protocol as `_heic_decode`
   * (width 0 => error detail, post-call heap re-read); an out-of-range
   * index is an error result, not a fault.
   */
  _heic_decode_at: (heapPtr: number, len: number, index: number) => number;
  /**
   * Releases a DecodeResult from `_heic_decode` (image, context, exif/error
   * stores). Null-safe; call exactly once per non-zero pointer, after the
   * plane/exif copies are taken.
   */
  _heic_result_free: (resultPtr: number) => void;
  /**
   * Decodes the primary image's depth auxiliary channel (the HEIF depth
   * channel recognized by libheif: `urn:mpeg:hevc:2015:auxid:2` or the MIAF
   * depth URI + its `cdsc` XMP metadata). Same heap-upload protocol as
   * `_heic_decode`. Returns a heap pointer to the 80-byte-header DepthResult:
   * width 0 + error 0 means the container has no depth channel; width 0 +
   * non-zero error is a decode/cap failure; success carries raw monochrome
   * samples plus representation/XMP metadata. Copy plane/XMP out, then release
   * exactly once with `_heic_depth_result_free`. Re-read HEAPU8 afterwards.
   */
  _heic_decode_depth: (heapPtr: number, len: number) => number;
  /**
   * Releases a DepthResult from `_heic_decode_depth` (image, context,
   * XMP/error stores). Null-safe; call exactly once per non-zero pointer, after
   * the plane/XMP copies are taken.
   */
  _heic_depth_result_free: (resultPtr: number) => void;
  /**
   * Decodes a named auxiliary monochrome matte attached to the primary image
   * (defaults to `urn:com:apple:photo:2018:aux:portraiteffectsmatte` when
   * `auxTypeLen === 0`). Returns a heap pointer to the 36-byte-header
   * MatteResult: width 0 + error 0 means no matching matte exists; width 0 +
   * non-zero error is a decode/cap failure. Copy plane/auxType out, then
   * release exactly once with `_heic_matte_result_free`.
   */
  _heic_decode_matte: (
    heapPtr: number,
    len: number,
    auxTypePtr: number,
    auxTypeLen: number
  ) => number;
  /**
   * Releases a MatteResult from `_heic_decode_matte`. Null-safe; call exactly
   * once per non-zero pointer, after the plane/auxType copies are taken.
   */
  _heic_matte_result_free: (resultPtr: number) => void;
  /**
   * Progress slot called by the EM_JS trampoline in `main.cpp` with
   * percentages 0–100 during `_heic_decode`. Assign it and call
   * `_heic_decode` within ONE synchronous task (never across an await): the
   * single thread serializes decodes that share the module this way. The C++
   * boundary swallows anything this callback throws; the JS side must
   * contain host throws itself, to record them and stop the remaining
   * events.
   */
  __progressCb?: ((percent: number) => void) | null;
  /** Live heap view — re-read the property after anything that may grow memory. */
  HEAPU8: Uint8Array;
}

export interface HeicDecoderModuleOptions {
  locateFile?: (path: string, prefix: string) => string;
  /** Dead option in Emscripten >=4 glue — the wrapper supplies `wasmBinary` through `instantiateWasm`. */
  wasmBinary?: ArrayBuffer | ArrayBufferView;
  instantiateWasm?: (
    info: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance) => unknown
  ) => unknown;
  [key: string]: unknown;
}

declare function createHeicDecoderModule(
  options?: HeicDecoderModuleOptions
): Promise<HeicDecoderModule>;

export default createHeicDecoderModule;
