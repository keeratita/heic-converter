import { describe, it, expect, vi, beforeEach } from 'vitest';
import { LibheifDecoder, MAX_DECODE_ALL_PAYLOAD_BYTES } from '../../src/wasm/wrapper';
import { isDecoderPoisoned } from '../../src/wasm/fault';
import { HeicConverterError } from '../../src/errors';

/**
 * Mocked glue for the raw C ABI in `build-wasm/wrapper/main.cpp`.
 *
 * - Tests express decode outcomes as JS objects; the mock `_heic_decode`
 *   serializes them into a fake heap the way the C++ does — 36-byte
 *   `DecodeResult` header (nine 4-byte little-endian fields), stride-aware
 *   plane rows, exif/error payloads — so `wrapper.ts`'s DataView reads,
 *   JS-side copies, and the post-decode `HEAPU8` re-read are all tested.
 * - The struct ABI narrows what the mock can express, and that IS the
 *   contract: orientation is int32 by construction (`DataView.getInt32`)
 *   and exif is pointer+length, so non-numeric orientation values and
 *   non-byte-array exif fields are unreachable and untested. Out-of-range
 *   ints, short blocks, error strings, and null results stay under test.
 */

const INPUT_SLOT = 16; // `_malloc` always hands out this address

const mockState = vi.hoisted(() => {
  const INITIAL_HEAP = 64 * 1024;
  const RESERVE = 256; // mock-allocated payloads never touch the input slot
  const HEADER = 36;
  const INPUT = 16;

  interface Success {
    width: number;
    height: number;
    data?: Uint8Array;
    orientation?: number;
    stride?: number;
    exif?: Uint8Array;
  }

  interface DepthSuccess {
    width: number;
    height: number;
    bitDepth?: 8 | 16;
    data?: Uint8Array | Uint16Array;
    stride?: number;
    representation?: number;
    dMin?: number;
    dMax?: number;
    zNear?: number;
    zFar?: number;
    xmp?: Uint8Array;
  }

  const state = {
    heap: new Uint8Array(INITIAL_HEAP),
    cursor: RESERVE,
    lastResultPtr: 0,
    decode: vi.fn(),
    malloc: vi.fn((): number => INPUT),
    free: vi.fn(),
    heicDecode: vi.fn(),
    resultFree: vi.fn(),
    // Multi-image surface: `count` is what `_heic_image_count` reports;
    // `multi` holds the per-index outcomes `_heic_decode_at` serializes
    // (null = unconfigured, mirroring the C++ out-of-range error for any
    // index); `atProgress` fires per-image percentages before each result
    // so the wrapper's band mapping is observable.
    count: 1,
    multi: null as Array<Success | string | null | undefined> | null,
    atProgress: null as Array<number[]> | null,
    imageCount: vi.fn(),
    heicDecodeAt: vi.fn(),
    defaultHeicDecodeAt: null as unknown as (ptr: number, len: number, index: number) => number, // real mock assigned below
    depth: null as DepthSuccess | string | null,
    depthNullPtr: false,
    depthDecode: vi.fn(),
    depthResultFree: vi.fn(),
    matteDecode: vi.fn(() => 0),
    matteResultFree: vi.fn(),
    defaultDepthDecode: null as unknown as (ptr: number, len: number) => number, // real mock assigned below
    module: {} as Record<string, unknown>,
    reset: (): void => undefined,
    defaultHeicDecode: null as unknown as (ptr: number, len: number) => number, // real mock assigned below
  };

  const ensure = (bytes: number): void => {
    if (bytes <= state.heap.length) {
      return;
    }
    // `ALLOW_MEMORY_GROWTH` simulation: a NEW buffer with the old bytes kept,
    // and `module.HEAPU8` re-pointed — `wrapper.ts` MUST re-read it after decode.
    let size = state.heap.length;
    while (size < bytes) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(state.heap);
    state.heap = grown;
    state.module.HEAPU8 = grown;
  };

  const alloc = (n: number): number => {
    const at = state.cursor;
    ensure(at + n);
    state.cursor = (at + n + 3) & ~3; // keep the cursor 4-aligned for `DataView`
    return at;
  };

  const writeHeader = (f: {
    width: number;
    height: number;
    orientation: number;
    plane: number;
    stride: number;
    exif: number;
    exifLen: number;
    error: number;
    errorLen: number;
  }): number => {
    const at = alloc(HEADER);
    const view = new DataView(state.heap.buffer, at, HEADER);
    view.setInt32(0, f.width, true);
    view.setInt32(4, f.height, true);
    view.setInt32(8, f.orientation, true);
    view.setUint32(12, f.plane, true);
    view.setUint32(16, f.stride, true);
    view.setUint32(20, f.exif, true);
    view.setUint32(24, f.exifLen, true);
    view.setUint32(28, f.error, true);
    view.setUint32(32, f.errorLen, true);
    return at;
  };

  // Read the slot fresh on every fire: the wrapper nulls it mid-decode to
  // stop the remaining events after a host throw.
  const fireProgress = (percent: number): void => {
    const cb = state.module.__progressCb as ((p: number) => void) | null;
    cb?.(percent);
  };

  // Serializes one outcome the way the C++ wrapper does: null => 0 (even the
  // result alloc failed), string => a width-0 error header with the utf8
  // detail, object => a success header with the plane/exif payloads in the
  // fake heap. Shared by the single- and multi-image mocks.
  const serializeOutcome = (outcome: Success | string | null | undefined): number => {
    if (outcome === null || outcome === undefined) {
      return 0;
    }
    if (typeof outcome === 'string') {
      const msg = new TextEncoder().encode(outcome);
      const at = msg.length > 0 ? alloc(msg.length) : 0;
      if (msg.length > 0) state.heap.set(msg, at);
      state.lastResultPtr = writeHeader({
        width: 0,
        height: 0,
        orientation: 0,
        plane: 0,
        stride: 0,
        exif: 0,
        exifLen: 0,
        error: at,
        errorLen: msg.length,
      });
      return state.lastResultPtr;
    }
    const rowBytes = outcome.width * 4;
    const stride = outcome.stride ?? rowBytes;
    let plane = 0;
    if (outcome.data && outcome.data.length > 0) {
      plane = alloc(stride * outcome.height);
      if (stride === rowBytes) {
        state.heap.set(outcome.data, plane);
      } else {
        for (let y = 0; y < outcome.height; y++) {
          state.heap.set(outcome.data.subarray(y * rowBytes, (y + 1) * rowBytes), plane + y * stride);
        }
      }
    }
    let exif = 0;
    let exifLen = 0;
    if (outcome.exif && outcome.exif.length > 0) {
      exif = alloc(outcome.exif.length);
      exifLen = outcome.exif.length;
      state.heap.set(outcome.exif, exif);
    }
    state.lastResultPtr = writeHeader({
      width: outcome.width,
      height: outcome.height,
      orientation: outcome.orientation ?? 1,
      plane,
      stride,
      exif,
      exifLen,
      error: 0,
      errorLen: 0,
    });
    return state.lastResultPtr;
  };

  const serializeDepthOutcome = (outcome: DepthSuccess | string | null): number => {
    if (outcome === null) {
      // No-depth success result: width 0, error 0.
      const at = alloc(80);
      new DataView(state.heap.buffer, at, 80).setInt32(0, 0, true);
      new DataView(state.heap.buffer, at, 80).setInt32(12, -1, true);
      return at;
    }
    if (typeof outcome === 'string') {
      const msg = new TextEncoder().encode(outcome);
      const at = alloc(80);
      const msgAt = msg.length > 0 ? alloc(msg.length) : 0;
      if (msg.length > 0) state.heap.set(msg, msgAt);
      const view = new DataView(state.heap.buffer, at, 80);
      view.setInt32(12, -1, true);
      view.setUint32(36, msgAt, true);
      view.setUint32(40, msg.length, true);
      return at;
    }
    const bitDepth = outcome.bitDepth ?? 8;
    const bytesPerSample = bitDepth / 8;
    const rowBytes = outcome.width * bytesPerSample;
    const stride = outcome.stride ?? rowBytes;
    let plane = 0;
    if (outcome.data && outcome.data.length > 0) {
      plane = alloc(stride * outcome.height);
      for (let y = 0; y < outcome.height; y++) {
        for (let x = 0; x < outcome.width; x++) {
          const value = outcome.data[y * outcome.width + x];
          const at = plane + y * stride + x * bytesPerSample;
          if (bitDepth === 16) {
            new DataView(state.heap.buffer).setUint16(at, value, true);
          } else {
            state.heap[at] = value;
          }
        }
      }
    }
    let xmp = 0;
    let xmpLen = 0;
    if (outcome.xmp && outcome.xmp.length > 0) {
      xmp = alloc(outcome.xmp.length);
      xmpLen = outcome.xmp.length;
      state.heap.set(outcome.xmp, xmp);
    }
    const at = alloc(80);
    const view = new DataView(state.heap.buffer, at, 80);
    view.setInt32(0, outcome.width, true);
    view.setInt32(4, outcome.height, true);
    view.setInt32(8, bitDepth, true);
    view.setInt32(12, outcome.representation ?? -1, true);
    let flags = 0;
    if (outcome.zNear !== undefined) flags |= 1;
    if (outcome.zFar !== undefined) flags |= 2;
    if (outcome.dMin !== undefined) flags |= 4;
    if (outcome.dMax !== undefined) flags |= 8;
    view.setUint32(16, flags, true);
    view.setUint32(20, plane, true);
    view.setUint32(24, stride, true);
    view.setUint32(28, xmp, true);
    view.setUint32(32, xmpLen, true);
    if (outcome.dMin !== undefined) view.setFloat64(48, outcome.dMin, true);
    if (outcome.dMax !== undefined) view.setFloat64(56, outcome.dMax, true);
    if (outcome.zNear !== undefined) view.setFloat64(64, outcome.zNear, true);
    if (outcome.zFar !== undefined) view.setFloat64(72, outcome.zFar, true);
    return at;
  };

  const defaultDepthDecode = (): number => {
    if (state.depthNullPtr) return 0;
    return serializeDepthOutcome(state.depth);
  };

  const defaultHeicDecode = (ptr: number, len: number): number => {
    const bytes = state.heap.slice(ptr, ptr + len);
    const outcome = state.decode(bytes, fireProgress) as Success | string | null | undefined;
    return serializeOutcome(outcome);
  };

  const defaultImageCount = (): number => state.count;

  const defaultHeicDecodeAt = (ptr: number, len: number, index: number): number => {
    // The per-image percentages fire before the result, like the C++ hooks.
    for (const percent of state.atProgress?.[index] ?? []) {
      fireProgress(percent);
    }
    if (state.multi === null) {
      return serializeOutcome(`Image index ${index} out of range (0 top-level images)`);
    }
    if (index < 0 || index >= state.multi.length) {
      return serializeOutcome(
        `Image index ${index} out of range (${state.multi.length} top-level images)`
      );
    }
    return serializeOutcome(state.multi[index]);
  };

  state.heicDecode = vi.fn(defaultHeicDecode);
  state.defaultHeicDecode = defaultHeicDecode;
  state.imageCount = vi.fn(defaultImageCount);
  state.heicDecodeAt = vi.fn(defaultHeicDecodeAt);
  state.defaultHeicDecodeAt = defaultHeicDecodeAt;
  state.matteDecode = vi.fn(() => 0);
  state.matteResultFree = vi.fn();
  state.depthDecode = vi.fn(defaultDepthDecode);
  state.defaultDepthDecode = defaultDepthDecode;
  state.module = {
    _malloc: state.malloc,
    _free: state.free,
    _heic_decode: state.heicDecode,
    _heic_decode_depth: state.depthDecode,
    _heic_image_count: state.imageCount,
    _heic_decode_at: state.heicDecodeAt,
    _heic_result_free: state.resultFree,
    _heic_decode_matte: state.matteDecode,
    _heic_matte_result_free: state.matteResultFree,
    _heic_depth_result_free: state.depthResultFree,
    HEAPU8: state.heap,
    __progressCb: null,
  };
  state.reset = (): void => {
    state.heap = new Uint8Array(INITIAL_HEAP);
    state.cursor = RESERVE;
    state.lastResultPtr = 0;
    state.count = 1;
    state.multi = null;
    state.atProgress = null;
    state.depth = null;
    state.depthNullPtr = false;
    state.module.HEAPU8 = state.heap;
    state.module.__progressCb = null;
  };

  return { state, factory: vi.fn() };
});

vi.mock('../../src/wasm/wrapper/heic-decoder.js', () => ({
  default: mockState.factory,
}));

describe('LibheifDecoder (mocked glue)', () => {
  // Smallest valid WASM module (magic + version): the wrapper compiles
  // `wasmBinary` now, so option tests need real bytes, not an `ArrayBuffer` stub.
  const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  beforeEach(() => {
    mockState.factory.mockReset();
    mockState.factory.mockResolvedValue(mockState.state.module);
    mockState.state.reset();
    mockState.state.decode.mockReset();
    mockState.state.malloc.mockReset();
    mockState.state.malloc.mockImplementation(() => INPUT_SLOT);
    mockState.state.free.mockReset();
    mockState.state.heicDecode.mockReset();
    mockState.state.heicDecode.mockImplementation(mockState.state.defaultHeicDecode);
    mockState.state.imageCount.mockReset();
    mockState.state.imageCount.mockImplementation(() => mockState.state.count);
    mockState.state.heicDecodeAt.mockReset();
    mockState.state.heicDecodeAt.mockImplementation(mockState.state.defaultHeicDecodeAt);
    mockState.state.resultFree.mockReset();
    mockState.state.depthDecode.mockReset();
    mockState.state.depthDecode.mockImplementation(mockState.state.defaultDepthDecode);
    mockState.state.depthResultFree.mockReset();
  });

  describe('Initialization', () => {
    it('should create module without options', async () => {
      const decoder = new LibheifDecoder();
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledWith({});
    });

    it('should create module with wasmBinary option', async () => {
      const decoder = new LibheifDecoder({ wasmBinary: MINIMAL_WASM });
      await decoder.initialize();

      // Emscripten >=4 glue ignores `Module.wasmBinary`; the wrapper supplies
      // the bytes via `instantiateWasm`.
      expect(mockState.factory).toHaveBeenCalledWith({
        instantiateWasm: expect.any(Function),
      });
    });

    it('should create module with locateFile option', async () => {
      const locateFile = (path: string) => `https://cdn.example.com/${path}`;
      const decoder = new LibheifDecoder({ locateFile });
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledWith({ locateFile });
    });

    it('should create module with both options', async () => {
      const locateFile = (path: string) => `https://cdn.example.com/${path}`;
      const decoder = new LibheifDecoder({ wasmBinary: MINIMAL_WASM, locateFile });
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledWith({
        instantiateWasm: expect.any(Function),
        locateFile,
      });
    });

    it('should not reinitialize if already initialized', async () => {
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledTimes(1);
    });

    it('should not instantiate the module twice for concurrent initialize calls', async () => {
      const decoder = new LibheifDecoder();
      await Promise.all([decoder.initialize(), decoder.initialize()]);

      expect(mockState.factory).toHaveBeenCalledTimes(1);
    });

    it('should allow retrying after module initialization fails', async () => {
      mockState.factory
        .mockRejectedValueOnce(new Error('fetch failed'))
        .mockResolvedValueOnce(mockState.state.module);

      const decoder = new LibheifDecoder();
      await expect(decoder.initialize()).rejects.toThrow('fetch failed');

      await decoder.initialize();
      expect(mockState.factory).toHaveBeenCalledTimes(2);
    });
  });

  describe('Decoding', () => {
    it('should decode valid HEIC data successfully', async () => {
      const mockData = new Uint8Array([1, 2, 3, 4]);
      mockState.state.decode.mockReturnValue({
        width: 100,
        height: 100,
        data: new Uint8Array(100 * 100 * 4),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(mockData);

      expect(result.width).toBe(100);
      expect(result.height).toBe(100);
      expect(result.data).toBeInstanceOf(Uint8ClampedArray);
      // The mock reads the upload back out of the heap, so the C++ sees the
      // bytes the wrapper wrote.
      expect(mockState.state.decode.mock.calls[0][0]).toEqual(mockData);
    });

    it('should call onProgress callback during decode', async () => {
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(50);
          return { width: 100, height: 100, data: new Uint8Array(100 * 100 * 4) };
        }
      );

      const progressCallback = vi.fn();
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1, 2, 3, 4]), progressCallback);

      expect(progressCallback).toHaveBeenCalledWith(50);
    });

    it('should fault the decoder when _heic_decode returns a null result', async () => {
      const mockData = new Uint8Array([1, 2, 3, 4]);
      mockState.state.decode.mockReturnValue(null);

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const error = await decoder.decode(mockData).catch((e) => e);

      // A null result means even the C++ result allocation failed — broken
      // module, same class as a trap: typed error, poisoned instance.
      expect(error).toBeInstanceOf(HeicConverterError);
      expect(error.code).toBe('decode_failed');
      expect(isDecoderPoisoned(decoder)).toBe(true);
      expect(mockState.state.resultFree).not.toHaveBeenCalled();
      expect(mockState.state.free).toHaveBeenCalledWith(INPUT_SLOT);
    });

    it('should throw error when decode returns error string', async () => {
      mockState.state.decode.mockReturnValue('Invalid HEIC format');

      const decoder = new LibheifDecoder();
      await decoder.initialize();

      await expect(decoder.decode(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
        'HEIC decoding failed: Invalid HEIC format'
      );
    });

    it('should fall back to the no-detail message when the error struct carries no bytes', async () => {
      // `width=0` with `error=0`/`error_len=0` (C++ make_error on an empty
      // message): still a decode failure, just without sanitizable detail.
      mockState.state.decode.mockReturnValue('');

      const decoder = new LibheifDecoder();
      await decoder.initialize();

      await expect(decoder.decode(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
        'HEIC decoding failed (no result returned;'
      );
    });

    it('should clamp an oversized decoder error detail to 200 characters', async () => {
      // Decoder strings reach `error.message` (logs, demo DOM): oversized
      // details clamp to 200 chars with an ellipsis, control chars stripped.
      const mockData = new Uint8Array([1, 2, 3, 4]);
      mockState.state.decode.mockReturnValue(`heif: ${'x'.repeat(300)} trailing`);

      const decoder = new LibheifDecoder();
      await decoder.initialize();

      const error = await decoder.decode(mockData).catch((e) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      // Full template: `HEIC decoding failed: ${detail} (input: ${bytes} bytes)`.
      const prefix = 'HEIC decoding failed: ';
      const suffix = ` (input: ${mockData.byteLength} bytes)`;
      expect(error.message.startsWith(prefix)).toBe(true);
      expect(error.message.endsWith(suffix)).toBe(true);
      const detail = error.message.slice(prefix.length, -suffix.length);
      expect(detail).toHaveLength(200);
      expect(detail.endsWith('...')).toBe(true);
      // Matching control characters *is* the point: asserting the strip step.
      // eslint-disable-next-line no-control-regex
      expect(detail).not.toMatch(/[\u0000\u0007]/);
    });

    it('should auto-initialize if not initialized before decode', async () => {
      mockState.state.decode.mockReturnValue({
        width: 100,
        height: 100,
        data: new Uint8Array(100 * 100 * 4),
      });

      const decoder = new LibheifDecoder();
      await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(mockState.factory).toHaveBeenCalledTimes(1);
    });

    it('should convert result data to Uint8ClampedArray', async () => {
      const rawData = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]);
      mockState.state.decode.mockReturnValue({ width: 2, height: 1, data: rawData });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.data).toBeInstanceOf(Uint8ClampedArray);
      expect(result.data[0]).toBe(255);
      expect(result.data[1]).toBe(0);
      expect(result.data[2]).toBe(0);
      expect(result.data[3]).toBe(255);
    });

    it('should return an independent copy of decoded pixels, not a heap view', async () => {
      mockState.state.decode.mockReturnValue({
        width: 1,
        height: 1,
        data: new Uint8Array([9, 8, 7, 6]),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      // The plane lives in the mock heap until `_heic_result_free`; the copy
      // the wrapper takes must own its buffer.
      expect(result.data.buffer).not.toBe(mockState.state.heap.buffer);
      // Later glue-side writes cannot corrupt the caller's pixels.
      mockState.state.heap.fill(0);
      expect(Array.from(result.data)).toEqual([9, 8, 7, 6]);
    });
  });

  describe('Freeing resources', () => {
    it('should drop the module so the next initialize loads a fresh one', async () => {
      const decoder = new LibheifDecoder();
      await decoder.initialize();

      decoder.free();
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledTimes(2);
    });

    it('should handle multiple free calls gracefully', async () => {
      const decoder = new LibheifDecoder();
      await decoder.initialize();

      decoder.free();
      decoder.free();

      expect(mockState.factory).toHaveBeenCalledTimes(1);
    });

    it('should allow creating new decoder after free', async () => {
      const decoder1 = new LibheifDecoder();
      await decoder1.initialize();
      decoder1.free();

      const decoder2 = new LibheifDecoder();
      await decoder2.initialize();

      expect(mockState.factory).toHaveBeenCalledTimes(2);
    });
  });

  describe('Edge cases', () => {
    it('should handle empty Uint8Array input', async () => {
      // The wrapper uploads the (empty) bytes and lets the C++ decide; the
      // default mock outcome (null result) must still surface as a throw.
      const decoder = new LibheifDecoder();
      await decoder.initialize();

      await expect(decoder.decode(new Uint8Array([]))).rejects.toThrow();
    });

    it('should handle large image dimensions', async () => {
      mockState.state.decode.mockReturnValue({
        width: 2048,
        height: 2048,
        data: new Uint8Array(2048 * 2048 * 4),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.width).toBe(2048);
      expect(result.height).toBe(2048);
    });

    it('should handle small image dimensions', async () => {
      mockState.state.decode.mockReturnValue({ width: 1, height: 1, data: new Uint8Array(4) });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.width).toBe(1);
      expect(result.height).toBe(1);
      expect(result.data.length).toBe(4);
    });

    it('should handle square images', async () => {
      const size = 512;
      mockState.state.decode.mockReturnValue({
        width: size,
        height: size,
        data: new Uint8Array(size * size * 4),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.width).toBe(size);
      expect(result.height).toBe(size);
      expect(result.data.length).toBe(size * size * 4);
    });

    it('should handle non-square images', async () => {
      mockState.state.decode.mockReturnValue({
        width: 1920,
        height: 1080,
        data: new Uint8Array(1920 * 1080 * 4),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.width).toBe(1920);
      expect(result.height).toBe(1080);
      expect(result.data.length).toBe(1920 * 1080 * 4);
    });

    it('should repack rows when the plane stride exceeds the row width', async () => {
      // 2x2 RGBA, packed rows of 8 bytes stored with a row pitch of 12.
      mockState.state.decode.mockReturnValue({
        width: 2,
        height: 2,
        stride: 12,
        data: new Uint8Array([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4]),
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1]));

      expect(Array.from(result.data)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4]);
    });

    it('should read the result header from the grown heap after memory growth', async () => {
      // Start on a heap too small for the plane: the mock grows it mid-decode
      // (new buffer, `module.HEAPU8` re-pointed). A wrapper that cached
      // `HEAPU8` before the decode would read a stale buffer and misreport everything.
      mockState.state.heap = new Uint8Array(4096);
      mockState.state.module.HEAPU8 = mockState.state.heap;
      const pixels = new Uint8Array(64 * 64 * 4).fill(7);
      mockState.state.decode.mockReturnValue({ width: 64, height: 64, data: pixels });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      expect(result.width).toBe(64);
      expect(result.height).toBe(64);
      expect(result.data.length).toBe(64 * 64 * 4);
      expect(result.data.every((v) => v === 7)).toBe(true);
      expect(mockState.state.heap.length).toBeGreaterThan(4096);
    });
  });

  describe('Progress callback', () => {
    it('should clear the progress slot when no callback is provided', async () => {
      mockState.state.decode.mockReturnValue({
        width: 100,
        height: 100,
        data: new Uint8Array(100 * 100 * 4),
      });
      let slotDuringDecode: unknown = 'unset';
      mockState.state.heicDecode.mockImplementation((ptr: number, len: number) => {
        slotDuringDecode = mockState.state.module.__progressCb;
        return mockState.state.defaultHeicDecode(ptr, len);
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1, 2, 3, 4]));

      // Without a host callback the slot is installed as null, so the `EM_JS`
      // trampoline fires nothing and the slot is cleared afterwards.
      expect(slotDuringDecode).toBeNull();
      expect(mockState.state.module.__progressCb).toBeNull();
    });

    it('should install a normalizing wrapper around the progress callback', async () => {
      mockState.state.decode.mockReturnValue({
        width: 100,
        height: 100,
        data: new Uint8Array(100 * 100 * 4),
      });
      let captured: ((percent: number) => void) | null = null;
      mockState.state.heicDecode.mockImplementation((ptr: number, len: number) => {
        captured = mockState.state.module.__progressCb as (percent: number) => void;
        return mockState.state.defaultHeicDecode(ptr, len);
      });

      const progressCallback = vi.fn();
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1, 2, 3, 4]), progressCallback);

      const installed = captured as unknown as (percent: number) => void;
      expect(installed).toBeInstanceOf(Function);
      expect(installed).not.toBe(progressCallback);
      // Values leaving the wrapper are clamped to the documented 0-100 range.
      installed(50);
      installed(150);
      installed(-5);
      installed(Number.NaN);
      expect(progressCallback.mock.calls.map(([percent]) => percent)).toEqual([50, 100, 0, 0]);
      // The slot does not outlive the synchronous decode.
      expect(mockState.state.module.__progressCb).toBeNull();
    });

    it('restores a pre-existing progress slot after decode', async () => {
      // A re-entrant outer decode leaves its callback in the slot; this decode
      // must save/restore it rather than clearing it on exit.
      mockState.state.decode.mockReturnValue({
        width: 1,
        height: 1,
        data: new Uint8Array([0, 0, 0, 255]),
      });
      const outerSlot = vi.fn();
      mockState.state.module.__progressCb = outerSlot;
      let installed: unknown = null;
      mockState.state.heicDecode.mockImplementation((ptr: number, len: number) => {
        installed = mockState.state.module.__progressCb;
        return mockState.state.defaultHeicDecode(ptr, len);
      });

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1]), vi.fn());

      expect(installed).toBeInstanceOf(Function);
      expect(installed).not.toBe(outerSlot);
      expect(mockState.state.module.__progressCb).toBe(outerSlot);
      expect(outerSlot).not.toHaveBeenCalled();
    });

    it('keeps the outer progress slot wired across a nested synchronous decode', async () => {
      mockState.state.decode.mockReturnValue({
        width: 1,
        height: 1,
        data: new Uint8Array([0, 0, 0, 255]),
      });
      const outerDecoder = new LibheifDecoder();
      const innerDecoder = new LibheifDecoder();
      await outerDecoder.initialize();
      await innerDecoder.initialize();

      const outerEvents: number[] = [];
      const innerEvents: number[] = [];
      let outerSlot: unknown;
      let restoredAfterInner: unknown;
      let calls = 0;
      mockState.state.heicDecode.mockImplementation((ptr: number, len: number) => {
        calls += 1;
        if (calls === 1) {
          outerSlot = mockState.state.module.__progressCb;
          (mockState.state.module.__progressCb as (p: number) => void)(10);
          void innerDecoder.decode(new Uint8Array([2]), (p) => innerEvents.push(p));
          restoredAfterInner = mockState.state.module.__progressCb;
          (mockState.state.module.__progressCb as (p: number) => void)(20);
          return mockState.state.defaultHeicDecode(ptr, len);
        }
        (mockState.state.module.__progressCb as (p: number) => void)(30);
        return mockState.state.defaultHeicDecode(ptr, len);
      });

      await outerDecoder.decode(new Uint8Array([1]), (p) => outerEvents.push(p));

      expect(outerEvents).toEqual(expect.arrayContaining([10, 20]));
      expect(innerEvents).toEqual([30]);
      expect(restoredAfterInner).toBe(outerSlot);
      expect(mockState.state.module.__progressCb).toBeNull();
    });

    it('should deliver the full event sequence in order', async () => {
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(0);
          fire(40);
          fire(80);
          fire(100);
          return { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) };
        }
      );

      const percents: number[] = [];
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1]), (p) => percents.push(p));

      expect(percents).toEqual([0, 40, 80, 100]);
    });

    it('should attribute a throwing host progress callback as progress_callback_failed', async () => {
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(50); // host callback throws below; must not reach the module
          return { width: 100, height: 100, data: new Uint8Array(100 * 100 * 4) };
        }
      );

      const decoder = new LibheifDecoder();
      await decoder.initialize();

      const error = await decoder
        .decode(new Uint8Array([1, 2, 3, 4]), () => {
          throw new Error('host exploded');
        })
        .catch((e) => e);
      expect(error.code).toBe('progress_callback_failed');
      expect(error.message).toContain('onProgress callback threw during decode');
      expect(error.message).toContain('host exploded');
    });

    it('should stop delivering events after the host callback throws', async () => {
      // The wrapper nulls the slot on the first host throw — the containment
      // the old per-call `embind` callback gave by construction.
      const hostCalls: number[] = [];
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(50);
          fire(75); // slot already null: must not reach the host
          return { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) };
        }
      );

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder
        .decode(new Uint8Array([1]), (p) => {
          hostCalls.push(p);
          throw new Error('nope');
        })
        .catch(() => undefined);

      expect(hostCalls).toEqual([50]);
    });

    it('should report a non-Error progress throw via its string form', async () => {
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(50);
          return { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) };
        }
      );

      const decoder = new LibheifDecoder();
      await decoder.initialize();

      const error = await decoder
        .decode(new Uint8Array([1]), () => {
          throw 'boom-string';
        })
        .catch((e) => e);
      expect(error.code).toBe('progress_callback_failed');
      expect(error.message).toContain('boom-string');
      expect(error.cause).toBe('boom-string');
    });

    it('reports a `throw undefined` host callback too', async () => {
      // The boolean sentinel holds for `decode()` as well: a valueless throw
      // is still a throw — recorded, reported, and the slot stays nulled.
      mockState.state.decode.mockImplementation(
        (_data: Uint8Array, fire: (percent: number) => void) => {
          fire(50);
          return { width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) };
        }
      );
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const error = await decoder
        .decode(new Uint8Array([1]), () => {
          throw undefined;
        })
        .catch((e) => e);
      expect(error.code).toBe('progress_callback_failed');
      expect(error.cause).toBeUndefined();
    });
  });

  describe('decodeAll (multi-image surface)', () => {
    const twoImages = (): void => {
      mockState.state.count = 2;
      mockState.state.multi = [
        { width: 2, height: 1, data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]) },
        { width: 1, height: 2, data: new Uint8Array([70, 80, 90, 255, 100, 110, 120, 255]) },
      ];
    };

    it('decodes every top-level image in order, releasing each result', async () => {
      twoImages();
      const decoder = new LibheifDecoder();
      const images = await decoder.decodeAll(new Uint8Array([1, 2, 3]));

      expect(images).toHaveLength(2);
      expect([images[0].width, images[0].height]).toEqual([2, 1]);
      expect([images[1].width, images[1].height]).toEqual([1, 2]);
      expect(Array.from(images[0].data).slice(0, 4)).toEqual([10, 20, 30, 255]);
      expect(Array.from(images[1].data).slice(0, 4)).toEqual([70, 80, 90, 255]);
      // One enumeration, one indexed decode per image, one result release
      // per image, one input free at the end.
      expect(mockState.state.imageCount).toHaveBeenCalledTimes(1);
      expect(mockState.state.heicDecodeAt.mock.calls.map((call) => call[2])).toEqual([0, 1]);
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(2);
      expect(mockState.state.free).toHaveBeenCalledTimes(1);
    });

    it('maps each image progress into the global [i, i+1)/count band', async () => {
      twoImages();
      mockState.state.atProgress = [
        [0, 50, 100],
        [0, 100],
      ];
      const seen: number[] = [];
      const decoder = new LibheifDecoder();
      await decoder.decodeAll(new Uint8Array([1]), (percent) => seen.push(percent));

      // Image 0's 0/50/100 land at 0/25/50; image 1's 0/100 at 50/100.
      expect(seen).toEqual([0, 25, 50, 50, 100]);
    });

    it('returns an empty array for a container with no top-level images', async () => {
      mockState.state.count = 0;
      const images = await new LibheifDecoder().decodeAll(new Uint8Array([1]));
      expect(images).toEqual([]);
      expect(mockState.state.heicDecodeAt).not.toHaveBeenCalled();
    });

    it('reports the enumeration failure as decode_failed, routed through heic_decode for detail', async () => {
      // The int32 ABI carries no detail channel: with the default mock the
      // fallback decode returns 0 (no result), so the generic enumeration
      // message stands.
      mockState.state.count = -1;
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('Failed to enumerate the images');
      expect(mockState.state.heicDecode).toHaveBeenCalled();
      expect(mockState.state.heicDecodeAt).not.toHaveBeenCalled();
    });

    it('surfaces libheif parse detail when the enumeration fallback produces one', async () => {
      mockState.state.count = -1;
      // mockReturnValue on the original fn (beforeEach's mockReset clears
      // it); defaultHeicDecode consumes the return synchronously.
      mockState.state.decode.mockReturnValue('crafted parse boom');
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('crafted parse boom');
      // The fallback's result was released exactly once.
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(1);
    });

    it('falls back to the generic enumeration message when the fallback unexpectedly succeeds', async () => {
      // count < 0 says unparseable, yet the single-image decode produced a
      // success result (a transient allocation failure class): the generic
      // message stands rather than returning a stray image.
      mockState.state.count = -1;
      mockState.state.decode.mockReturnValue({
        width: 1,
        height: 1,
        data: new Uint8Array(4),
      });
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('Failed to enumerate the images');
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(1);
    });

    it('surfaces a per-image error result with its detail, naming the position', async () => {
      mockState.state.count = 2;
      mockState.state.multi = [
        { width: 1, height: 1, data: new Uint8Array(4) },
        'tile decode failed',
      ];
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      // The position is named: a bare per-image failure on a collection of up
      // to 1000 items is undiagnosable without it.
      expect(error.message).toContain('image 2 of 2');
      expect(error.message).toContain('tile decode failed');
      // Both acquired results are released exactly once — the erroring
      // image's included (the release runs in a finally, per image).
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(2);
    });

    it('propagates an out-of-range index as a decode error, not a fault', async () => {
      // count says 2 but only one result is configured: index 1 hits the
      // C++ out-of-range error result.
      mockState.state.count = 2;
      mockState.state.multi = [{ width: 1, height: 1, data: new Uint8Array(4) }];
      const decoder = new LibheifDecoder();
      const error = await decoder.decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('out of range');
      expect(isDecoderPoisoned(decoder)).toBe(false);
    });

    it('copies heap-backed input out before uploading (same guard as decode())', async () => {
      twoImages();
      const heapBacked = new Uint8Array(mockState.state.heap.buffer, 0, 3);
      heapBacked.set([9, 8, 7]);

      const images = await new LibheifDecoder().decodeAll(heapBacked);

      expect(images).toHaveLength(2);
      // The uploaded slot holds the copy's bytes (INPUT_SLOT is the malloc
      // mock's fixed address), not a view aliased onto the live heap.
      expect(Array.from(mockState.state.heap.slice(INPUT_SLOT, INPUT_SLOT + 3))).toEqual([9, 8, 7]);
    });

    it('contains a throwing host progress callback and reports it after the loop', async () => {
      twoImages();
      mockState.state.atProgress = [
        [0, 50, 100],
        [0, 100],
      ];
      const seen: number[] = [];
      const decoder = new LibheifDecoder();
      const error = await decoder
        .decodeAll(new Uint8Array([1]), (percent) => {
          seen.push(percent);
          throw new Error('host boom');
        })
        .catch((e) => e);

      expect(error.code).toBe('progress_callback_failed');
      expect(error.message).toContain('host boom');
      // Both images still decoded — the slot was nulled after the first
      // throw, so the remaining events stopped without escaping.
      expect(mockState.state.heicDecodeAt).toHaveBeenCalledTimes(2);
      // And the callback is never re-armed: image 1 installs no callback,
      // so "the remaining events stop" holds container-wide (one call —
      // image 0's first event; its 50/100 and image 1's events never fire).
      expect(seen).toHaveLength(1);
    });

    it('reports a `throw undefined` host callback as progress_callback_failed', async () => {
      // A boolean sentinel, not a value test: throwing `undefined` is still
      // a throw — recorded once, reported after the loop, never re-armed.
      twoImages();
      mockState.state.atProgress = [[0]];
      const error = await new LibheifDecoder()
        .decodeAll(new Uint8Array([1]), () => {
          throw undefined;
        })
        .catch((e) => e);
      expect(error.code).toBe('progress_callback_failed');
    });

    it('rejects an already-aborted signal before touching the heap', async () => {
      twoImages();
      const controller = new AbortController();
      controller.abort();
      const error = await new LibheifDecoder()
        .decodeAll(new Uint8Array([1]), undefined, controller.signal)
        .catch((e) => e);
      expect(error.code).toBe('aborted');
      // Cancellation beats init-stage work: the module load itself is
      // skipped, so nothing is allocated or decoded.
      expect(mockState.factory).not.toHaveBeenCalled();
      expect(mockState.state.malloc).not.toHaveBeenCalled();
      expect(mockState.state.heicDecodeAt).not.toHaveBeenCalled();
    });

    it('honors an abort that lands while the module is loading', async () => {
      // The load window (glue fetch + instantiate) is the slow window
      // where users actually cancel — the post-load check must observe it,
      // or a single-image container would resolve successfully despite the
      // cancellation (the pre-check alone cannot: the signal lands mid-await).
      let resolveFactory: ((module: unknown) => void) | undefined;
      mockState.factory.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFactory = resolve;
          })
      );
      const controller = new AbortController();
      const decoder = new LibheifDecoder();
      const decoding = decoder.decodeAll(new Uint8Array([1, 2, 3]), undefined, controller.signal);
      const settled = decoding.catch((e) => e);
      await new Promise((r) => setTimeout(r, 0)); // let the glue import reach the factory

      controller.abort(); // the cancellation lands mid-load
      resolveFactory!(mockState.state.module);

      const error = await settled;
      expect(error.code).toBe('aborted');
      // Nothing was allocated or decoded: the check sits before the upload.
      expect(mockState.state.malloc).not.toHaveBeenCalled();
      expect(mockState.state.heicDecodeAt).not.toHaveBeenCalled();
    });

    it('stops launching images when the signal aborts at an image boundary', async () => {
      twoImages();
      const controller = new AbortController();
      // Abort during image 0's decode: the boundary check after the yield
      // must stop before image 1 launches.
      mockState.state.heicDecodeAt.mockImplementationOnce(
        (ptr: number, len: number, index: number) => {
          controller.abort();
          return mockState.state.defaultHeicDecodeAt(ptr, len, index);
        }
      );
      const error = await new LibheifDecoder()
        .decodeAll(new Uint8Array([1]), undefined, controller.signal)
        .catch((e) => e);
      expect(error.code).toBe('aborted');
      expect(mockState.state.heicDecodeAt).toHaveBeenCalledTimes(1);
      // The abort path still releases: image 0's result and the uploaded
      // input slot (the guarded cleanups run on every exit).
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(1);
      expect(mockState.state.free).toHaveBeenCalledTimes(1);
    });

    it('faults the instance when a per-image decode traps', async () => {
      twoImages();
      mockState.state.heicDecodeAt.mockImplementation(() => {
        throw new WebAssembly.RuntimeError('trap');
      });
      const decoder = new LibheifDecoder();
      const error = await decoder.decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('faulted');
      expect(isDecoderPoisoned(decoder)).toBe(true);
    });

    it('faults when _heic_decode_at returns a null result', async () => {
      mockState.state.count = 1;
      mockState.state.multi = [null];
      const decoder = new LibheifDecoder();
      const error = await decoder.decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(isDecoderPoisoned(decoder)).toBe(true);
    });

    it('reuses the loaded module across calls (the second skips initialize)', async () => {
      twoImages();
      const decoder = new LibheifDecoder();
      const first = await decoder.decodeAll(new Uint8Array([1]));
      const second = await decoder.decodeAll(new Uint8Array([2]));

      expect(first).toHaveLength(2);
      expect(second).toHaveLength(2);
      // The glue factory fires once: the second call finds the live module.
      expect(mockState.factory).toHaveBeenCalledTimes(1);
    });

    it('reports the allocation failure when _malloc returns 0', async () => {
      twoImages();
      mockState.state.malloc.mockReturnValue(0);
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('Failed to allocate');
      // The failed allocation never reached a free() call.
      expect(mockState.state.free).not.toHaveBeenCalled();
    });

    it('rejects when freed while the module is loading', async () => {
      // Same race as `decode()`: free() abandons the in-flight load, the
      // resolution lands on a dropped module, and the call sees null.
      let resolveFactory: ((module: unknown) => void) | undefined;
      mockState.factory.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFactory = resolve;
          })
      );

      const decoder = new LibheifDecoder();
      const decoding = decoder.decodeAll(new Uint8Array([1, 2, 3]));
      const settled = decoding.catch((e) => e);
      await new Promise((r) => setTimeout(r, 0)); // let the glue import reach the factory

      decoder.free(); // abandons the in-flight load
      resolveFactory!(mockState.state.module);

      const error = await settled;
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('Decoder was freed before decoding completed');
      expect(mockState.state.heicDecodeAt).not.toHaveBeenCalled();
    });

    it('pins the aggregate payload budget', () => {
      // 1 GiB = 4× the single-image RGBA cap (64 MP × 4 B = 256 MB) — the
      // derivation recorded at the constant's declaration in wrapper.ts.
      expect(MAX_DECODE_ALL_PAYLOAD_BYTES).toBe(1024 * 1024 * 1024);
    });

    it('rejects an over-budget container before paying for the pixel copy', async () => {
      // A header-only result: declared dimensions big enough to blow the
      // aggregate payload budget on their own (16384×16385 pixels ≈ 1 GiB +
      // 64 KB > MAX_DECODE_ALL_PAYLOAD_BYTES), plane pointer zero. The
      // budget peek runs BEFORE readResult, so the copy is never paid for.
      mockState.state.count = 1;
      mockState.state.heicDecodeAt.mockImplementation(() => {
        const at = 1024; // unused fake-heap address (the cursor starts at 256)
        const view = new DataView(mockState.state.heap.buffer, at, 36);
        view.setInt32(0, 16384, true);
        view.setInt32(4, 16385, true);
        view.setInt32(8, 1, true);
        view.setUint32(12, 0, true);
        view.setUint32(16, 0, true);
        view.setUint32(20, 0, true);
        view.setUint32(24, 0, true);
        view.setUint32(28, 0, true);
        view.setUint32(32, 0, true);
        return at;
      });
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('payload budget');
      // The result was still released exactly once.
      expect(mockState.state.resultFree).toHaveBeenCalledWith(1024);
    });

    it('keeps the typed error when cleanup traps on a faulted module', async () => {
      // A trap inside the indexed decode poisons the arena; the outer
      // finally's `_free` can trap again on it — the guard must keep the
      // typed HeicConverterError in flight (decode()'s contract, carried
      // over). SECURITY.md's typed-error promise must not depend on which
      // cleanup call traps first.
      twoImages();
      mockState.state.heicDecodeAt.mockImplementation(() => {
        throw new WebAssembly.RuntimeError('trap');
      });
      mockState.state.free.mockImplementation(() => {
        throw new WebAssembly.RuntimeError('free trap');
      });
      const decoder = new LibheifDecoder();
      const error = await decoder.decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('faulted');
      expect(isDecoderPoisoned(decoder)).toBe(true);
    });

    it('keeps the typed per-image error when the result release traps', async () => {
      mockState.state.count = 1;
      mockState.state.multi = ['tile decode failed'];
      mockState.state.resultFree.mockImplementation(() => {
        throw new WebAssembly.RuntimeError('release trap');
      });
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('tile decode failed');
      expect(error.message).toContain('image 1 of 1');
    });

    it('wraps an unexpected JS-level failure with the image position', async () => {
      // A result pointer too close to the heap end makes the budget peek's
      // DataView throw a raw RangeError — the wrap must name the position
      // and type it, never leak the raw error (the `String(error)` arm).
      mockState.state.count = 1;
      mockState.state.heicDecodeAt.mockImplementation(
        () => mockState.state.heap.buffer.byteLength - 10
      );
      const error = await new LibheifDecoder().decodeAll(new Uint8Array([1])).catch((e) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('image 1 of 1');
      expect(error.message).toContain('RangeError');
    });

    it('degrades to a microtask yield when MessageChannel is unavailable', async () => {
      twoImages();
      vi.stubGlobal('MessageChannel', undefined);
      try {
        const images = await new LibheifDecoder().decodeAll(new Uint8Array([1]));
        expect(images).toHaveLength(2);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('Module options', () => {
    it('should pass locateFile function to module factory', async () => {
      const customLocateFile = vi.fn((path: string) => `custom/${path}`);
      const decoder = new LibheifDecoder({ locateFile: customLocateFile });
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledWith(
        expect.objectContaining({
          locateFile: expect.any(Function),
        })
      );
    });

    it('should pass wasmBinary to module factory', async () => {
      const decoder = new LibheifDecoder({ wasmBinary: MINIMAL_WASM });
      await decoder.initialize();

      const [moduleArgs] = mockState.factory.mock.calls[0];
      expect(moduleArgs.wasmBinary).toBeUndefined();
      // The shim instantiates the prepared binary and hands the instance to
      // the glue's `receiveInstance` callback.
      const instance = await new Promise((resolve) =>
        moduleArgs.instantiateWasm({}, resolve)
      );
      expect(instance).toBeInstanceOf(WebAssembly.Instance);
    });

    it('should pass moduleOverrides through to the module factory', async () => {
      const decoder = new LibheifDecoder({
        moduleOverrides: { print: () => undefined },
        wasmBinary: MINIMAL_WASM,
      });
      await decoder.initialize();

      const [moduleArgs] = mockState.factory.mock.calls[0];
      expect(moduleArgs.print).toBeInstanceOf(Function);
      expect(moduleArgs.instantiateWasm).toBeInstanceOf(Function);
    });

    it('should handle undefined options', async () => {
      const decoder = new LibheifDecoder(undefined);
      await decoder.initialize();

      expect(mockState.factory).toHaveBeenCalledWith({});
    });
  });

  describe('Pointer protocol (_malloc / _heic_decode / _free)', () => {
    it('should bulk-load input into the heap and release the result exactly once', async () => {
      mockState.state.decode.mockReturnValue({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]) });

      const mockData = new Uint8Array([10, 20, 30, 40]);
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const result = await decoder.decode(mockData);

      expect(mockState.state.malloc).toHaveBeenCalledWith(4);
      expect(mockState.state.heap.subarray(INPUT_SLOT, INPUT_SLOT + 4)).toEqual(
        new Uint8Array([10, 20, 30, 40])
      );
      expect(mockState.state.heicDecode).toHaveBeenCalledWith(INPUT_SLOT, 4);
      expect(mockState.state.free).toHaveBeenCalledWith(INPUT_SLOT);
      // The result struct must be released exactly once, after the copies.
      expect(mockState.state.resultFree).toHaveBeenCalledTimes(1);
      expect(mockState.state.resultFree).toHaveBeenCalledWith(mockState.state.lastResultPtr);
      expect(mockState.state.lastResultPtr).not.toBe(0);
      expect(result.width).toBe(1);
    });

    it('should free the malloc-ed input even when the decode traps', async () => {
      mockState.state.heicDecode.mockImplementationOnce(() => {
        throw new Error('wasm exploded');
      });
      const decoder = new LibheifDecoder();
      await decoder.initialize();

      // `SECURITY.md` promises a typed error rather than a raw module fault,
      // with the original kept on `cause`, and a faulted heap must never be reused.
      const error = await decoder.decode(new Uint8Array([1])).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('decode_failed');
      expect(((error as HeicConverterError).cause as Error).message).toContain('wasm exploded');
      expect(isDecoderPoisoned(decoder)).toBe(true);
      expect(mockState.state.free).toHaveBeenCalledWith(INPUT_SLOT);
      // No result pointer ever came back, so there is nothing to release.
      expect(mockState.state.resultFree).not.toHaveBeenCalled();
    });

    it('should report an allocation failure when _malloc returns 0', async () => {
      mockState.state.malloc.mockReturnValue(0);

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      const error = await decoder.decode(new Uint8Array([1, 2, 3, 4])).catch((e) => e);

      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('allocate');
      expect(mockState.state.heicDecode).not.toHaveBeenCalled();
      expect(mockState.state.free).not.toHaveBeenCalled();
      expect(isDecoderPoisoned(decoder)).toBe(false); // a failed alloc is not a trap
    });

    it('should copy input that is backed by the WASM heap before writing it back', async () => {
      // Overlap/detach guard: heap-backed input must be copied out before
      // `HEAPU8.set` writes it into the `_malloc` slot. Asserting the bytes
      // that arrive is vacuous (no overlap here, `TypedArray#set` is
      // memmove-safe anyway), so inspect the view handed to `set`: it must
      // be a copy, not the heap.
      mockState.state.heap.set([9, 8, 7, 6], 0);
      mockState.state.decode.mockReturnValue({ width: 1, height: 1, data: new Uint8Array([1, 2, 3, 4]) });
      const heapBackedInput = new Uint8Array(mockState.state.heap.buffer, 0, 4);
      const setSpy = vi.spyOn(mockState.state.heap, 'set');

      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(heapBackedInput);

      // First heap write of the decode is the wrapper's input upload.
      const written = setSpy.mock.calls[0][0] as Uint8Array;
      expect(
        written.buffer,
        'heap-backed input must be copied out, not written in place'
      ).not.toBe(mockState.state.heap.buffer);
      expect(Array.from(written)).toEqual([9, 8, 7, 6]);
      setSpy.mockRestore();
    });
  });

  describe('Glue API verification and fault bookkeeping', () => {
    it('rejects with decoder_init_failed when the glue lacks the C-ABI exports', async () => {
      // The pinned build always exports them; a glue missing them is tampered
      // or a mismatched partial upload — a load-stage verdict.
      mockState.factory.mockResolvedValue({
        _malloc: mockState.state.malloc,
        _free: mockState.state.free,
        _heic_decode: mockState.state.heicDecode,
        // `_heic_image_count`, `_heic_decode_at`, `_heic_result_free`, and
        // `HEAPU8` are deliberately missing.
      });

      const decoder = new LibheifDecoder();
      const error = await decoder.initialize().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('decoder_init_failed');
      expect((error as HeicConverterError).message).toContain('_heic_image_count');
      expect((error as HeicConverterError).message).toContain('_heic_decode_at');
      expect((error as HeicConverterError).message).toContain('_heic_result_free');
      expect((error as HeicConverterError).message).toContain('HEAPU8');
    });

    it('retries initialization after a glue-API rejection', async () => {
      mockState.factory.mockResolvedValueOnce({});
      const decoder = new LibheifDecoder();
      await expect(decoder.initialize()).rejects.toMatchObject({ code: 'decoder_init_failed' });

      // A failed load must not poison the instance: the next attempt sees the
      // healthy default module and succeeds.
      await decoder.initialize();
      await expect(decoder.decode(new Uint8Array([1]))).rejects.toBeInstanceOf(HeicConverterError);
      expect(mockState.factory).toHaveBeenCalledTimes(2);
    });

    it('clears the faulted flag on free() so a re-initialized decoder is leaseable', async () => {
      // A fresh module means a fresh heap: the poison must not survive `free()`
      // or a re-initialized instance would be discarded by the pool forever.
      mockState.state.heicDecode.mockImplementationOnce(() => {
        throw new Error('wasm exploded');
      });
      const decoder = new LibheifDecoder();
      await decoder.initialize();
      await decoder.decode(new Uint8Array([1, 2, 3, 4])).catch(() => undefined);
      expect(isDecoderPoisoned(decoder)).toBe(true);

      decoder.free();
      expect(isDecoderPoisoned(decoder)).toBe(false);
    });
  });

  describe('Initialization races with free()', () => {
    it('should reject decode when freed while the module is loading', async () => {
      let resolveFactory: ((module: unknown) => void) | undefined;
      mockState.factory.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFactory = resolve;
          })
      );

      const decoder = new LibheifDecoder();
      const decoding = decoder.decode(new Uint8Array([1, 2, 3, 4]));
      const settled = decoding.catch((e) => e);
      await new Promise((r) => setTimeout(r, 0)); // let the glue import reach the factory

      decoder.free(); // abandons the in-flight load
      resolveFactory!(mockState.state.module);

      const error = await settled;
      expect(error.code).toBe('decode_failed');
      expect(error.message).toContain('Decoder was freed before decoding completed');
      expect(mockState.state.decode).not.toHaveBeenCalled();
    });

    it('should not clobber a newer initialization when a stale load rejects', async () => {
      let rejectFirst: ((error: unknown) => void) | undefined;
      mockState.factory
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject;
            })
        )
        .mockImplementationOnce(() => Promise.resolve(mockState.state.module));

      const decoder = new LibheifDecoder();
      const first = decoder.initialize();
      // Let the first glue import settle (factory invoked, load pending)
      // before starting the second one, mirroring real-world timing.
      await new Promise((r) => setTimeout(r, 0));
      decoder.free(); // abandons the first load
      await decoder.initialize();

      rejectFirst!(new Error('stale load failed'));
      await expect(first).rejects.toThrow('stale load failed');

      mockState.state.decode.mockReturnValue({
        width: 1,
        height: 1,
        data: new Uint8Array([0, 0, 0, 255]),
      });
      const result = await decoder.decode(new Uint8Array([1]));
      expect(result.width).toBe(1);
    });
  });
});

describe('LibheifDecoder (mocked glue) - orientation reporting', () => {
  beforeEach(() => {
    mockState.factory.mockReset();
    mockState.factory.mockResolvedValue(mockState.state.module);
    mockState.state.reset();
    mockState.state.decode.mockReset();
  });

  const decodeWith = async (orientation?: number): Promise<{ orientation?: number }> => {
    mockState.state.decode.mockReturnValue({
      width: 4,
      height: 2,
      data: new Uint8Array(4 * 2 * 4),
      ...(orientation !== undefined ? { orientation } : {}),
    });
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    return decoder.decode(new Uint8Array([1, 2, 3, 4]));
  };

  it('passes through a valid EXIF orientation', async () => {
    const decoded = await decodeWith(6);
    expect(decoded.orientation).toBe(6);
  });

  it('omits the field for identity (1) or when the header reports the default', async () => {
    expect((await decodeWith(1)).orientation).toBeUndefined();
    expect((await decodeWith()).orientation).toBeUndefined(); // mock default: 1
  });

  it('normalizes out-of-range int32 orientations to identity', async () => {
    // The header field is int32 by construction (`DataView`), so out-of-range
    // integers are the only unusable values the ABI can carry.
    for (const garbage of [0, 9, -1, 255, 2147483647]) {
      const decoded = await decodeWith(garbage);
      expect(decoded.orientation).toBeUndefined();
    }
  });
});

describe('LibheifDecoder (mocked glue) - exif reporting', () => {
  beforeEach(() => {
    mockState.factory.mockReset();
    mockState.factory.mockResolvedValue(mockState.state.module);
    mockState.state.reset();
    mockState.state.decode.mockReset();
  });

  const validBlock = (): Uint8Array =>
    new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]);

  const decodeWithExif = async (exif?: Uint8Array): Promise<{ exif?: Uint8Array }> => {
    mockState.state.decode.mockReturnValue({
      width: 4,
      height: 2,
      data: new Uint8Array(4 * 2 * 4),
      ...(exif !== undefined ? { exif } : {}),
    });
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    return decoder.decode(new Uint8Array([1, 2, 3, 4]));
  };

  it('copies a valid EXIF block out of the heap before releasing the result', async () => {
    const source = validBlock();
    const decoded = await decodeWithExif(source);

    expect(decoded.exif).toBeInstanceOf(Uint8Array);
    // The block lived in the mock heap until `_heic_result_free`: the wrapper
    // must hand back an owned copy.
    expect((decoded.exif as Uint8Array).buffer).not.toBe(mockState.state.heap.buffer);
    expect(Array.from(decoded.exif as Uint8Array)).toEqual(Array.from(source));
    // Glue-side writes afterwards cannot corrupt the consumer's block.
    mockState.state.heap.fill(0);
    expect(Array.from(decoded.exif as Uint8Array)).toEqual(Array.from(source));
  });

  it('omits the field when absent', async () => {
    expect((await decodeWithExif()).exif).toBeUndefined();
  });

  it('omits blocks too short to carry a marker plus a minimal TIFF header', async () => {
    expect((await decodeWithExif(new Uint8Array(13))).exif).toBeUndefined();
    expect((await decodeWithExif(new Uint8Array(14))).exif).toBeInstanceOf(Uint8Array);
  });
});

describe('LibheifDecoder (mocked glue) - depth decoding', () => {
  beforeEach(() => {
    mockState.factory.mockReset();
    mockState.factory.mockResolvedValue(mockState.state.module);
    mockState.state.reset();
    mockState.state.malloc.mockReset();
    mockState.state.malloc.mockImplementation(() => INPUT_SLOT);
    mockState.state.free.mockReset();
    mockState.state.depthDecode.mockReset();
    mockState.state.depthDecode.mockImplementation(mockState.state.defaultDepthDecode);
    mockState.state.depthResultFree.mockReset();
  });

  const setup = async (): Promise<LibheifDecoder> => {
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    return decoder;
  };

  it('copies an 8-bit depth plane, stride-aware, plus representation and XMP fields', async () => {
    mockState.state.depth = {
      width: 3,
      height: 2,
      bitDepth: 8,
      stride: 4,
      data: new Uint8Array([1, 2, 3, 4, 5, 6]),
      representation: 1,
      zNear: 0.2,
      zFar: 5,
      dMin: 0.3,
      dMax: 0.7,
      xmp: new TextEncoder().encode(
        '<apdi:FloatMinValue>0.3</apdi:FloatMinValue><apdi:FloatMaxValue>0.7</apdi:FloatMaxValue>' +
          '<depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>'
      ),
    };
    const decoder = await setup();
    const data = new Uint8Array([1, 2, 3, 4]);
    const depth = await decoder.decodeDepth(data);
    expect(depth).toEqual({
      width: 3,
      height: 2,
      bitDepth: 8,
      data: new Uint8Array([1, 2, 3, 4, 5, 6]),
      representation: 'uniform-disparity',
      zNear: 0.2,
      zFar: 5,
      dMin: 0.3,
      dMax: 0.7,
      scale: { floatMinValue: 0.3, floatMaxValue: 0.7 },
      simulatedAperture: 2.8,
    });
    // Owned copy, not a heap view; result freed exactly once.
    expect((depth!.data as Uint8Array).buffer).not.toBe(mockState.state.heap.buffer);
    expect(mockState.state.depthResultFree).toHaveBeenCalledTimes(1);
    expect(mockState.state.free).toHaveBeenCalledTimes(1);
  });

  it('copies 16-bit depth samples and maps every representation string', async () => {
    for (const [rep, name] of [
      [0, 'uniform-inverse-z'],
      [1, 'uniform-disparity'],
      [2, 'uniform-z'],
      [3, 'nonuniform-disparity'],
      [9, undefined],
      [-1, undefined],
    ] as const) {
      mockState.state.heap = new Uint8Array(64 * 1024);
      mockState.state.cursor = 256;
      mockState.state.module.HEAPU8 = mockState.state.heap;
      mockState.state.depth = {
        width: 2,
        height: 2,
        bitDepth: 16,
        stride: 6,
        data: new Uint16Array([10, 20, 30, 40]),
        representation: rep,
      };
      const decoder = await setup();
      const depth = await decoder.decodeDepth(new Uint8Array([1]));
      expect(depth!.bitDepth).toBe(16);
      expect(depth!.data).toBeInstanceOf(Uint16Array);
      expect(Array.from(depth!.data)).toEqual([10, 20, 30, 40]);
      expect(depth!.representation).toBe(name);
      expect(depth!.scale).toBeUndefined();
      expect(depth!.simulatedAperture).toBeUndefined();
    }
  });

  it('returns null for the empty no-depth result and frees it', async () => {
    mockState.state.depth = null;
    const decoder = await setup();
    expect(await decoder.decodeDepth(new Uint8Array([1]))).toBeNull();
    expect(mockState.state.depthResultFree).toHaveBeenCalledTimes(1);
  });

  it('maps depth error results to sanitized decode_failed and frees them', async () => {
    mockState.state.depth = 'bad\u0001detail';
    const decoder = await setup();
    const error = await decoder.decodeDepth(new Uint8Array([1, 2])).catch((e) => e);
    expect(error).toBeInstanceOf(HeicConverterError);
    expect(error.code).toBe('decode_failed');
    expect(error.message).toContain('bad detail');
    expect(error.message).toContain('2 bytes');
    expect(mockState.state.depthResultFree).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid header dimensions/bit depth defensively', async () => {
    mockState.state.depth = { width: 2, height: 0, data: new Uint8Array(0) };
    const decoder = await setup();
    await expect(decoder.decodeDepth(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'decode_failed',
    });

    mockState.state.depth = {
      width: 2,
      height: 2,
      bitDepth: 32 as unknown as 8,
      data: new Uint8Array(4),
    };
    const decoder2 = await setup();
    await expect(decoder2.decodeDepth(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'decode_failed',
    });
  });

  it('faults the instance on a null result and retires it', async () => {
    mockState.state.depthNullPtr = true;
    const decoder = await setup();
    await expect(decoder.decodeDepth(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'decode_failed',
    });
    expect(isDecoderPoisoned(decoder)).toBe(true);
  });

  it('contains progress callback throws and still releases the result', async () => {
    mockState.state.depth = {
      width: 2,
      height: 2,
      data: new Uint8Array([1, 2, 3, 4]),
    };
    mockState.state.depthDecode.mockImplementation((ptr, len) => {
      const cb = mockState.state.module.__progressCb as ((p: number) => void) | null;
      cb?.(50);
      return mockState.state.defaultDepthDecode(ptr, len);
    });
    const decoder = await setup();
    const error = await decoder
      .decodeDepth(new Uint8Array([1]), () => {
        throw new Error('host boom');
      })
      .catch((e) => e);
    expect(error).toMatchObject({ code: 'progress_callback_failed' });
    expect(mockState.state.depthResultFree).toHaveBeenCalledTimes(1);
    expect(mockState.state.free).toHaveBeenCalledTimes(1);
  });

  it('swallows cleanup faults after a successful copy', async () => {
    mockState.state.depth = { width: 1, height: 1, data: new Uint8Array([9]) };
    mockState.state.depthResultFree.mockImplementation(() => {
      throw new Error('cleanup trap');
    });
    const decoder = await setup();
    const depth = await decoder.decodeDepth(new Uint8Array([1]));
    expect(depth?.data[0]).toBe(9);
  });

  it('reports the new depth exports as required glue APIs', async () => {
    mockState.factory.mockResolvedValue({
      ...mockState.state.module,
      _heic_decode_depth: undefined,
    });
    const decoder = new LibheifDecoder();
    await expect(decoder.initialize()).rejects.toMatchObject({
      code: 'decoder_init_failed',
      message: expect.stringContaining('_heic_decode_depth'),
    });
    mockState.factory.mockResolvedValue({
      ...mockState.state.module,
      _heic_depth_result_free: undefined,
    });
    const decoder2 = new LibheifDecoder();
    await expect(decoder2.initialize()).rejects.toMatchObject({
      code: 'decoder_init_failed',
      message: expect.stringContaining('_heic_depth_result_free'),
    });
  });

  it('reuses an already-initialized module for decodeDepth', async () => {
    mockState.state.depth = { width: 1, height: 1, data: new Uint8Array([4]) };
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    await decoder.decodeDepth(new Uint8Array([1]));
    expect(mockState.factory).toHaveBeenCalledTimes(1);
  });

  it('rejects when freed while the module is loading', async () => {
    let resolveFactory: ((module: unknown) => void) | undefined;
    mockState.factory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFactory = resolve;
        })
    );

    const decoder = new LibheifDecoder();
    const decoding = decoder.decodeDepth(new Uint8Array([1, 2]));
    const settled = decoding.catch((e) => e);
    await new Promise((r) => setTimeout(r, 0)); // let the glue import reach the factory

    decoder.free(); // abandons the in-flight load
    resolveFactory!(mockState.state.module);

    const error = await settled;
    expect(error.code).toBe('decode_failed');
    expect(error.message).toContain('Decoder was freed before decoding completed');
    expect(mockState.state.depthDecode).not.toHaveBeenCalled();
  });

  it('reports an allocation failure without freeing and covers the no-input cleanup branch', async () => {
    mockState.state.malloc.mockReturnValue(0);
    const decoder = await setup();
    const error = await decoder.decodeDepth(new Uint8Array([1])).catch((e) => e);
    expect(error.code).toBe('decode_failed');
    expect(error.message).toContain('Failed to allocate');
    expect(mockState.state.free).not.toHaveBeenCalled();
  });

  it('omits scale or simulatedAperture independently when only one is present in XMP', async () => {
    mockState.state.depth = {
      width: 1,
      height: 1,
      data: new Uint8Array([1]),
      xmp: new TextEncoder().encode(
        '<depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>'
      ),
    };
    const decoder = await setup();
    const onlyAperture = await decoder.decodeDepth(new Uint8Array([1]));
    expect(onlyAperture?.scale).toBeUndefined();
    expect(onlyAperture?.simulatedAperture).toBe(2.8);

    mockState.state.depth = {
      width: 1,
      height: 1,
      data: new Uint8Array([1]),
      xmp: new TextEncoder().encode('<apdi:FloatMinValue>0.4</apdi:FloatMinValue>'),
    };
    const decoder2 = await setup();
    const onlyScale = await decoder2.decodeDepth(new Uint8Array([1]));
    expect(onlyScale?.scale).toEqual({ floatMinValue: 0.4 });
    expect(onlyScale?.simulatedAperture).toBeUndefined();
  });
});


describe('LibheifDecoder (mocked glue) - matte decoding', () => {
  const serializeMatte = (spec: {
    width?: number;
    height?: number;
    bitDepth?: number;
    stride?: number;
    data?: Uint8Array | Uint16Array;
    auxType?: string;
    error?: string;
  } | null): number => {
    const s = mockState.state;
    const base = s.cursor;
    s.cursor += 36;
    const view = new DataView(s.heap.buffer, base, 36);
    if (spec === null) {
      return base;
    }
    if (spec.error !== undefined) {
      const bytes = new TextEncoder().encode(spec.error);
      const ptr = s.cursor;
      s.heap.set(bytes, ptr);
      s.cursor += bytes.length;
      view.setUint32(28, ptr, true);
      view.setUint32(32, bytes.length, true);
      return base;
    }
    const width = spec.width ?? 2;
    const height = spec.height ?? 2;
    const bitDepth = spec.bitDepth ?? 8;
    const rowBytes = width * (bitDepth / 8);
    const stride = spec.stride ?? rowBytes;
    const planePtr = s.cursor;
    if (spec.data) {
      const raw = new Uint8Array(spec.data.buffer, spec.data.byteOffset, spec.data.byteLength);
      for (let y = 0; y < height; y++) {
        s.heap.set(raw.subarray(y * rowBytes, (y + 1) * rowBytes), planePtr + y * stride);
      }
    }
    s.cursor += stride * height;
    let auxPtr = 0;
    let auxLen = 0;
    if (spec.auxType) {
      const bytes = new TextEncoder().encode(spec.auxType);
      auxPtr = s.cursor;
      s.heap.set(bytes, auxPtr);
      s.cursor += bytes.length;
      auxLen = bytes.length;
    }
    view.setInt32(0, width, true);
    view.setInt32(4, height, true);
    view.setInt32(8, bitDepth, true);
    view.setUint32(12, planePtr, true);
    view.setUint32(16, stride, true);
    view.setUint32(20, auxPtr, true);
    view.setUint32(24, auxLen, true);
    return base;
  };

  beforeEach(() => {
    mockState.factory.mockReset();
    mockState.factory.mockResolvedValue(mockState.state.module);
    mockState.state.reset();
    let allocCount = 0;
    mockState.state.malloc.mockReset();
    mockState.state.malloc.mockImplementation(() => {
      allocCount += 1;
      return allocCount === 1 ? INPUT_SLOT : INPUT_SLOT + 128;
    });
    mockState.state.free.mockReset();
    mockState.state.matteDecode.mockReset();
    mockState.state.matteResultFree.mockReset();
  });

  it('copies 8-bit stride-padded and 16-bit tight mattes and frees auxType buffer', async () => {
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    mockState.state.matteDecode.mockImplementationOnce(() =>
      serializeMatte({
        width: 3,
        height: 2,
        bitDepth: 8,
        stride: 4,
        data: new Uint8Array([10, 20, 30, 40, 50, 60]),
        auxType: 'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
      })
    );
    const m8 = await decoder.decodeMatte(
      new Uint8Array([1, 2, 3]),
      'urn:com:apple:photo:2018:aux:portraiteffectsmatte'
    );
    expect(m8).toEqual({
      width: 3,
      height: 2,
      bitDepth: 8,
      data: new Uint8Array([10, 20, 30, 40, 50, 60]),
      auxType: 'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
    });
    expect(mockState.state.free).toHaveBeenCalledWith(INPUT_SLOT + 128);
    expect(mockState.state.matteResultFree).toHaveBeenCalledTimes(1);

    mockState.state.matteDecode.mockImplementationOnce(() =>
      serializeMatte({
        width: 2,
        height: 1,
        bitDepth: 16,
        data: new Uint16Array([1000, 60000]),
      })
    );
    const m16 = await decoder.decodeMatte(new Uint8Array([1, 2, 3]));
    expect(m16).toEqual({
      width: 2,
      height: 1,
      bitDepth: 16,
      data: new Uint16Array([1000, 60000]),
      auxType: '',
    });
  });

  it('returns null when absent and rejects errors, invalid headers, and auxType alloc failures', async () => {
    const decoder = new LibheifDecoder();
    await decoder.initialize();
    mockState.state.matteDecode.mockImplementationOnce(() => serializeMatte(null));
    expect(await decoder.decodeMatte(new Uint8Array([1, 2, 3]))).toBeNull();

    mockState.state.matteDecode.mockImplementationOnce(() => serializeMatte({ error: 'bad\x07matte' }));
    await expect(decoder.decodeMatte(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'decode_failed',
      message: expect.stringContaining('bad matte'),
    });

    mockState.state.matteDecode.mockImplementationOnce(() =>
      serializeMatte({ width: 2, height: 0, bitDepth: 7 })
    );
    await expect(decoder.decodeMatte(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'decode_failed',
      message: expect.stringContaining('2x0, bit depth 7'),
    });

    mockState.state.malloc
      .mockReset()
      .mockImplementationOnce(() => INPUT_SLOT)
      .mockImplementationOnce(() => 0);
    await expect(
      decoder.decodeMatte(new Uint8Array([1, 2, 3]), 'urn:com:apple:photo:2018:aux:portraiteffectsmatte')
    ).rejects.toMatchObject({ code: 'decode_failed' });

    // Free fault on auxType buffer is swallowed cleanly.
    mockState.state.malloc
      .mockReset()
      .mockImplementationOnce(() => INPUT_SLOT)
      .mockImplementationOnce(() => INPUT_SLOT + 128);
    mockState.state.free.mockImplementationOnce(() => {
      throw new Error('free fault');
    });
    mockState.state.matteDecode.mockImplementationOnce(() => serializeMatte(null));
    expect(
      await decoder.decodeMatte(new Uint8Array([1, 2, 3]), 'urn:com:apple:photo:2018:aux:portraiteffectsmatte')
    ).toBeNull();
  });
});
