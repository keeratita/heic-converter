import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockState, resetConvertMocks } from './helpers/convert-mocks';

// Isolated module realm: the one-shot chunk-warning closure has not been
// spent by an earlier pre-pass failure in this file, so a regression that
// fetches the lazy exif chunk for a non-EXIF target is observable here.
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
import { decodedImageWithExif } from './helpers/exif-fixtures';

describe('convertHeic - EXIF pre-pass format gate', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips the pre-pass entirely for formats whose output carries no EXIF', async () => {
    // webp/svg/avif ignore EXIF at injection; the format gate must keep the
    // pre-pass from paying the chunk fetch (or warning about it) on such targets.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decoded = decodedImageWithExif();

    for (const to of ['webp', 'svg', 'avif'] as const) {
      resetConvertMocks({ decodeImpl: async () => decoded });
      await expect(
        convertHeic(new Uint8Array([1]), { preserveExif: true, to })
      ).resolves.toBeInstanceOf(Blob);

      expect(mockState.renderAndEncodeMock, to).toHaveBeenCalledTimes(1);
      const call = mockState.renderAndEncodeMock.mock.calls[0];
      const passed = call[0] as typeof decoded;
      expect(passed, to).toBe(decoded); // pre-pass skipped: no copy, no fetch
      expect(call[6], to).toBe(true); // render-stage injection gate still carries preservation
    }
    expect(warn).not.toHaveBeenCalled();
  });
});
