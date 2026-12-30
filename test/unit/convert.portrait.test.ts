import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HeicConverterError } from '../../src/errors';
import type { DecodedDepth, DecodedImage, IHeicDecoder } from '../../src/types';
import {
  mockState,
  nativeMockState,
  resetConvertMocks,
} from './helpers/convert-mocks';

const portraitMock = vi.hoisted(() => ({
  apply: vi.fn(
    (
      image: { data: Uint8ClampedArray; width: number; height: number },
      depth: DecodedDepth,
      options: { aperture: number }
    ) => {
      void depth;
      void options;
      const out = new Uint8ClampedArray(image.data);
      out[0] = 222;
      return out;
    }
  ),
  webglRender: vi.fn<() => Uint8ClampedArray | null>(() => null),
}));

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

vi.mock('../../src/wasm/native', async () => {
  const h = await import('./helpers/convert-mocks');
  return {
    NativeHeicDecoder: h.MockNativeHeicDecoder,
    isNativeHeicRefused: h.nativeMockState.isRefused,
    markNativeHeicRefused: h.nativeMockState.markRefused,
    __resetNativeHeicProbe: vi.fn(),
  };
});

vi.mock('../../src/render/portrait', () => ({
  applyPortraitBlur: portraitMock.apply,
}));

vi.mock('../../src/render/portrait-webgl', () => ({
  renderPortraitWebGL: portraitMock.webglRender,
}));

import { convertHeic, convertMany } from '../../src/index';

const INPUT = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

const DEPTH: DecodedDepth = {
  width: 2,
  height: 2,
  bitDepth: 8,
  data: new Uint8Array([0, 51, 102, 255]),
  representation: 'uniform-disparity',
  scale: { intMinValue: 0, intMaxValue: 255, floatMinValue: 0.3, floatMaxValue: 0.7 },
};

describe('convertHeic - portrait option', () => {
  beforeEach(() => {
    resetConvertMocks();
    portraitMock.apply.mockClear();
    portraitMock.webglRender.mockReset();
    portraitMock.webglRender.mockReturnValue(null);
  });

  it('rejects invalid portrait option values up front before decoder work', async () => {
    for (const portrait of [
      null,
      [],
      'portrait',
      42,
      {},
      { aperture: '2' },
      { aperture: NaN },
      { aperture: Infinity },
      { aperture: 1.39 },
      { aperture: 16.01 },
    ]) {
      await expect(
        convertHeic(INPUT, { portrait: portrait as unknown as { aperture: number } })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(mockState.decoderInstances).toHaveLength(0);
    expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
  });

  it('rejects an injected decoder without decodeDepth before initializing it', async () => {
    const initialize = vi.fn();
    const decoder: IHeicDecoder = {
      initialize,
      decode: vi.fn(),
      free: vi.fn(),
    };
    await expect(
      convertHeic(INPUT, { portrait: { aperture: 2 }, decoder })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(initialize).not.toHaveBeenCalled();

    const nonFunction = {
      initialize,
      decode: vi.fn(),
      decodeDepth: 'not-a-function',
      free: vi.fn(),
    } as unknown as IHeicDecoder;
    await expect(
      convertHeic(INPUT, { portrait: { aperture: 2 }, decoder: nonFunction })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(initialize).not.toHaveBeenCalled();
  });

  it('treats a null decoder as absent for portrait instead of throwing TypeError', async () => {
    mockState.decodeDepthImpl = async () => DEPTH;
    mockState.decodeImpl = async () => ({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray(16),
    });
    await expect(
      convertHeic(INPUT, {
        portrait: { aperture: 2 },
        decoder: null as unknown as IHeicDecoder,
      })
    ).resolves.toBeInstanceOf(Blob);
    expect(mockState.decoderInstances).toHaveLength(1);
  });

  it('aborts during primary decode without launching the depth decode', async () => {
    const controller = new AbortController();
    mockState.decodeImpl = async () => {
      controller.abort();
      return { width: 2, height: 2, data: new Uint8ClampedArray(16) };
    };
    await expect(
      convertHeic(INPUT, { portrait: { aperture: 2 }, signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(mockState.decoderInstances[0].decodeDepth).not.toHaveBeenCalled();
    expect(portraitMock.apply).not.toHaveBeenCalled();
    expect(mockState.decoderInstances[0].free).toHaveBeenCalledTimes(1);
  });

  it('decodes depth and applies the renderer before renderAndEncode, pinning libheif', async () => {
    mockState.decodeDepthImpl = async () => DEPTH;
    mockState.decodeImpl = async () => ({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]),
      exif: new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0]),
    });

    await expect(
      convertHeic(INPUT, { portrait: { aperture: 2.8 }, nativeDecode: true })
    ).resolves.toBeInstanceOf(Blob);

    // Portrait pins the libheif path even when nativeDecode is explicitly set.
    expect(nativeMockState.instances).toHaveLength(0);
    expect(mockState.decoderInstances).toHaveLength(1);
    const decoder = mockState.decoderInstances[0];
    expect(decoder.decodeDepth).toHaveBeenCalledWith(INPUT);
    expect(portraitMock.apply).toHaveBeenCalledWith(
      expect.objectContaining({ width: 2, height: 2 }),
      DEPTH,
      { aperture: 2.8, inPlace: true }
    );
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
    const rendered = mockState.renderAndEncodeMock.mock.calls[0][0] as DecodedImage;
    expect(rendered.data[0]).toBe(222);
    expect(rendered.exif).toEqual(new Uint8Array([0x45, 0x78, 0x69, 0x66, 0, 0]));
    expect(decoder.free).toHaveBeenCalledTimes(1);
  });

  it('rejects no_depth when the container has no depth channel and frees the decoder', async () => {
    mockState.decodeDepthImpl = async () => null;
    await expect(convertHeic(INPUT, { portrait: { aperture: 2 } })).rejects.toMatchObject({
      code: 'no_depth',
    });
    expect(portraitMock.apply).not.toHaveBeenCalled();
    expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
    expect(mockState.decoderInstances[0].free).toHaveBeenCalled();
  });

  it('does not call depth decode or the renderer for default conversions', async () => {
    await expect(convertHeic(INPUT, { nativeDecode: false })).resolves.toBeInstanceOf(Blob);
    expect(mockState.decoderInstances[0].decodeDepth).not.toHaveBeenCalled();
    expect(portraitMock.apply).not.toHaveBeenCalled();
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(1);
  });

  it('honors abort after depth decode before rendering, freeing the decoder', async () => {
    const controller = new AbortController();
    mockState.decodeDepthImpl = async () => {
      controller.abort();
      return DEPTH;
    };
    await expect(
      convertHeic(INPUT, { portrait: { aperture: 2 }, signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
    expect(portraitMock.apply).not.toHaveBeenCalled();
    expect(mockState.decoderInstances[0].free).toHaveBeenCalled();
  });

  it('surfaces depth decode errors and frees the decoder', async () => {
    mockState.decodeDepthImpl = async () => {
      throw new HeicConverterError('decode_failed', 'bad depth');
    };
    await expect(convertHeic(INPUT, { portrait: { aperture: 2 } })).rejects.toMatchObject({
      code: 'decode_failed',
      message: 'bad depth',
    });
    expect(mockState.decoderInstances[0].free).toHaveBeenCalled();
  });

  it('passes renderer HeicConverterError through and wraps unexpected errors', async () => {
    mockState.decodeDepthImpl = async () => DEPTH;
    mockState.decodeImpl = async () => ({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray(16),
    });
    portraitMock.apply.mockImplementationOnce(() => {
      throw new HeicConverterError('invalid_input', 'renderer typed');
    });
    await expect(convertHeic(INPUT, { portrait: { aperture: 2 } })).rejects.toMatchObject({
      code: 'invalid_input',
      message: 'renderer typed',
    });
    portraitMock.apply.mockImplementationOnce(() => {
      throw new Error('renderer boom');
    });
    const wrapped = await convertHeic(INPUT, { portrait: { aperture: 2 } }).catch((e) => e);
    expect(wrapped).toMatchObject({ code: 'render_encode_failed' });
    expect(wrapped.message).toContain('renderer boom');
    portraitMock.apply.mockImplementationOnce(() => {
      throw 'string boom';
    });
    const wrappedString = await convertHeic(INPUT, { portrait: { aperture: 2 } }).catch((e) => e);
    expect(wrappedString).toMatchObject({ code: 'render_encode_failed' });
    expect(wrappedString.message).toContain('string boom');
  });

  it('accepts an injected decoder implementing decodeDepth and never frees it', async () => {
    const fakeDepth: DecodedDepth = {
      width: 1,
      height: 1,
      bitDepth: 8,
      data: new Uint8Array([9]),
    };
    const decoder = {
      initialize: vi.fn().mockResolvedValue(undefined),
      decode: vi.fn().mockResolvedValue({
        width: 2,
        height: 2,
        data: new Uint8ClampedArray(16),
      }),
      decodeDepth: vi.fn().mockResolvedValue(fakeDepth),
      free: vi.fn(),
    };
    await expect(
      convertHeic(INPUT, { portrait: { aperture: 3 }, decoder })
    ).resolves.toBeInstanceOf(Blob);
    expect(decoder.decodeDepth).toHaveBeenCalledWith(INPUT);
    expect(portraitMock.apply).toHaveBeenCalledWith(
      { data: expect.any(Uint8ClampedArray), width: 2, height: 2 },
      fakeDepth,
      { aperture: 3, inPlace: false }
    );
    expect(decoder.free).not.toHaveBeenCalled();
  });

  it('never hands an injected decoder\'s pixel buffer to the in-place renderer path', async () => {
    const retained = new Uint8ClampedArray(16);
    retained.fill(7);
    const decoder = {
      initialize: vi.fn().mockResolvedValue(undefined),
      decode: vi.fn().mockResolvedValue({ width: 2, height: 2, data: retained }),
      decodeDepth: vi.fn().mockResolvedValue({
        width: 1,
        height: 1,
        bitDepth: 8,
        data: new Uint8Array([9]),
      }),
      free: vi.fn(),
    };
    await convertHeic(INPUT, { portrait: { aperture: 2 }, decoder });
    expect(portraitMock.apply).toHaveBeenCalledWith(
      expect.objectContaining({ data: retained, width: 2, height: 2 }),
      expect.anything(),
      { aperture: 2, inPlace: false }
    );
    expect(Array.from(retained)).toEqual(Array(16).fill(7));
  });

  it('pools libheif decoders for portrait batches even with explicit nativeDecode', async () => {
    mockState.decodeDepthImpl = async () => DEPTH;
    mockState.decodeImpl = async () => ({
      width: 2,
      height: 2,
      data: new Uint8ClampedArray(16),
    });
    await expect(
      convertMany([INPUT, INPUT], {
        portrait: { aperture: 2 },
        reuseDecoders: true,
        nativeDecode: true,
        concurrency: 1,
      })
    ).resolves.toHaveLength(2);
    expect(nativeMockState.instances).toHaveLength(0);
    expect(mockState.decoderInstances).toHaveLength(1);
    expect(mockState.decoderInstances[0].decodeDepth).toHaveBeenCalledTimes(2);
    expect(portraitMock.apply).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid portrait.focus and portrait.bokeh values up front', async () => {
    for (const focus of [-0.01, 1.01, NaN, Infinity, '0.5']) {
      await expect(
        convertHeic(INPUT, {
          portrait: { aperture: 2, focus: focus as unknown as number },
        })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    for (const bokeh of ['hex', 123, null]) {
      await expect(
        convertHeic(INPUT, {
          portrait: { aperture: 2, bokeh: bokeh as unknown as 'pyramid' },
        })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(mockState.decoderInstances).toHaveLength(0);
  });

  it('decodes primary from portrait.source while reading depth and matte from main input, and handles disc bokeh', async () => {
    const sourceInput = new Uint8Array([9, 8, 7, 6]);
    const fakeMatte = {
      width: 2,
      height: 2,
      bitDepth: 8 as const,
      data: new Uint8Array([255, 255, 0, 0]),
      auxType: 'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
    };
    const webglOut = new Uint8ClampedArray(16).fill(111);
    const decode = vi.fn().mockResolvedValue({ width: 2, height: 2, data: new Uint8ClampedArray(16) });
    const decodeDepth = vi.fn().mockResolvedValue(DEPTH);
    const decodeMatte = vi.fn().mockResolvedValue(fakeMatte);
    const decoder = {
      initialize: vi.fn().mockResolvedValue(undefined),
      decode,
      decodeDepth,
      decodeMatte,
      free: vi.fn(),
    };

    // WebGL disc bokeh succeeds -> bypasses CPU pyramid renderer.
    portraitMock.webglRender.mockReturnValueOnce(webglOut);
    await convertHeic(INPUT, {
      portrait: { aperture: 2, focus: 0.4, source: sourceInput, bokeh: 'disc' },
      decoder,
    });
    expect(decode).toHaveBeenCalledWith(sourceInput, undefined);
    expect(decodeDepth).toHaveBeenCalledWith(INPUT);
    expect(decodeMatte).toHaveBeenCalledWith(INPUT);
    expect(portraitMock.webglRender).toHaveBeenCalledWith(
      expect.objectContaining({ width: 2, height: 2 }),
      DEPTH,
      { aperture: 2, focus: 0.4, matte: fakeMatte }
    );
    expect(portraitMock.apply).not.toHaveBeenCalled();

    // WebGL throws -> falls back to CPU pyramid renderer with matte and focus.
    portraitMock.webglRender.mockImplementationOnce(() => {
      throw new Error('gl lost');
    });
    await convertHeic(INPUT, {
      portrait: { aperture: 2, focus: 0.6, bokeh: 'disc' },
      decoder,
    });
    expect(portraitMock.apply).toHaveBeenCalledWith(
      expect.objectContaining({ width: 2, height: 2 }),
      DEPTH,
      { aperture: 2, focus: 0.6, matte: fakeMatte, inPlace: false }
    );

    // WebGL returns null with no matte -> falls back with matte: undefined.
    decodeMatte.mockResolvedValueOnce(null);
    portraitMock.webglRender.mockReturnValueOnce(null);
    await convertHeic(INPUT, { portrait: { aperture: 2, bokeh: 'disc' }, decoder });
    expect(portraitMock.webglRender).toHaveBeenLastCalledWith(
      expect.objectContaining({ width: 2, height: 2 }),
      DEPTH,
      { aperture: 2, focus: undefined, matte: undefined }
    );
  });

  it('falls back to CPU pyramid when the WebGL bokeh chunk fails to load', async () => {
    vi.resetModules();
    vi.doMock('../../src/render/portrait-webgl', () => {
      throw new Error('chunk 404');
    });
    const { convertHeic: convertFresh } = await import('../../src/convert');
    const decoder = {
      initialize: vi.fn().mockResolvedValue(undefined),
      decode: vi.fn().mockResolvedValue({ width: 2, height: 2, data: new Uint8ClampedArray(16) }),
      decodeDepth: vi.fn().mockResolvedValue(DEPTH),
      free: vi.fn(),
    };
    await expect(
      convertFresh(INPUT, { portrait: { aperture: 2, bokeh: 'disc' }, decoder })
    ).resolves.toBeInstanceOf(Blob);
    vi.doUnmock('../../src/render/portrait-webgl');
  });
});
