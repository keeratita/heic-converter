import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockState, resetConvertMocks } from './helpers/convert-mocks';

// decodeHeic never touches the render stage, so only the decoder barrel is
// mocked — the same seam the convert.* suites use (and the fault registry
// stays real for the same reason: the mock instances are what get marked).
vi.mock('../../src/wasm', async () => {
  const { MockLibheifDecoder } = await import('./helpers/convert-mocks');
  return { LibheifDecoder: MockLibheifDecoder };
});

import { decodeHeic } from '../../src/decode';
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
