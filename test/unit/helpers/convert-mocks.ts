import { expect, vi } from 'vitest';
import { HeicConverterError } from '../../../src/errors';
import type { DecodedDepth, DecodedImage } from '../../../src/types';
import type { renderAndEncode } from '../../../src/render/canvas';

/**
 * Shared mock harness for the `convert.*` unit tests.
 *
 * - Vitest isolates modules per test file, so the module-level `mockState`
 *   below is fresh for each suite.
 * - `vi.mock` factories are hoisted above static imports, so the wiring must
 *   `await import()` this module from inside the factory — see
 *   `convert.many.test.ts` for the canonical setup.
 */

export type DecodeImpl = (
  data: Uint8Array,
  onProgress?: (percent: number) => void,
  /**
   * The mock instance running this decode — a fault marks the *instance*, so
   * pool-fault tests need this handle for the real `markFaulted` registry.
   */
  self?: MockDecoderInstance
) => Promise<DecodedImage>;

/** The multi-image sibling: `LibheifDecoder.decodeAll`'s shape, typed so a mock that drifts from it fails here. */
export type DecodeAllImpl = (
  data: Uint8Array,
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
) => Promise<DecodedImage[]>;

export type DecodeDepthImpl = (
  data: Uint8Array,
  onProgress?: (percent: number) => void
) => Promise<DecodedDepth | null>;

export interface MockDecoderInstance {
  initialize: ReturnType<typeof vi.fn>;
  decode: ReturnType<typeof vi.fn>;
  decodeDepth: ReturnType<typeof vi.fn>;
  decodeAll: ReturnType<typeof vi.fn>;
  free: ReturnType<typeof vi.fn>;
}

interface ConvertMockState {
  renderAndEncodeMock: ReturnType<typeof vi.fn>;
  assertEncodeEnvironmentMock: ReturnType<typeof vi.fn>;
  assertEncodeCapabilityMock: ReturnType<typeof vi.fn>;
  assertBackgroundColorMock: ReturnType<typeof vi.fn>;
  defaultDecodedImage: DecodedImage;
  decoderInstances: MockDecoderInstance[];
  decodeImpl: DecodeImpl | null;
  decodeDepthImpl: DecodeDepthImpl | null;
  decodeAllImpl: DecodeAllImpl | null;
  initializeShouldThrow: boolean;
  initializeThrowValue: unknown;
}

const defaultBlob = (): Blob => new Blob(['converted'], { type: 'image/png' });

export const mockState: ConvertMockState = {
  // renderAndEncode's signature is (decoded, format, quality, resize, applyOrientation,
  // crop, preserveExif, maxBytes, signal) — call-shape assertions in the convert.*
  // suites pin all nine; the trailing `undefined, undefined` pair is maxBytes/signal
  // unset, which is what every conversion in those suites passes.
  renderAndEncodeMock: vi.fn(async () => defaultBlob()),
  assertEncodeEnvironmentMock: vi.fn(),
  assertEncodeCapabilityMock: vi.fn(),
  assertBackgroundColorMock: vi.fn(),
  defaultDecodedImage: {
    width: 1,
    height: 1,
    data: new Uint8ClampedArray([0, 0, 0, 255]),
  },
  decoderInstances: [],
  decodeImpl: null,
  decodeDepthImpl: null,
  decodeAllImpl: null,
  initializeShouldThrow: false,
  initializeThrowValue: null,
};

/** Mock of `LibheifDecoder` used by the `vi.mock('../../src/wasm')` factory. */
export class MockLibheifDecoder {
  initialize = vi.fn(async (): Promise<void> => {
    if (mockState.initializeThrowValue !== null) {
      throw mockState.initializeThrowValue;
    }
    if (mockState.initializeShouldThrow) {
      throw new Error('Init failed');
    }
  });
  decode = vi.fn(async (data: Uint8Array, onProgress?: (percent: number) => void) => {
    if (mockState.decodeImpl) {
      return mockState.decodeImpl(data, onProgress, this as unknown as MockDecoderInstance);
    }
    onProgress?.(100);
    return {
      ...mockState.defaultDecodedImage,
      data: new Uint8ClampedArray(mockState.defaultDecodedImage.data),
    } satisfies DecodedImage;
  });
  // The multi-image surface: default resolves two copies of the default
  // image; suites override via `mockState.decodeAllImpl` (abort/failure/
  // progress scenarios).
  decodeDepth = vi.fn(
    async (data: Uint8Array, onProgress?: (percent: number) => void) => {
      if (mockState.decodeDepthImpl) {
        return mockState.decodeDepthImpl(data, onProgress);
      }
      return null;
    }
  );
  // The multi-image surface: default resolves two copies of the default
  // image; suites override via `mockState.decodeAllImpl` (abort/failure/
  // progress scenarios).
  decodeAll = vi.fn(
    async (
      data: Uint8Array,
      onProgress?: (percent: number) => void,
      signal?: AbortSignal
    ) => {
      if (mockState.decodeAllImpl) {
        return mockState.decodeAllImpl(data, onProgress, signal);
      }
      onProgress?.(100);
      return [
        {
          ...mockState.defaultDecodedImage,
          data: new Uint8ClampedArray(mockState.defaultDecodedImage.data),
        },
        {
          ...mockState.defaultDecodedImage,
          data: new Uint8ClampedArray(mockState.defaultDecodedImage.data),
        },
      ] satisfies DecodedImage[];
    }
  );
  free = vi.fn(() => undefined);

  constructor() {
    mockState.decoderInstances.push(this as unknown as MockDecoderInstance);
  }
}

interface NativeMockState {
  refused: boolean;
  instances: MockDecoderInstance[];
  decodeShouldThrow: boolean;
  initializeShouldThrow: boolean;
  // When set, replaces the mock initialize (abort-timing scenarios).
  initializeImpl: (() => Promise<void>) | null;
  // When set, replaces the mock decode entirely (abort/delay scenarios).
  decodeImpl: (() => Promise<DecodedImage>) | null;
  isRefused: ReturnType<typeof vi.fn>;
  markRefused: ReturnType<typeof vi.fn>;
}

/** State for the `vi.mock('../../src/wasm/native')` factory; tests pre-seed `refused`. */
export const nativeMockState: NativeMockState = {
  refused: false,
  instances: [],
  decodeShouldThrow: false,
  initializeShouldThrow: false,
  initializeImpl: null,
  decodeImpl: null,
  isRefused: vi.fn(() => nativeMockState.refused),
  markRefused: vi.fn(() => {
    nativeMockState.refused = true;
  }),
};

/** Mock of `NativeHeicDecoder` used by the `vi.mock('../../src/wasm/native')` factory. */
export class MockNativeHeicDecoder {
  initialize = vi.fn(async (): Promise<void> => {
    if (nativeMockState.initializeImpl) {
      return nativeMockState.initializeImpl();
    }
    if (nativeMockState.initializeShouldThrow) {
      throw new Error('Native HEIC decoding is unavailable in this environment.');
    }
  });
  decode = vi.fn(async (): Promise<DecodedImage> => {
    if (nativeMockState.decodeImpl) {
      return nativeMockState.decodeImpl();
    }
    if (nativeMockState.decodeShouldThrow) {
      throw new Error('createImageBitmap refused the HEIC');
    }
    return {
      ...mockState.defaultDecodedImage,
      data: new Uint8ClampedArray(mockState.defaultDecodedImage.data),
    } satisfies DecodedImage;
  });
  free = vi.fn(() => undefined);

  constructor() {
    nativeMockState.instances.push(this as unknown as MockDecoderInstance);
  }
}

/**
 * Reset all mock state between tests. Pass `overrides` for suites with
 * custom render/decode behavior (the custom implementation becomes the
 * default for that suite's tests).
 */
export function resetConvertMocks(overrides?: {
  // Typed as the real signature so a mock that drifts from it fails here.
  renderAndEncode?: (...args: Parameters<typeof renderAndEncode>) => Promise<Blob>;
  decodeImpl?: DecodeImpl;
  decodeDepthImpl?: DecodeDepthImpl;
  decodeAllImpl?: DecodeAllImpl;
  decodedImage?: DecodedImage;
}): void {
  mockState.renderAndEncodeMock.mockReset();
  mockState.renderAndEncodeMock.mockImplementation(overrides?.renderAndEncode ?? (async () => defaultBlob()));
  mockState.assertEncodeEnvironmentMock.mockReset();
  mockState.assertEncodeCapabilityMock.mockReset();
  mockState.assertBackgroundColorMock.mockReset();
  mockState.decoderInstances.length = 0;
  mockState.decodeImpl = overrides?.decodeImpl ?? null;
  mockState.decodeDepthImpl = overrides?.decodeDepthImpl ?? null;
  mockState.decodeAllImpl = overrides?.decodeAllImpl ?? null;
  mockState.initializeShouldThrow = false;
  mockState.initializeThrowValue = null;
  nativeMockState.refused = false;
  nativeMockState.instances.length = 0;
  nativeMockState.decodeShouldThrow = false;
  nativeMockState.initializeShouldThrow = false;
  nativeMockState.initializeImpl = null;
  nativeMockState.decodeImpl = null;
  nativeMockState.isRefused.mockClear();
  nativeMockState.markRefused.mockClear();
  if (overrides?.decodedImage) {
    mockState.defaultDecodedImage = overrides.decodedImage;
  }
}

/**
 * The caller's options object doubles as the resize carrier — `src/index.ts`
 * hands it to `renderAndEncode` as the 4th argument and `validateResize` reads
 * only `maxWidth`/`maxHeight`/`scale`, so none may carry an effective value
 * when no resize is requested. Check per key: `expect.not.objectContaining`
 * only fails when all three keys are present, so a single-knob leak slips
 * through it.
 */
export function expectNoEffectiveResize(carrier: unknown): void {
  const carrierObject = (carrier ?? {}) as Record<string, unknown>;
  for (const knob of ['maxWidth', 'maxHeight', 'scale'] as const) {
    expect(carrierObject[knob], `resize carrier must not carry an effective ${knob}`).toBeUndefined();
  }
}

/**
 * The shared "rejected before decode" assertion for the convert suites: a
 * typed error with the expected code (plus an optional message pattern), zero
 * decoder instances, and zero render calls. Extracted from two copies that had
 * already drifted in assertion style.
 */
export async function expectRejectedUpFront(
  promise: Promise<unknown>,
  code: string,
  messagePart?: RegExp
): Promise<void> {
  const error = await promise.catch((e) => e);
  expect(error).toBeInstanceOf(HeicConverterError);
  expect((error as HeicConverterError).code).toBe(code);
  if (messagePart) {
    expect((error as Error).message).toMatch(messagePart);
  }
  expect(mockState.decoderInstances).toHaveLength(0);
  expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
}
