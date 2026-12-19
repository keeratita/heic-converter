import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockState, resetConvertMocks } from './helpers/convert-mocks';

// The EXIF writers are a lazy chunk; when it cannot be fetched the pre-render
// edit pass must degrade to the unedited block (and the injector then emits
// the same single warning), not reject the conversion.
vi.mock('../../src/render/exif', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/exif-XXXX.js');
});

vi.mock('../../src/render/canvas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/render/canvas')>();
  const { mockState: state } = await import('./helpers/convert-mocks');
  return {
    ...actual,
    renderAndEncode: state.renderAndEncodeMock,
    assertEncodeEnvironment: state.assertEncodeEnvironmentMock,
    assertEncodeCapability: state.assertEncodeCapabilityMock,
    assertBackgroundColor: state.assertBackgroundColorMock,
  };
});

vi.mock('../../src/wasm', async () => {
  const { MockLibheifDecoder } = await import('./helpers/convert-mocks');
  return { LibheifDecoder: MockLibheifDecoder };
});

import { convertHeic } from '../../src/index';
import { __resetExifChunkWarning } from '../../src/render/canvas';
import { EXIF_BLOCK, decodedImageWithExif } from './helpers/exif-fixtures';

describe('convertHeic - EXIF edit pre-pass when the EXIF chunk cannot be loaded', () => {
  beforeEach(() => {
    resetConvertMocks();
    __resetExifChunkWarning();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('converts with the unedited EXIF block and warns once across conversions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decoded = decodedImageWithExif();
    resetConvertMocks({ decodeImpl: async () => decoded });
    const options = {
      preserveExif: true,
      exif: { set: { fNumber: 2.8 }, strip: ['gps' as const] },
    };

    await expect(convertHeic(new Uint8Array([1]), options)).resolves.toBeInstanceOf(Blob);
    await expect(convertHeic(new Uint8Array([1]), options)).resolves.toBeInstanceOf(Blob);

    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(2);
    for (const call of mockState.renderAndEncodeMock.mock.calls) {
      expect(call).toHaveLength(9);
      const passed = call[0] as typeof decoded;
      expect(passed).toBe(decoded);
      expect(passed.exif).toBe(EXIF_BLOCK);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('dist/exif-');
  });
});
