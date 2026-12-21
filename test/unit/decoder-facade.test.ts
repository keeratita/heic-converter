import { describe, expect, it, vi } from 'vitest';

/**
 * The public `LibheifDecoder` is a lazy facade over `src/wasm/wrapper`. This
 * file pins the chunk-fetch failure path (retryable, same as a failed WASM
 * module load in the real class) without touching the real WASM suite.
 */
const state = vi.hoisted(() => ({ fail: true }));

vi.mock('../../src/wasm/wrapper', () => {
  if (state.fail) {
    throw new Error('simulated wrapper chunk load failure');
  }
  return {
    LibheifDecoder: class {
      static instances = 0;
      options: unknown;
      constructor(options?: unknown) {
        this.options = options;
      }
      async initialize(): Promise<void> {}
      async decode(data: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray }> {
        return { width: data.length, height: 1, data: new Uint8ClampedArray(4) };
      }
      async decodeAll(data: Uint8Array): Promise<Array<{ width: number; height: number; data: Uint8ClampedArray }>> {
        return [{ width: data.length, height: 1, data: new Uint8ClampedArray(4) }];
      }
      async decodeDepth(data: Uint8Array): Promise<{
        width: number;
        height: number;
        bitDepth: 8;
        data: Uint8Array;
      }> {
        return { width: data.length, height: 1, bitDepth: 8, data: new Uint8Array([data.length]) };
      }
      free(): void {}
    },
  };
});

import { LibheifDecoder } from '../../src/index';

describe('LibheifDecoder lazy facade', () => {
  it('surfaces a failed wrapper-chunk load and retries on the next call', async () => {
    const decoder = new LibheifDecoder();
    await expect(decoder.initialize()).rejects.toThrow();

    state.fail = false;
    await expect(decoder.initialize()).resolves.toBeUndefined();
    await expect(decoder.decode(new Uint8Array([1, 2]))).resolves.toMatchObject({ width: 2, height: 1 });
    await expect(decoder.decodeAll(new Uint8Array([1, 2, 3]))).resolves.toHaveLength(1);
    await expect(decoder.decodeDepth(new Uint8Array([1, 2, 3, 4]))).resolves.toMatchObject({
      width: 4,
      height: 1,
      bitDepth: 8,
    });
    decoder.free();
  });

  it('rejects decodeDepth when free() runs during the lazy chunk load', async () => {
    state.fail = false;
    const decoder = new LibheifDecoder();
    const pending = decoder.decodeDepth(new Uint8Array([1, 2]));
    decoder.free();
    await expect(pending).rejects.toMatchObject({
      code: 'decode_failed',
      message: 'Decoder was freed before decoding completed; call initialize() again.',
    });
  });
});
