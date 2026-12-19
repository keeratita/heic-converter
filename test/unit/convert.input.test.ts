import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockState, resetConvertMocks } from './helpers/convert-mocks';

vi.mock('../../src/render/canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/canvas')>();
  const { mockState } = await import('./helpers/convert-mocks');
  return {
    ...actual,
    renderAndEncode: mockState.renderAndEncodeMock,
    assertEncodeEnvironment: mockState.assertEncodeEnvironmentMock,
    assertEncodeCapability: mockState.assertEncodeCapabilityMock,
    assertBackgroundColor: mockState.assertBackgroundColorMock,
  };
});

vi.mock('../../src/wasm', async () => {
  const { MockLibheifDecoder } = await import('./helpers/convert-mocks');
  return { LibheifDecoder: MockLibheifDecoder };
});

import { convertHeic } from '../../src/index';

describe('convertHeic - Input Types', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('should normalize ArrayBuffer input and use default output options', async () => {
    const input = new Uint8Array([1, 2, 3, 4]).buffer;

    const result = await convertHeic(input);

    expect(result).toBeInstanceOf(Blob);
    expect(mockState.decoderInstances).toHaveLength(1);
    expect(mockState.decoderInstances[0].initialize).toHaveBeenCalledTimes(1);
    expect(mockState.decoderInstances[0].decode).toHaveBeenCalledTimes(1);

    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(decodedInput).toBeInstanceOf(Uint8Array);
    expect(Array.from(decodedInput)).toEqual([1, 2, 3, 4]);

    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1, height: 1 }),
      'jpeg',
      0.92,
      undefined,
      true,
      undefined,
    false,
      undefined,
      undefined,
    );
  });

  it('should convert Blob input and forward format, quality, and progress callback', async () => {
    const progress = vi.fn();
    const inputBlob = new Blob([new Uint8Array([8, 9, 10])], {
      type: 'image/heic',
    });

    await convertHeic(inputBlob, {
      to: 'png',
      quality: 0.5,
      onProgress: progress,
    });

    expect(mockState.decoderInstances).toHaveLength(1);
    const [decodeInput, decodeProgress] = mockState.decoderInstances[0].decode.mock.calls[0];
    expect(decodeInput).toBeInstanceOf(Uint8Array);
    // `decode()` receives the library's normalizing wrapper around the user
    // callback, so assert the user callback got the percent.
    expect(decodeProgress).toBeInstanceOf(Function);
    decodeProgress(100);
    expect(progress).toHaveBeenCalledWith(100);
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledWith(
      expect.objectContaining({ width: 1, height: 1 }),
      'png',
      0.5,
      // The caller's options object is the resize carrier (arg 4); validateResize
      // reads the resize keys off it; no resize set here.
      expect.objectContaining({ to: 'png', quality: 0.5 }),
      true,
      undefined,
    false,
      undefined,
      undefined,
    );
  });

  it('should normalize out-of-range progress values and gate 100% on success', async () => {
    const progress = vi.fn();
    resetConvertMocks({
      decodeImpl: async (_data, onProgress) => {
        onProgress?.(150); // clamps to 100, but 100% is withheld
        onProgress?.(-20); // -> 0
        onProgress?.(Number.NaN); // -> 0
        onProgress?.(100); // end-of-decode value: also withheld
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    await convertHeic(new Uint8Array([1]), { onProgress: progress });

    // Only the clamped sub-100 values pass through during decode; the final
    // 100% is emitted once, after the conversion succeeded.
    expect(progress.mock.calls.map(([percent]) => percent)).toEqual([0, 0, 100]);
  });

  it('should surface a throwing onProgress as progress_callback_failed', async () => {
    resetConvertMocks({
      decodeImpl: async (_data, onProgress) => {
        onProgress?.(50);
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });
    const hostError = new Error('progress host exploded');

    const error = await convertHeic(new Uint8Array([1]), {
      onProgress: () => {
        throw hostError;
      },
    }).catch((e) => e);

    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('progress host exploded');
    expect(error.cause).toBe(hostError);
    // The owned decoder is still released despite the callback failure.
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('should surface a throw from the final 100% callback', async () => {
    const error = await convertHeic(new Uint8Array([1]), {
      onProgress: (percent) => {
        if (percent >= 100) {
          throw new Error('late crash');
        }
      },
    }).catch((e) => e);

    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('late crash');
  });

  it('should stringify a non-Error throw from the final 100% callback', async () => {
    // Hosts can throw non-Error values; the message must still name them.
    const error = await convertHeic(new Uint8Array([1]), {
      onProgress: (percent) => {
        if (percent >= 100) {
          throw 'late string crash';
        }
      },
    }).catch((e) => e);

    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('late string crash');
    expect(error.cause).toBe('late string crash');
  });

  it('should stringify a non-Error throw recorded mid-decode and surface it at completion', async () => {
    resetConvertMocks({
      decodeImpl: async (_data, onProgress) => {
        onProgress?.(50);
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    // Mid-decode throws are recorded, not thrown, so the conversion can
    // finish; the recorded non-Error must be stringified at `complete()`.
    const error = await convertHeic(new Uint8Array([1]), {
      onProgress: (percent) => {
        if (percent < 100) {
          throw 'mid-decode string';
        }
      },
    }).catch((e) => e);

    expect(error.code).toBe('progress_callback_failed');
    expect(error.message).toContain('mid-decode string');
    expect(error.cause).toBe('mid-decode string');
  });

  it('should throw on unsupported input type', async () => {
    const invalidInput = { foo: 'bar' } as unknown as Uint8Array;

    await expect(convertHeic(invalidInput)).rejects.toThrow(
      'Unsupported input type. Expected Blob (incl. File), ArrayBuffer, or ArrayBufferView.',
    );
  });

  it('should tag unsupported input errors with the invalid_input code', async () => {
    const invalidInput = { foo: 'bar' } as unknown as Uint8Array;

    await expect(convertHeic(invalidInput)).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('should handle File input correctly', async () => {
    const mockFile = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/heic' });
    (mockFile as any).name = 'test.heic';

    const result = await convertHeic(mockFile as File);

    expect(result).toBeInstanceOf(Blob);
    expect(mockState.decoderInstances).toHaveLength(1);
  });

  it('should accept cross-realm Blob-likes via duck typing', async () => {
    // A Blob from another realm fails `instanceof Blob` but exposes
    // `arrayBuffer()`; the library must still accept it.
    const crossRealmBlobLike = {
      arrayBuffer: async () => new Uint8Array([4, 5, 6]).buffer,
    } as unknown as Blob;

    const result = await convertHeic(crossRealmBlobLike);

    expect(result).toBeInstanceOf(Blob);
    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(Array.from(decodedInput)).toEqual([4, 5, 6]);
  });

  it('should reject blob-likes whose arrayBuffer() resolves to a non-ArrayBuffer', async () => {
    // Duck typing accepts any object with `arrayBuffer()`; a non-ArrayBuffer
    // resolution must fall through to the unsupported-type error instead of
    // decoding undefined.
    const brokenBlobLike = {
      arrayBuffer: async () => 'not-an-arraybuffer',
    } as unknown as Blob;

    const error = await convertHeic(brokenBlobLike).catch((e) => e);
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('Unsupported input type');
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('should accept SharedArrayBuffer-backed views', async () => {
    let seen: Uint8Array | undefined;
    resetConvertMocks({
      decodeImpl: async (data) => {
        seen = data;
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });
    const view = new Uint8Array(new SharedArrayBuffer(4));
    view.set([1, 2, 3, 4]);

    await convertHeic(view);

    expect(Array.from(seen ?? [])).toEqual([1, 2, 3, 4]);
  });

  it('should reject a raw SharedArrayBuffer (not a view)', async () => {
    const error = await convertHeic(new SharedArrayBuffer(4) as never, {}).catch((e) => e);
    expect(error.code).toBe('invalid_input');
  });

  it('should accept other ArrayBufferViews (DataView)', async () => {
    const view = new DataView(new ArrayBuffer(3));
    view.setUint8(0, 7);
    view.setUint8(1, 8);
    view.setUint8(2, 9);

    // No cast: `HeicInput` declares `ArrayBufferView`, so the typecheck itself
    // pins that `DataView` is a supported input surface.
    const result = await convertHeic(view);

    expect(result).toBeInstanceOf(Blob);
    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(Array.from(decodedInput)).toEqual([7, 8, 9]);
  });

  it('reads non-Uint8Array views by byteOffset/byteLength (Uint16Array)', async () => {
    // The contract is the view's raw byte range: no element reinterpretation,
    // no leading/trailing bytes from the backing buffer.
    const buffer = new ArrayBuffer(8);
    new Uint8Array(buffer).set([0, 0, 1, 2, 3, 4, 0, 0]);
    const view = new Uint16Array(buffer, 2, 2); // bytes 2..6 = [1, 2, 3, 4]

    await convertHeic(view);

    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(Array.from(decodedInput)).toEqual([1, 2, 3, 4]);
  });

  it('should handle Uint8Array input directly without conversion', async () => {
    const input = new Uint8Array([10, 20, 30, 40, 50]);

    await convertHeic(input);

    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(decodedInput).toBeInstanceOf(Uint8Array);
    expect(Array.from(decodedInput)).toEqual([10, 20, 30, 40, 50]);
    // Fast path: the `Uint8Array` is handed to `decode()` without a copy.
    expect(decodedInput).toBe(input);
  });

  it('should handle ArrayBuffer input correctly', async () => {
    const arrayBuffer = new ArrayBuffer(10);
    const uint8View = new Uint8Array(arrayBuffer);
    for (let i = 0; i < 10; i++) {
      uint8View[i] = i;
    }

    await convertHeic(arrayBuffer);

    const decodedInput = mockState.decoderInstances[0].decode.mock.calls[0][0];
    expect(decodedInput).toBeInstanceOf(Uint8Array);
    expect(Array.from(decodedInput)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('should handle empty Blob input', async () => {
    const emptyBlob = new Blob([]);
    const result = await convertHeic(emptyBlob);
    expect(result).toBeInstanceOf(Blob);
  });

  it('should handle empty ArrayBuffer input', async () => {
    const emptyBuffer = new ArrayBuffer(0);
    const result = await convertHeic(emptyBuffer);
    expect(result).toBeInstanceOf(Blob);
  });

  it('should handle empty Uint8Array input', async () => {
    const emptyArray = new Uint8Array([]);
    const result = await convertHeic(emptyArray);
    expect(result).toBeInstanceOf(Blob);
  });

  it('should handle very large ArrayBuffer', async () => {
    const largeBuffer = new ArrayBuffer(10000000); // 10MB
    const view = new Uint8Array(largeBuffer);
    view.fill(0);

    const result = await convertHeic(largeBuffer);
    expect(result).toBeInstanceOf(Blob);
  });

  it('should handle Blob with custom type', async () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'application/octet-stream' });
    const result = await convertHeic(blob);
    expect(result).toBeInstanceOf(Blob);
  });

  it('should handle File-like object', async () => {
    const fileLike = new Blob([new Uint8Array([1, 2, 3])]);
    (fileLike as any).name = 'test.heic';
    (fileLike as any).lastModified = Date.now();

    const result = await convertHeic(fileLike as File);
    expect(result).toBeInstanceOf(Blob);
  });
});
