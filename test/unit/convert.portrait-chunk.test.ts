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

vi.mock('../../src/render/portrait', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/portrait-XXXX.mjs');
});

import { convertHeic } from '../../src/index';

const INPUT = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

describe('convertHeic portrait chunk load failure', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('maps a failed portrait renderer chunk fetch to typed module_load_failed', async () => {
    mockState.decodeDepthImpl = async () => ({
      width: 2,
      height: 2,
      bitDepth: 8,
      data: new Uint8Array([0, 0, 0, 0]),
    });
    const error = await convertHeic(INPUT, { portrait: { aperture: 2 } }).catch((e) => e);
    expect(error).toMatchObject({ code: 'module_load_failed' });
    expect(error.message).toContain('dist/portrait-*.mjs');
    expect(error.cause).toBeInstanceOf(Error);
    expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
    expect(mockState.decoderInstances[0].free).toHaveBeenCalled();
  });
});
