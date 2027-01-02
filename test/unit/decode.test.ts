import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockState, resetConvertMocks } from './helpers/convert-mocks';

// decodeHeic never touches the render stage, so only the decoder barrel is
// mocked — the same seam the convert.* suites use (and the fault registry
// stays real for the same reason: the mock instances are what get marked).
vi.mock('../../src/wasm', async () => {
  const { MockLibheifDecoder } = await import('./helpers/convert-mocks');
  return { LibheifDecoder: MockLibheifDecoder };
});

import { decodeHeic, decodeHeicAll, decodeHeicDepth } from '../../src/decode';
import { decodeHeic as entryDecodeHeic, decodeHeicAll as entryDecodeHeicAll } from '../../src/index';
import type { DecodedImage } from '../../src/types';

const makeInjectedDecoder = (
  decoded: DecodedImage = { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) }
) => ({
  initialize: vi.fn(async () => undefined),
  decode: vi.fn(async () => decoded),
  free: vi.fn(() => undefined),
});

describe('decodeHeic', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('decodes with a fresh owned decoder, frees it, and returns the pixels', async () => {
    const result = await decodeHeic(new Uint8Array([1, 2, 3]));

    expect(mockState.decoderInstances).toHaveLength(1);
    const [instance] = mockState.decoderInstances;
    expect(instance.initialize).toHaveBeenCalledTimes(1);
    expect(instance.decode).toHaveBeenCalledTimes(1);
    expect(instance.free).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      width: 1,
      height: 1,
      data: new Uint8ClampedArray([0, 0, 0, 255]),
    });
  });

  it('passes the input bytes through unchanged (Uint8Array identity)', async () => {
    const bytes = new Uint8Array([9, 8, 7]);
    await decodeHeic(bytes);
    expect(mockState.decoderInstances[0].decode.mock.calls[0][0]).toBe(bytes);
  });

  it('never frees an injected decoder and creates no instance', async () => {
    const injected = makeInjectedDecoder({
      width: 2,
      height: 3,
      data: new Uint8ClampedArray(24),
    });

    const result = await decodeHeic(new Uint8Array([1]), { decoder: injected });

    expect(mockState.decoderInstances).toHaveLength(0);
    expect(injected.initialize).toHaveBeenCalledTimes(1);
    expect(injected.decode).toHaveBeenCalledTimes(1);
    expect(injected.free).not.toHaveBeenCalled();
    expect(result.width).toBe(2);
  });

  it('swallows a throwing free() — owned-decoder cleanup is best-effort', async () => {
    let throwingFree: ReturnType<typeof vi.fn> | undefined;
    resetConvertMocks({
      decodeImpl: async (_data, _onProgress, self) => {
        throwingFree = vi.fn(() => {
          throw new Error('free boom');
        });
        if (self) {
          self.free = throwingFree;
        }
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    await expect(decodeHeic(new Uint8Array([1]))).resolves.toEqual({
      width: 1,
      height: 1,
      data: expect.any(Uint8ClampedArray),
    });
    expect(throwingFree).toHaveBeenCalledTimes(1);
  });

  it('wraps an initialize failure as decoder_init_failed with the cause', async () => {
    mockState.initializeShouldThrow = true;

    await expect(decodeHeic(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'decoder_init_failed',
    });
    // The owned decoder is still freed on the failure path.
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('stringifies a non-Error initialize rejection in the wrapped message', async () => {
    // The wrapper's `String(error)` arm: a misbehaving injected decoder (or
    // a host mock) can reject with anything — the message must stay readable.
    mockState.initializeThrowValue = 'plain string failure';

    const error = await decodeHeic(new Uint8Array([1])).catch((e: unknown) => e);
    expect((error as { code: string }).code).toBe('decoder_init_failed');
    expect((error as Error).message).toContain('plain string failure');
  });

  it('propagates a decode failure unchanged and still frees the decoder', async () => {
    const boom = new Error('decode boom');
    resetConvertMocks({
      decodeImpl: async () => {
        throw boom;
      },
    });

    await expect(decodeHeic(new Uint8Array([1]))).rejects.toBe(boom);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsupported input type as invalid_input', async () => {
    await expect(decodeHeic(42 as unknown as Blob)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects a structurally invalid signal as invalid_input', async () => {
    await expect(
      decodeHeic(new Uint8Array([1]), { signal: {} as AbortSignal })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects an already-aborted signal before reading the input', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(decodeHeic(new Uint8Array([1]), { signal: controller.signal })).rejects.toMatchObject(
      { code: 'aborted' }
    );
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects when the signal aborts while the input resolves', async () => {
    const controller = new AbortController();
    // Cross-realm Blob-like input: the duck-typed resolver accepts it, and
    // the abort lands between input read and decoder creation.
    const blobLike = {
      arrayBuffer: async (): Promise<ArrayBuffer> => {
        controller.abort();
        return new Uint8Array([1]).buffer as ArrayBuffer;
      },
    };

    await expect(decodeHeic(blobLike as unknown as Blob, { signal: controller.signal })).rejects.toMatchObject(
      { code: 'aborted' }
    );
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects when the signal aborts during the decode (after it completes)', async () => {
    const controller = new AbortController();
    resetConvertMocks({
      decodeImpl: async () => {
        controller.abort();
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    await expect(
      decodeHeic(new Uint8Array([1]), { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    // Cancellation does not skip the owned-decoder cleanup.
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('withholds 100% until success and forwards live percentages', async () => {
    const seen: number[] = [];
    resetConvertMocks({
      decodeImpl: async (_data, onProgress) => {
        onProgress?.(40);
        onProgress?.(100); // withheld by the gate
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    await decodeHeic(new Uint8Array([1]), { onProgress: (p) => seen.push(p) });

    expect(seen).toEqual([40, 100]);
  });

  it('surfaces a throwing progress callback as progress_callback_failed after the decode', async () => {
    resetConvertMocks({
      decodeImpl: async (_data, onProgress) => {
        onProgress?.(40); // the host callback throws; the gate records, never rethrows here
        return { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      },
    });

    const error = await decodeHeic(new Uint8Array([1]), {
      onProgress: () => {
        throw new Error('host boom');
      },
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as { code: string }).code).toBe('progress_callback_failed');
    // The recorded failure is reported once, at completion — the decode
    // itself succeeded and the decoder was still freed.
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('treats a non-function onProgress as absent', async () => {
    await expect(
      decodeHeic(new Uint8Array([1]), { onProgress: 42 as unknown as (percent: number) => void })
    ).resolves.toEqual({
      width: 1,
      height: 1,
      data: new Uint8ClampedArray([0, 0, 0, 255]),
    });
  });
});

describe('decodeHeicDepth', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  const fakeDepth = {
    width: 1,
    height: 1,
    bitDepth: 8 as const,
    data: new Uint8Array([7]),
  };

  it('decodes depth with a fresh owned decoder and frees it', async () => {
    mockState.decodeDepthImpl = async () => fakeDepth;
    await expect(decodeHeicDepth(new Uint8Array([1]))).resolves.toBe(fakeDepth);
    expect(mockState.decoderInstances).toHaveLength(1);
    expect(mockState.decoderInstances[0].initialize).toHaveBeenCalledTimes(1);
    expect(mockState.decoderInstances[0].decodeDepth).toHaveBeenCalledTimes(1);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('propagates a depth decode error unchanged and still frees the owned decoder', async () => {
    const boom = new Error('depth boom');
    mockState.decodeDepthImpl = async () => {
      throw boom;
    };
    await expect(decodeHeicDepth(new Uint8Array([1]))).rejects.toBe(boom);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('withholds 100% and reports a throwing progress callback, freeing the decoder', async () => {
    const seen: number[] = [];
    mockState.decodeDepthImpl = async (_data, onProgress) => {
      onProgress?.(40);
      onProgress?.(100);
      return fakeDepth;
    };
    const error = await decodeHeicDepth(new Uint8Array([1]), {
      onProgress: (percent) => {
        seen.push(percent);
        if (percent === 40) throw new Error('host boom');
      },
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'progress_callback_failed' });
    expect(seen).toEqual([40]);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('rejects aborted when cancelled during the depth decode, before completion', async () => {
    const controller = new AbortController();
    mockState.decodeDepthImpl = async () => {
      controller.abort();
      return fakeDepth;
    };
    const seen: number[] = [];
    await expect(
      decodeHeicDepth(new Uint8Array([1]), {
        signal: controller.signal,
        onProgress: (percent) => seen.push(percent),
      })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(seen).toEqual([]);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('rejects aborted while input resolves before creating a decoder', async () => {
    const controller = new AbortController();
    const blobLike = {
      arrayBuffer: async (): Promise<ArrayBuffer> => {
        controller.abort();
        return new Uint8Array([1]).buffer as ArrayBuffer;
      },
    };
    await expect(
      decodeHeicDepth(blobLike as unknown as Blob, { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('validates a depth-capable decoder before reading input', async () => {
    const arrayBuffer = vi.fn();
    const blobLike = { arrayBuffer } as unknown as Blob;
    const badDecoder = {
      initialize: vi.fn(),
      decode: vi.fn(),
      decodeDepth: 'not-a-function',
      free: vi.fn(),
    };
    await expect(
      decodeHeicDepth(blobLike, { decoder: badDecoder as never })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it('treats a null injected decoder as absent and uses a fresh owned decoder', async () => {
    mockState.decodeDepthImpl = async () => fakeDepth;
    await expect(
      decodeHeicDepth(new Uint8Array([1]), { decoder: null as never })
    ).resolves.toBe(fakeDepth);
    expect(mockState.decoderInstances).toHaveLength(1);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });
});

describe('public entry wrappers', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('delegates decodeHeic and decodeHeicAll through the lazy entry façade', async () => {
    await expect(entryDecodeHeic(new Uint8Array([1]))).resolves.toMatchObject({ width: 1, height: 1 });
    await expect(entryDecodeHeicAll(new Uint8Array([2]))).resolves.toHaveLength(2);
  });
});

describe('decodeHeicAll', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('decodes every image with a fresh owned decoder and frees it', async () => {
    const images = await decodeHeicAll(new Uint8Array([1, 2, 3]));

    expect(images).toHaveLength(2); // the mock decoder's default pair
    expect(mockState.decoderInstances).toHaveLength(1);
    const [instance] = mockState.decoderInstances;
    expect(instance.initialize).toHaveBeenCalledTimes(1);
    expect(instance.decodeAll).toHaveBeenCalledTimes(1);
    expect(instance.free).toHaveBeenCalledTimes(1);
  });

  it('passes the input bytes through unchanged', async () => {
    const bytes = new Uint8Array([9, 8, 7]);
    await decodeHeicAll(bytes);
    expect(mockState.decoderInstances[0].decodeAll.mock.calls[0][0]).toBe(bytes);
  });

  it('wraps an initialize failure as decoder_init_failed and still frees', async () => {
    mockState.initializeShouldThrow = true;

    await expect(decodeHeicAll(new Uint8Array([1]))).rejects.toMatchObject({
      code: 'decoder_init_failed',
    });
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('propagates a decodeAll failure and still frees the decoder', async () => {
    const boom = new Error('multi boom');
    resetConvertMocks({
      decodeAllImpl: async () => {
        throw boom;
      },
    });

    await expect(decodeHeicAll(new Uint8Array([1]))).rejects.toBe(boom);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsupported input type as invalid_input', async () => {
    await expect(decodeHeicAll(42 as unknown as Blob)).rejects.toMatchObject({
      code: 'invalid_input',
    });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects a structurally invalid signal as invalid_input', async () => {
    await expect(
      decodeHeicAll(new Uint8Array([1]), { signal: {} as AbortSignal })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects an already-aborted signal before reading the input', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      decodeHeicAll(new Uint8Array([1]), { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('rejects when the signal aborts during the multi-image decode', async () => {
    const controller = new AbortController();
    resetConvertMocks({
      decodeAllImpl: async () => {
        controller.abort();
        return [{ width: 1, height: 1, data: new Uint8ClampedArray(4) }];
      },
    });

    await expect(
      decodeHeicAll(new Uint8Array([1]), { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    // Cancellation does not skip the owned-decoder cleanup.
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('withholds 100% until the whole container succeeds', async () => {
    const seen: number[] = [];
    resetConvertMocks({
      decodeAllImpl: async (_data, onProgress) => {
        onProgress?.(50); // a live mid-container percentage
        return [{ width: 1, height: 1, data: new Uint8ClampedArray(4) }];
      },
    });

    await decodeHeicAll(new Uint8Array([1]), { onProgress: (p) => seen.push(p) });

    expect(seen).toEqual([50, 100]);
  });

  it('surfaces a throwing progress callback as progress_callback_failed', async () => {
    resetConvertMocks({
      decodeAllImpl: async (_data, onProgress) => {
        onProgress?.(50); // the gate records the host throw; the loop continues
        return [{ width: 1, height: 1, data: new Uint8ClampedArray(4) }];
      },
    });

    const error = await decodeHeicAll(new Uint8Array([1]), {
      onProgress: () => {
        throw new Error('host boom');
      },
    }).catch((e: unknown) => e);

    expect((error as { code: string }).code).toBe('progress_callback_failed');
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('stringifies a non-Error initialize rejection in the wrapped message', async () => {
    // The multi-image entry wraps initialize failures the same way; the
    // `String(error)` arm needs its own coverage here (the single-image
    // suite pins the same contract for `decodeHeic`).
    mockState.initializeThrowValue = 'plain string failure';

    const error = await decodeHeicAll(new Uint8Array([1])).catch((e: unknown) => e);
    expect((error as { code: string }).code).toBe('decoder_init_failed');
    expect((error as Error).message).toContain('plain string failure');
  });

  it('treats a non-function onProgress as absent', async () => {
    const images = await decodeHeicAll(new Uint8Array([1]), {
      onProgress: 42 as unknown as (percent: number) => void,
    });
    expect(images).toHaveLength(2);
  });

  it('threads the signal into decodeAll for image-boundary cancellation', async () => {
    const controller = new AbortController();
    await decodeHeicAll(new Uint8Array([1]), { signal: controller.signal });
    expect(mockState.decoderInstances[0].decodeAll.mock.calls[0][2]).toBe(controller.signal);
  });

  it('ignores a runtime-injected decoder and always owns a fresh LibheifDecoder', async () => {
    // DecodeAllOptions has no decoder field, but unsound callers could still
    // pass one; the multi-image surface must ignore it and own its instance.
    const injected = {
      initialize: vi.fn(async () => undefined),
      decode: vi.fn(),
      decodeAll: vi.fn(),
      free: vi.fn(),
    };

    const images = await decodeHeicAll(new Uint8Array([1]), { decoder: injected } as never);

    expect(images).toHaveLength(2);
    expect(mockState.decoderInstances).toHaveLength(1);
    expect(mockState.decoderInstances[0].decodeAll).toHaveBeenCalledTimes(1);
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
    expect(injected.initialize).not.toHaveBeenCalled();
    expect(injected.decodeAll).not.toHaveBeenCalled();
    expect(injected.free).not.toHaveBeenCalled();
  });
});
