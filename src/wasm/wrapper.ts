import type {
  IHeicDecoder,
  DecodedImage,
  DecodedDepth,
  DecodedMatte,
  DepthRepresentation,
} from '../types';
import { parseDepthXmp } from '../depth-xmp';
import { Messages } from '../messages/core';
import { clampPercent, progressCallbackError } from '../progress';
import { HeicConverterError } from '../errors';
import { clearFaulted, markFaulted } from './fault';
// Single source of truth for the glue surface — see the d.ts header; a local
// duplicate of these interfaces drifted from `main.cpp` once already.
import type {
  HeicDecoderModule,
  HeicDecoderModuleOptions,
} from './wrapper/heic-decoder.js';

export interface LibheifDecoderOptions {
  /**
   * Custom WASM file locator, for serving the binary from a custom route or CDN.
   */
  locateFile?: (path: string, prefix: string) => string;

  /**
   * Raw WASM binary, used instead of fetching the file. Accepts an
   * `ArrayBuffer` or any `ArrayBufferView` (e.g. a Node.js `Buffer` from
   * `fs.readFileSync`).
   */
  wasmBinary?: ArrayBuffer | ArrayBufferView;

  /**
   * Advanced: extra properties merged into the Emscripten module argument
   * object (e.g. `instantiateWasm` for streaming compilation). Prefer
   * `locateFile`/`wasmBinary` for the common cases; keys must not collide
   * with them.
   */
  moduleOverrides?: Record<string, unknown>;
}

// JS-visible header of the C++ DecodeResult (build-wasm/wrapper/main.cpp):
// nine 4-byte little-endian fields at fixed offsets, static_asserted there;
// read through a DataView over the live heap after each decode.
const RESULT_HEADER_BYTES = 36;
const RESULT_WIDTH = 0; // Int32; 0 => error, read `ERROR`/`ERROR_LEN`
const RESULT_HEIGHT = 4; // Int32
const RESULT_ORIENTATION = 8; // Int32, 1..8 as parsed
const RESULT_PLANE = 12; // Uint32 heap address of RGBA rows
const RESULT_STRIDE = 16; // Uint32 row pitch in bytes
const RESULT_EXIF = 20; // Uint32 heap address of "Exif\0\0"+TIFF, or 0
const RESULT_EXIF_LEN = 24; // Uint32
const RESULT_ERROR = 28; // Uint32 heap address of utf8 detail, or 0
const RESULT_ERROR_LEN = 32; // Uint32

// JS-visible header of the C++ DepthResult (build-wasm/wrapper/main.cpp): 80
// bytes, static_asserted there (width/height/bit_depth/representation as
// Int32; flags/plane/stride/xmp/xmp_len/error/error_len as Uint32; doubles
// d_min/d_max/z_near/z_far at 48/56/64/72). width === 0 with error_len === 0
// means the container has no depth channel.
const DEPTH_HEADER_BYTES = 80;
const DEPTH_FLAG_Z_NEAR = 1;
const DEPTH_FLAG_Z_FAR = 2;
const DEPTH_FLAG_D_MIN = 4;
const DEPTH_FLAG_D_MAX = 8;
const DEPTH_WIDTH = 0;
const DEPTH_HEIGHT = 4;
const DEPTH_BIT_DEPTH = 8;
const DEPTH_REPRESENTATION = 12;
const DEPTH_FLAGS = 16;
const DEPTH_PLANE = 20;
const DEPTH_STRIDE = 24;
const DEPTH_XMP = 28;
const DEPTH_XMP_LEN = 32;
const DEPTH_ERROR = 36;
const DEPTH_ERROR_LEN = 40;
const DEPTH_D_MIN = 48;
const DEPTH_D_MAX = 56;
const DEPTH_Z_NEAR = 64;
const DEPTH_Z_FAR = 72;

// JS-visible header of the C++ MatteResult (build-wasm/wrapper/main.cpp): 36
// bytes, static_asserted there (width/height/bit_depth Int32; plane/stride/
// aux_type/aux_type_len/error/error_len Uint32).
const MATTE_HEADER_BYTES = 36;
const MATTE_WIDTH = 0;
const MATTE_HEIGHT = 4;
const MATTE_BIT_DEPTH = 8;
const MATTE_PLANE = 12;
const MATTE_STRIDE = 16;
const MATTE_AUX_TYPE = 20;
const MATTE_AUX_TYPE_LEN = 24;
const MATTE_ERROR = 28;
const MATTE_ERROR_LEN = 32;

// Aggregate payload budget for `decodeAll()`'s returned array: the WASM-side
// result is released per image, but the JS-side array retains every image's
// pixels, and `count` is attacker-controlled up to libheif's max_items bound
// (1000). 1 GiB = 4× the single-image RGBA cap (64 MP × 4 B = 256 MB), so
// the worst-case retained payload stays around a gigabyte; a container that
// exceeds it rejects the whole call with `decode_failed` before the next
// copy is paid for.
export const MAX_DECODE_ALL_PAYLOAD_BYTES = 1024 * 1024 * 1024;

// libheif builds some error strings from raw container bytes (fourccs, mime
// types, item names), so the detail returned by `decode()` is untrusted input
// headed for `error.message` — and from there to log lines and, in the demo,
// the page. Strip control characters and clamp before it gets there.
// Matching control characters *is* the point: this is the strip step for
// untrusted decoder text, not a parser that might happen to meet one.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

function sanitizeDecoderDetail(detail: string): string {
  const cleaned = detail.replace(CONTROL_CHARS, ' ').trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

// Copies one packed plane out of the live heap, repacking when the row stride
// exceeds the row bytes. Shared by the monochrome readers and RGBA `readResult`.
function copyStridedPlane(
  heap: Uint8Array,
  planePtr: number,
  rowBytes: number,
  height: number,
  stride: number
): Uint8Array {
  const storage = new Uint8Array(rowBytes * height);
  if (stride === rowBytes) {
    storage.set(heap.subarray(planePtr, planePtr + rowBytes * height));
  } else {
    for (let y = 0; y < height; y++) {
      storage.set(heap.subarray(planePtr + y * stride, planePtr + y * stride + rowBytes), y * rowBytes);
    }
  }
  return storage;
}

// One monochrome result protocol (depth/matte): the header layout is described
// per channel, while the header walk, error/detail branch, bit-depth bounds
// check, stride-aware plane copy and 16-bit wrap exist once here.
interface MonoResultLayout {
  headerBytes: number;
  width: number;
  height: number;
  bitDepth: number;
  plane: number;
  stride: number;
  error: number;
  errorLen: number;
  failedWithDetail: (detail: string, dataByteLength: number) => string;
  invalidHeader: (
    width: number,
    height: number,
    bitDepth: number,
    dataByteLength: number
  ) => string;
}

const DEPTH_RESULT_LAYOUT: MonoResultLayout = {
  headerBytes: DEPTH_HEADER_BYTES,
  width: DEPTH_WIDTH,
  height: DEPTH_HEIGHT,
  bitDepth: DEPTH_BIT_DEPTH,
  plane: DEPTH_PLANE,
  stride: DEPTH_STRIDE,
  error: DEPTH_ERROR,
  errorLen: DEPTH_ERROR_LEN,
  failedWithDetail: Messages.DepthDecodeFailedWithDetail,
  invalidHeader: Messages.DepthDecodeHeaderInvalid
};

const MATTE_RESULT_LAYOUT: MonoResultLayout = {
  headerBytes: MATTE_HEADER_BYTES,
  width: MATTE_WIDTH,
  height: MATTE_HEIGHT,
  bitDepth: MATTE_BIT_DEPTH,
  plane: MATTE_PLANE,
  stride: MATTE_STRIDE,
  error: MATTE_ERROR,
  errorLen: MATTE_ERROR_LEN,
  failedWithDetail: Messages.MatteDecodeFailedWithDetail,
  invalidHeader: Messages.MatteDecodeHeaderInvalid
};

interface MonochromeResult {
  heap: Uint8Array;
  header: DataView;
  width: number;
  height: number;
  bitDepth: 8 | 16;
  data: Uint8Array | Uint16Array;
}

function readMonochromeResult(
  module: HeicDecoderModule,
  resultPtr: number,
  dataByteLength: number,
  layout: MonoResultLayout
): MonochromeResult | null {
  const heap = module.HEAPU8;
  const header = new DataView(heap.buffer, resultPtr, layout.headerBytes);
  const width = header.getInt32(layout.width, true);
  if (width === 0) {
    const errorPtr = header.getUint32(layout.error, true);
    const errorLen = header.getUint32(layout.errorLen, true);
    if (errorPtr === 0 || errorLen === 0) {
      return null;
    }
    const detail = new TextDecoder().decode(heap.subarray(errorPtr, errorPtr + errorLen));
    // errorPtr/errorLen are both non-zero here, so the decoded detail is
    // non-empty: the no-detail tail is the no-channel marker above, matching
    // the C++ `make_*_error` encoding.
    throw new HeicConverterError(
      'decode_failed',
      layout.failedWithDetail(sanitizeDecoderDetail(detail), dataByteLength)
    );
  }
  const height = header.getInt32(layout.height, true);
  const bitDepth = header.getInt32(layout.bitDepth, true);
  if (height <= 0 || (bitDepth !== 8 && bitDepth !== 16)) {
    throw new HeicConverterError(
      'decode_failed',
      layout.invalidHeader(width, height, bitDepth, dataByteLength)
    );
  }
  const plane = header.getUint32(layout.plane, true);
  const stride = header.getUint32(layout.stride, true);
  const bytesPerSample = bitDepth / 8;
  const rowBytes = width * bytesPerSample;
  const storage = copyStridedPlane(heap, plane, rowBytes, height, stride);
  const data =
    bitDepth === 16
      ? new Uint16Array(storage.buffer, storage.byteOffset, width * height)
      : storage;
  return { heap, header, width, height, bitDepth: bitDepth as 8 | 16, data };
}

// Yields a macrotask so `decodeAll()`'s loop lets the event loop breathe
// between images: progress events paint and input drains mid-container.
// MessageChannel's port round-trip is a macrotask that is NOT subject to
// background-tab timer throttling — `setTimeout(0)` clamps to ~1 s per yield
// when the tab is backgrounded, catastrophically slowing large containers.
// Environments without MessageChannel degrade to a microtask: the loop still
// progresses, just not paintably.
function yieldToEventLoop(): Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = (): void => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(0);
  });
}

// Host progress containment shared by the single-call and multi-image loops:
// installs the C++ slot for ONE synchronous task, clamps percentages, records
// the first host throw and nulls the slot (so remaining C++ events stop),
// disables later arms, and restores the previous slot in finally so a
// re-entrant decode keeps its own callback wired. A boolean sentinel keeps
// `throw undefined` a real throw.
interface ProgressTracker {
  run<T>(emit: ((percent: number) => void) | undefined, task: () => T): T;
  hasError(): boolean;
  error(): unknown;
}

function createProgressTracker(module: HeicDecoderModule): ProgressTracker {
  let errorSeen = false;
  let error: unknown;
  return {
    run<T>(emit: ((percent: number) => void) | undefined, task: () => T): T {
      const slot =
        emit && !errorSeen
          ? (percent: number): void => {
              try {
                emit(clampPercent(percent));
              } catch (caught) {
                errorSeen = true;
                error = caught;
                module.__progressCb = null;
              }
            }
          : null;
      const previousProgressCb = module.__progressCb ?? null;
      module.__progressCb = slot;
      try {
        return task();
      } finally {
        module.__progressCb = previousProgressCb;
      }
    },
    hasError: (): boolean => errorSeen,
    error: (): unknown => error
  };
}

export class LibheifDecoder implements IHeicDecoder {
  private options?: LibheifDecoderOptions;
  private module: HeicDecoderModule | null = null;
  // Memoized module-loading promise so concurrent `initialize()`/`decode()`
  // calls on the same instance never instantiate (or mutate) the module
  // twice. Resolves null when a concurrent `free()` discarded the freshly
  // loaded module (see `initGeneration`).
  private initPromise: Promise<HeicDecoderModule | null> | null = null;
  // Generation counter for init/free races: a load that finishes after a
  // concurrent `free()` must not resurrect `module`.
  private initGeneration = 0;

  constructor(options?: LibheifDecoderOptions) {
    this.options = options;
  }

  /**
   * Initializes the WebAssembly module (the raw C-ABI decoder surface).
   * Safe to call concurrently: the module is loaded at most once per instance.
   */
  async initialize(): Promise<void> {
    if (!this.initPromise) {
      const generation = ++this.initGeneration;
      const moduleArgs: HeicDecoderModuleOptions = {};
      if (this.options?.moduleOverrides) {
        Object.assign(moduleArgs, this.options.moduleOverrides);
      }
      if (this.options?.locateFile) {
        moduleArgs.locateFile = this.options.locateFile;
      }

      // Lazy-load the glue so it is fetched on first decode, not on import.
      const promise = import('./wrapper/heic-decoder.js')
        .then(async ({ default: createHeicDecoderModule }) => {
          if (this.options?.wasmBinary) {
            // Emscripten >=4 glue dropped `Module.wasmBinary`;
            // `instantiateWasm` is the hook both generations honor. Compile
            // up front — the callback has no async failure channel, so
            // pre-compiling lets a bad binary reject `initialize()`
            // normally. The cast: TS's `BufferSource` excludes SAB-backed
            // views, which WebAssembly rejects anyway.
            const prepared = await WebAssembly.compile(
              this.options.wasmBinary as BufferSource
            );
            moduleArgs.instantiateWasm = (info, receiveInstance) =>
              receiveInstance(new WebAssembly.Instance(prepared, info));
          }
          return createHeicDecoderModule(moduleArgs);
        })
        .then((module) => {
          if (generation !== this.initGeneration) {
            // `free()` ran during the load: drop it instead of resurrecting.
            return null;
          }
          // Verify the C-ABI exports once instead of re-probing per call:
          // the pinned build always exports them, so their absence means the
          // glue/WASM pair is not from this release (tampered, or a partial
          // `dist/` upload) — a load-stage verdict, not a decode one.
          const missing = [
            typeof module._heic_decode === 'function' ? null : '_heic_decode',
            typeof module._heic_decode_depth === 'function' ? null : '_heic_decode_depth',
            typeof module._heic_decode_matte === 'function' ? null : '_heic_decode_matte',
            typeof module._heic_image_count === 'function' ? null : '_heic_image_count',
            typeof module._heic_decode_at === 'function' ? null : '_heic_decode_at',
            typeof module._heic_result_free === 'function' ? null : '_heic_result_free',
            typeof module._heic_depth_result_free === 'function'
              ? null
              : '_heic_depth_result_free',
            typeof module._heic_matte_result_free === 'function'
              ? null
              : '_heic_matte_result_free',
            typeof module._malloc === 'function' ? null : '_malloc',
            typeof module._free === 'function' ? null : '_free',
            module.HEAPU8 instanceof Uint8Array ? null : 'HEAPU8',
          ].filter((name): name is string => name !== null);
          if (missing.length > 0) {
            throw new HeicConverterError(
              'decoder_init_failed',
              Messages.GlueApiMissing(missing.join(', '))
            );
          }
          this.module = module;
          return module;
        })
        .catch((error) => {
          // Allow a failed load to retry — but never clobber a newer init.
          if (this.initPromise === promise) {
            this.initPromise = null;
          }
          throw error;
        });
      this.initPromise = promise;
    }

    await this.initPromise;
  }

  /**
   * Decodes HEIC binary data into raw RGBA pixel data.
   * @param onProgress Optional progress callback; receives percentages
   * normalized and clamped to 0-100.
   */
  async decode(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedImage> {
    return this.runNativeDecode(
      data,
      onProgress,
      'heic_decode',
      (module, inputPtr, len) => module._heic_decode(inputPtr, len),
      (module, resultPtr) => module._heic_result_free(resultPtr),
      (module, resultPtr, len) => this.readResult(module, resultPtr, len)
    );
  }

  /**
   * Decodes the primary image's depth auxiliary channel into an owned
   * `DecodedDepth`, or `null` when the container has no depth channel.
   * Progress/cancellation boundaries and cleanup mirror `decode()`: the
   * result is released exactly once after copying, and a trap faults the
   * instance through the same typed-error path.
   */
  async decodeDepth(
    data: Uint8Array,
    onProgress?: (percent: number) => void
  ): Promise<DecodedDepth | null> {
    return this.runNativeDecode(
      data,
      onProgress,
      'heic_decode_depth',
      (module, inputPtr, len) => module._heic_decode_depth(inputPtr, len),
      (module, resultPtr) => module._heic_depth_result_free(resultPtr),
      (module, resultPtr, len) => this.readDepthResult(module, resultPtr, len)
    );
  }

  /**
   * Decodes a named auxiliary monochrome matte (defaults to Apple's portrait
   * effects matte URI) into an owned `DecodedMatte`, or `null` when absent.
   */
  async decodeMatte(
    data: Uint8Array,
    auxType?: string,
    onProgress?: (percent: number) => void
  ): Promise<DecodedMatte | null> {
    const typeBytes = auxType ? new TextEncoder().encode(auxType) : null;
    return this.runNativeDecode(
      data,
      onProgress,
      'heic_decode_matte',
      (module, inputPtr, len) => {
        let typePtr = 0;
        try {
          if (typeBytes && typeBytes.byteLength > 0) {
            typePtr = module._malloc(typeBytes.byteLength);
            if (typePtr === 0) {
              throw new HeicConverterError(
                'decode_failed',
                Messages.DecodeInputAllocFailed(typeBytes.byteLength)
              );
            }
            module.HEAPU8.set(typeBytes, typePtr);
          }
          return module._heic_decode_matte(
            inputPtr,
            len,
            typePtr,
            typeBytes ? typeBytes.byteLength : 0
          );
        } finally {
          if (typePtr !== 0) {
            try {
              module._free(typePtr);
            } catch {
              // The module faulted; runNativeDecode's catch retires it.
            }
          }
        }
      },
      (module, resultPtr) => module._heic_matte_result_free(resultPtr),
      (module, resultPtr, len) => this.readMatteResult(module, resultPtr, len)
    );
  }

  // Shared single-call C-ABI protocol: module readiness, progress-throw
  // containment and save/restore, null-result fault, typed error wrapping,
  // guarded cleanup in the faulted-arena order, and post-success progress
  // errors. `decode()` and `decodeDepth()` differ only in the export names,
  // release function, and result reader.
  private async runNativeDecode<T>(
    data: Uint8Array,
    onProgress: ((percent: number) => void) | undefined,
    callName: string,
    invoke: (module: HeicDecoderModule, inputPtr: number, len: number) => number,
    release: (module: HeicDecoderModule, resultPtr: number) => void,
    read: (module: HeicDecoderModule, resultPtr: number, dataLen: number) => T
  ): Promise<T> {
    if (!this.module) {
      await this.initialize();
    }
    const module = this.module;
    if (!module) {
      // A concurrent `free()` (or a raced initialization) dropped the module.
      throw new HeicConverterError('decode_failed', Messages.DecoderFreedDuringDecode);
    }

    // Contain host progress throws before the C++ boundary via the shared
    // tracker (clamped percentages, first throw wins, slot dies on throw; a
    // re-entrant decode() gets its own callback through install/restore).
    const progress = createProgressTracker(module);

    let decoded: T;
    let inputPtr = 0;
    let resultPtr = 0;
    try {
      const uploaded = this.uploadInput(module, data);
      inputPtr = uploaded.inputPtr;

      resultPtr = progress.run(onProgress, () =>
        invoke(module, inputPtr, uploaded.input.byteLength)
      );

      if (resultPtr === 0) {
        // C++ returns 0 only when even the result allocation failed — a
        // broken module, same class as a trap. TypeError (not a
        // `HeicConverterError`) so the fault path below takes it.
        throw new TypeError(`${callName} returned a null result`);
      }
      decoded = read(module, resultPtr, data.byteLength);
    } catch (error) {
      throw this.typedDecodeFailure(error, data.byteLength);
    } finally {
      // Release the library's resources. On a faulted module these calls can
      // trap again — the module is being discarded, so cleanup failure must
      // never replace the typed error in flight.
      try {
        if (resultPtr !== 0) {
          release(module, resultPtr);
        }
        if (inputPtr !== 0) {
          module._free(inputPtr);
        }
      } catch {
        // The module faulted; typedDecodeFailure above already retired it.
      }
    }

    if (progress.hasError()) {
      // Decode succeeded but the host callback threw — report it with cause.
      throw progressCallbackError(progress.error());
    }
    return decoded;
  }

  // Reads one DepthResult header + payload into an owned `DecodedDepth` (or
  // null for the no-depth success result), parsing the attached XMP with the
  // bounded fail-safe helper.
  private readDepthResult(
    module: HeicDecoderModule,
    resultPtr: number,
    dataByteLength: number
  ): DecodedDepth | null {
    const core = readMonochromeResult(module, resultPtr, dataByteLength, DEPTH_RESULT_LAYOUT);
    if (core === null) {
      return null;
    }
    const { heap, header, width, height, bitDepth, data } = core;
    const decoded: DecodedDepth = { width, height, bitDepth, data };

    const rep = header.getInt32(DEPTH_REPRESENTATION, true);
    const representations: readonly (DepthRepresentation | undefined)[] = [
      'uniform-inverse-z',
      'uniform-disparity',
      'uniform-z',
      'nonuniform-disparity',
    ];
    const representation = rep >= 0 && rep <= 3 ? representations[rep] : undefined;
    if (representation !== undefined) decoded.representation = representation;
    const flags = header.getUint32(DEPTH_FLAGS, true);
    if ((flags & DEPTH_FLAG_Z_NEAR) !== 0) decoded.zNear = header.getFloat64(DEPTH_Z_NEAR, true);
    if ((flags & DEPTH_FLAG_Z_FAR) !== 0) decoded.zFar = header.getFloat64(DEPTH_Z_FAR, true);
    if ((flags & DEPTH_FLAG_D_MIN) !== 0) decoded.dMin = header.getFloat64(DEPTH_D_MIN, true);
    if ((flags & DEPTH_FLAG_D_MAX) !== 0) decoded.dMax = header.getFloat64(DEPTH_D_MAX, true);

    const xmpPtr = header.getUint32(DEPTH_XMP, true);
    const xmpLen = header.getUint32(DEPTH_XMP_LEN, true);
    if (xmpPtr !== 0 && xmpLen > 0) {
      const parsed = parseDepthXmp(heap.slice(xmpPtr, xmpPtr + xmpLen));
      if (parsed.scale !== undefined) decoded.scale = parsed.scale;
      if (parsed.simulatedAperture !== undefined) {
        decoded.simulatedAperture = parsed.simulatedAperture;
      }
    }
    return decoded;
  }

  // Reads one MatteResult header + monochrome payload into an owned
  // `DecodedMatte`, or null when no matching auxiliary matte was present.
  private readMatteResult(
    module: HeicDecoderModule,
    resultPtr: number,
    dataByteLength: number
  ): DecodedMatte | null {
    const core = readMonochromeResult(module, resultPtr, dataByteLength, MATTE_RESULT_LAYOUT);
    if (core === null) {
      return null;
    }
    const { heap, header, width, height, bitDepth, data } = core;
    const auxTypePtr = header.getUint32(MATTE_AUX_TYPE, true);
    const auxTypeLen = header.getUint32(MATTE_AUX_TYPE_LEN, true);
    const auxType =
      auxTypePtr !== 0 && auxTypeLen > 0
        ? new TextDecoder().decode(heap.subarray(auxTypePtr, auxTypePtr + auxTypeLen))
        : '';
    return { width, height, bitDepth, data, auxType };
  }

  // Reads one DecodeResult header + payload into an owned `DecodedImage`.
  // Shared by `decode()` and `decodeAll()` so the header contract, the
  // sanitize rule, and the error mapping exist once. The caller has verified
  // `resultPtr !== 0` and owns the release lifecycle; re-reading `HEAPU8`
  // here is deliberate — `ALLOW_MEMORY_GROWTH` may have replaced the heap
  // during the decode that produced the result.
  private readResult(
    module: HeicDecoderModule,
    resultPtr: number,
    dataByteLength: number
  ): DecodedImage {
    const heap = module.HEAPU8;
    const header = new DataView(heap.buffer, resultPtr, RESULT_HEADER_BYTES);
    const width = header.getInt32(RESULT_WIDTH, true);
    if (width === 0) {
      const errorPtr = header.getUint32(RESULT_ERROR, true);
      const errorLen = header.getUint32(RESULT_ERROR_LEN, true);
      const detail =
        errorPtr !== 0
          ? new TextDecoder().decode(heap.subarray(errorPtr, errorPtr + errorLen))
          : '';
      throw new HeicConverterError(
        'decode_failed',
        detail
          ? Messages.DecodeFailedWithDetail(sanitizeDecoderDetail(detail), dataByteLength)
          : Messages.DecodeFailed(dataByteLength)
      );
    }
    const height = header.getInt32(RESULT_HEIGHT, true);
    // C++ enforces the dimension caps before returning a success header;
    // only the EXIF orientation range is re-validated before exposure.
    // Outside 1-8 is identity, and only a genuinely pending rotation sets
    // the field (backwards-compatible result shape).
    const rawOrientation = header.getInt32(RESULT_ORIENTATION, true);
    const orientation = rawOrientation >= 1 && rawOrientation <= 8 ? rawOrientation : 1;
    const plane = header.getUint32(RESULT_PLANE, true);
    const stride = header.getUint32(RESULT_STRIDE, true);

    // The plane dies with `heic_result_free`, so `DecodedImage.data` is
    // always an owned copy — one bulk copy for tightly packed rows,
    // stride-aware row copies otherwise (the copy budget the old C++ side
    // paid before handing JS an array).
    const rowBytes = width * 4;
    const copy = copyStridedPlane(heap, plane, rowBytes, height, stride);
    const pixels = new Uint8ClampedArray(copy.buffer, copy.byteOffset, copy.length);
    const decoded: DecodedImage = { width, height, data: pixels };
    if (orientation > 1) {
      decoded.orientation = orientation;
    }
    // Same ownership rule as `data`: copy out before releasing the
    // result. Require the 6-byte "Exif\0\0" marker plus a minimal TIFF
    // header to be useful.
    const exifPtr = header.getUint32(RESULT_EXIF, true);
    const exifLen = header.getUint32(RESULT_EXIF_LEN, true);
    if (exifPtr !== 0 && exifLen >= 14) {
      decoded.exif = heap.slice(exifPtr, exifPtr + exifLen);
    }
    return decoded;
  }

  /**
   * Decodes every top-level image of one container, primary first.
   * Thumbnails, grid tiles, and aux sources are excluded (libheif's
   * enumeration). That matches `getHeicInfo`'s `imageCount` on standard
   * containers, but exotic ones can diverge: libheif additionally enumerates
   * item types this build cannot decode (`jpeg`, `j2k1`, `vvc1`, error items
   * such as `unci`) and omits hidden items, while the JS walker counts only
   * its format whitelist and ignores the hidden flag. The multi-image surface
   * lives here and only here: the public `IHeicDecoder` contract stays
   * single-image, so injected decoders are unaffected.
   *
   * Progress: each image's 0–100 events are mapped into the global
   * `[i, i+1)/count` band before reaching `onProgress` — one callback, one
   * monotonic percentage across the container. A host throw is contained
   * exactly as in `decode()` (recorded, never rethrown into the C++
   * boundary) — and once thrown, the remaining images install no callback at
   * all, so "the remaining events stop" holds container-wide (a boolean
   * sentinel, not a value test: `throw undefined` is still a throw).
   *
   * Cancellation: `signal` is honored at IMAGE BOUNDARIES — checked before
   * the first image and after each inter-image yield — so an aborted call
   * stops launching further images instead of burning the whole container
   * and discarding it. A single image's WASM decode still cannot be
   * preempted mid-call.
   *
   * Memory: each image's WASM-side result is released before the next decode
   * begins, but the returned array retains every image's pixels. The
   * cumulative payload (pixels + EXIF bytes) is capped at
   * {@link MAX_DECODE_ALL_PAYLOAD_BYTES}; exceeding it rejects the whole call
   * with `decode_failed` before the next copy is paid for.
   *
   * Scheduling: each image's WASM decode is synchronous, but between images
   * the loop yields a macrotask ({@link yieldToEventLoop}) so progress
   * events can paint and input can drain.
   */
  async decodeAll(
    data: Uint8Array,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal
  ): Promise<DecodedImage[]> {
    // Cancellation first: a guaranteed-aborted call must not pay for the
    // WASM module load — every other entry point lets `aborted` win over
    // init-stage errors. The post-load check below is NOT a duplicate: it
    // covers the abort that lands DURING the load (the slow window — glue
    // fetch + instantiate — where users actually cancel).
    if (signal?.aborted) {
      throw new HeicConverterError('aborted', Messages.Aborted);
    }
    if (!this.module) {
      await this.initialize();
    }
    const module = this.module;
    if (!module) {
      // A concurrent `free()` (or a raced initialization) dropped the module.
      throw new HeicConverterError('decode_failed', Messages.DecoderFreedDuringDecode);
    }
    if (signal?.aborted) {
      throw new HeicConverterError('aborted', Messages.Aborted);
    }

    let inputPtr = 0;
    try {
      const uploaded = this.uploadInput(module, data);
      inputPtr = uploaded.inputPtr;

      // One uploaded input serves the whole loop; the enumeration bound is
      // libheif's max_items security limit (1000 by default in 1.23.7).
      const count = module._heic_image_count(inputPtr, uploaded.input.byteLength);
      if (count < 0) {
        // The int32 ABI carries no detail channel: route the same bytes
        // through the single-image decode purely to surface libheif's own
        // (sanitized) parse detail — the failure path pays one extra parse,
        // success paths are unaffected. An unexpected success falls through to
        // the generic enumeration message.
        const detailPtr = module._heic_decode(inputPtr, uploaded.input.byteLength);
        if (detailPtr !== 0) {
          try {
            // Throws DecodeFailedWithDetail on a failure result — exactly the
            // message `decode()` would produce for these bytes.
            this.readResult(module, detailPtr, data.byteLength);
          } finally {
            try {
              module._heic_result_free(detailPtr);
            } catch {
              // The module faulted; the generic throw below still retypes it.
            }
          }
        }
        throw new HeicConverterError(
          'decode_failed',
          Messages.DecodeCountFailed(uploaded.input.byteLength)
        );
      }

      // The shared tracker carries the boolean sentinel (`throw undefined`
      // still trips), clamps percentages and stops arming callbacks once the
      // host throws. After a host throw `progress.run()` builds no slot for
      // every later image, so the callback is never re-armed container-wide.
      const progress = createProgressTracker(module);
      const hostProgress = onProgress;
      const results: DecodedImage[] = [];
      let payloadBytes = 0;
      for (let index = 0; index < count; index++) {
        // Breathe between images: a macrotask yield lets progress paint and
        // input drain without background-tab timer throttling. The boundary
        // is also where cancellation lands — an aborted call stops launching
        // further images instead of burning the whole container.
        if (index > 0) {
          await yieldToEventLoop();
          if (signal?.aborted) {
            throw new HeicConverterError('aborted', Messages.Aborted);
          }
        }
        // Image i's 0-100 maps into the global [i, i+1)/count band; the slot
        // is installed and consumed within ONE synchronous task per image.
        const resultPtr = progress.run(
          hostProgress
            ? (percent) => hostProgress((index * 100 + percent) / count)
            : undefined,
          () => module._heic_decode_at(inputPtr, uploaded.input.byteLength, index)
        );
        if (resultPtr === 0) {
          // C++ returns 0 only when even the result allocation failed — a
          // broken module, same class as a trap. TypeError (not a
          // `HeicConverterError`) so the fault path below takes it.
          throw new TypeError('heic_decode_at returned a null result');
        }
        // The budget peek and the payload copy share one try: an unexpected
        // JS-level failure (e.g. a DataView RangeError on a short heap) is
        // wrapped with the position like a typed decode error, never leaks
        // raw, and the guarded release still runs.
        try {
          // Peek the declared dimensions BEFORE paying for the pixel copy:
          // the aggregate payload budget must reject a container before
          // allocating the next image, not after. Re-read the heap view —
          // the decode may have grown it.
          const heap = module.HEAPU8;
          const header = new DataView(heap.buffer, resultPtr, RESULT_HEADER_BYTES);
          const declaredWidth = header.getInt32(RESULT_WIDTH, true);
          const declaredHeight = header.getInt32(RESULT_HEIGHT, true);
          if (declaredWidth > 0 && declaredHeight > 0) {
            const declaredExif = header.getUint32(RESULT_EXIF_LEN, true);
            payloadBytes += declaredWidth * declaredHeight * 4 + declaredExif;
            if (payloadBytes > MAX_DECODE_ALL_PAYLOAD_BYTES) {
              throw new HeicConverterError(
                'decode_failed',
                Messages.DecodeAllPayloadExceeded(
                  payloadBytes,
                  MAX_DECODE_ALL_PAYLOAD_BYTES,
                  index + 1
                )
              );
            }
          }
          // Name the position: a bare per-image failure on a collection of up
          // to 1000 items is undiagnosable without it.
          results.push(this.readResult(module, resultPtr, data.byteLength));
        } catch (error) {
          throw new HeicConverterError(
            'decode_failed',
            Messages.DecodeImageFailed(
              index + 1,
              count,
              error instanceof HeicConverterError ? error.message : String(error)
            ),
            { cause: error }
          );
        } finally {
          // Each image's result is released before the next decode begins, so
          // the WASM-side peak stays one image's worth. On a faulted module
          // these calls can trap again — cleanup failure must never replace
          // the typed error in flight.
          try {
            module._heic_result_free(resultPtr);
          } catch {
            // The module faulted; the loop's catch retypes it.
          }
        }
      }

      if (progress.hasError()) {
        // Every image decoded but the host callback threw — report it with cause.
        throw progressCallbackError(progress.error());
      }
      return results;
    } catch (error) {
      throw this.typedDecodeFailure(error, data.byteLength);
    } finally {
      if (inputPtr !== 0) {
        try {
          module._free(inputPtr);
        } catch {
          // The module faulted; typedDecodeFailure above already retired it.
        }
      }
    }
  }

  // Uploads the input to the WASM heap and returns the pointer plus the view
  // that was uploaded. Heap-backed input would overlap the `_malloc` slot
  // `HEAPU8.set` writes into — copy it out first. (Caller-reachable via a
  // leaked module ref.) Shared by `decode()` and `decodeAll()` so the guard
  // and the zero-check exist once.
  private uploadInput(
    module: HeicDecoderModule,
    data: Uint8Array
  ): { input: Uint8Array; inputPtr: number } {
    const input = data.buffer === module.HEAPU8.buffer ? new Uint8Array(data) : data;
    const inputPtr = module._malloc(input.byteLength);
    if (inputPtr === 0) {
      throw new HeicConverterError(
        'decode_failed',
        Messages.DecodeInputAllocFailed(input.byteLength)
      );
    }
    module.HEAPU8.set(input, inputPtr);
    return { input, inputPtr };
  }

  // The typed-error contract both decode surfaces share: a decoder fault (bad
  // heap write, OOM, unreachable) traps as a raw WebAssembly.RuntimeError and
  // leaves emmalloc's arena unusable; the documented contract is a typed
  // error, and the instance must never be leased to the next caller.
  private typedDecodeFailure(error: unknown, bytes: number): HeicConverterError {
    if (error instanceof HeicConverterError) {
      return error;
    }
    markFaulted(this);
    return new HeicConverterError('decode_failed', Messages.DecodeFaulted(bytes), {
      cause: error
    });
  }

  /**
   * Cleans up the WebAssembly decoder resources. Idempotent. After `free()`,
   * the next `initialize()` — or `decode()` directly, which re-initializes
   * transparently — loads a fresh module. Safe during an in-flight
   * `initialize()`: a load completing after `free()` discards itself instead
   * of resurrecting state.
   */
  free(): void {
    // Invalidate any in-flight initialization so it cannot resurrect state.
    this.initGeneration += 1;
    this.module = null;
    clearFaulted(this); // a fresh module means a fresh heap
    this.initPromise = null;
  }
}
