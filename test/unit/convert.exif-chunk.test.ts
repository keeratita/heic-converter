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

  it('degrades a SET-only request to the unedited block and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decoded = decodedImageWithExif();
    resetConvertMocks({ decodeImpl: async () => decoded });
    const options = {
      preserveExif: true,
      exif: { set: { fNumber: 2.8 } },
    };

    await expect(convertHeic(new Uint8Array([1]), options)).resolves.toBeInstanceOf(Blob);
    await expect(convertHeic(new Uint8Array([1]), options)).resolves.toBeInstanceOf(Blob);

    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(2);
    for (const call of mockState.renderAndEncodeMock.mock.calls) {
      expect(call).toHaveLength(9);
      const passed = call[0] as typeof decoded;
      expect(passed).toBe(decoded);
      expect(passed.exif).toBe(EXIF_BLOCK);
      // No strip requested: the documented degrade-to-unedited behavior —
      // injection still runs (and degrades inside the render stage).
      expect(call[6]).toBe(true);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('dist/exif-');
  });

  it('FAILS CLOSED for a strip request: injection is withheld, not unstripped', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decoded = decodedImageWithExif();
    resetConvertMocks({ decodeImpl: async () => decoded });

    await expect(
      convertHeic(new Uint8Array([1]), {
        preserveExif: true,
        exif: { set: { fNumber: 2.8 }, strip: ['gps'] },
      })
    ).resolves.toBeInstanceOf(Blob);
    await expect(
      convertHeic(new Uint8Array([1]), { preserveExif: 'safe' })
    ).resolves.toBeInstanceOf(Blob);

    const calls = mockState.renderAndEncodeMock.mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toHaveLength(9);
      // The strip could not run — shipping the unstripped block would
      // violate the privacy contract, so injection is withheld.
      expect(call[6]).toBe(false);
      const passed = call[0] as typeof decoded;
      expect(passed.exif).toBe(EXIF_BLOCK); // unedited, just not injected
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('skips the pre-pass entirely for formats whose output carries no EXIF', async () => {
    // webp ignores EXIF at injection; the format gate must keep the pre-pass
    // from paying the chunk fetch (or warning about it) on such targets.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const decoded = decodedImageWithExif();
    resetConvertMocks({ decodeImpl: async () => decoded });

    await expect(
      convertHeic(new Uint8Array([1]), { preserveExif: true, to: 'webp' })
    ).resolves.toBeInstanceOf(Blob);

    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    const call = mockState.renderAndEncodeMock.mock.calls[0];
    const passed = call[0] as typeof decoded;
    expect(passed).toBe(decoded); // pre-pass skipped: no copy, no fetch
    expect(warn).not.toHaveBeenCalled();
  });
});
