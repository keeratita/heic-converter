import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  expectRejectedUpFront,
  mockState,
  resetConvertMocks,
} from './helpers/convert-mocks';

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

import { convertHeic, convertMany } from '../../src/index';
import { HeicConverterError } from '../../src/errors';

const INPUT = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);


describe('convertHeic — colorSpace/background pass-through', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('rides the trailing render-options bag when both options are set', async () => {
    await convertHeic(INPUT, { colorSpace: 'display-p3', background: '#000' });
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(10);
    expect(args[9]).toEqual({ colorSpace: 'display-p3', background: '#000' });
    // The semantic gate runs pre-decode with the raw value.
    expect(mockState.assertBackgroundColorMock).toHaveBeenCalledWith('#000');
  });

  it('rides the bag with undefined fields when only one option is set', async () => {
    await convertHeic(INPUT, { colorSpace: 'srgb' });
    let args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(10);
    expect(args[9]).toEqual({ colorSpace: 'srgb', background: undefined });
    expect(mockState.assertBackgroundColorMock).toHaveBeenCalledWith(undefined);

    resetConvertMocks();
    await convertHeic(INPUT, { background: 'white' });
    args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(10);
    expect(args[9]).toEqual({ colorSpace: undefined, background: 'white' });
    expect(mockState.assertBackgroundColorMock).toHaveBeenCalledWith('white');
  });

  it('keeps the frozen nine-positional shape when neither option is set', async () => {
    await convertHeic(INPUT, {});
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(9);
    expect(mockState.assertBackgroundColorMock).toHaveBeenCalledWith(undefined);
  });

  it('gates the background semantically before any decoder work', async () => {
    // The gate is the real `assertBackgroundColor` in production; here it is
    // a spy — the canvas-level suite pins the parse behavior. This pins the
    // WIRING: gate called, batch stopped before decode when it rejects.
    mockState.assertBackgroundColorMock.mockImplementation(() => {
      throw new HeicConverterError('invalid_input', 'background must be a non-empty CSS color string, got: not-a-color');
    });
    await expectRejectedUpFront(
      convertHeic(INPUT, { background: 'not-a-color' }),
      'invalid_input',
      /background must be a non-empty CSS color/
    );
  });
});

describe('convertHeic — colorSpace/background validation', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it.each(['p3', 'P3', 'sRGB', 'display-P3', 1, null, {}, 'srgb '])(
    'rejects colorSpace %o up front',
    async (value) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, { colorSpace: value } as never),
        'invalid_input',
        /colorSpace must be 'srgb' or 'display-p3'/
      );
    }
  );

  it.each(['', 42, null, {}, []])(
    'rejects background %o up front (type check)',
    async (value) => {
      await expectRejectedUpFront(
        convertHeic(INPUT, { background: value } as never),
        'invalid_input',
        /background must be a non-empty CSS color string/
      );
    }
  );

  it('passes a valid string through the type check to the render stage', async () => {
    // The up-front check is type-only; the semantic parse is the pre-decode
    // canvas gate (pinned at the canvas level in render-options.test.ts).
    await convertHeic(INPUT, { background: '#000' });
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledOnce();
  });
});

describe('convertMany — background gate', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('gates the batch before any item work', async () => {
    mockState.assertBackgroundColorMock.mockImplementation(() => {
      throw new HeicConverterError('invalid_input', 'background must be a non-empty CSS color string, got: nope');
    });
    await expectRejectedUpFront(
      convertMany([INPUT], { background: 'nope' }),
      'invalid_input',
      /background must be a non-empty CSS color/
    );
  });

  it('passes the bag through per item', async () => {
    await convertMany([INPUT, INPUT], { colorSpace: 'display-p3', background: '#000' });
    expect(mockState.renderAndEncodeMock).toHaveBeenCalledTimes(2);
    for (const call of mockState.renderAndEncodeMock.mock.calls) {
      const args = call as unknown[];
      expect(args).toHaveLength(10);
      expect(args[9]).toEqual({ colorSpace: 'display-p3', background: '#000' });
    }
  });
});

describe('convertHeic — adjustments validation', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it.each([
    [{ blur: -1 }, /invalid adjustments: blur/],
    [{ blur: 4097 }, /invalid adjustments: blur/],
    [{ blur: '4' }, /invalid adjustments: blur/],
    [{ blur: NaN }, /invalid adjustments: blur/],
    [{ blur: Infinity }, /invalid adjustments: blur/],
    [{ blur: null }, /invalid adjustments: blur/],
    [{ brightness: -1 }, /invalid adjustments: brightness/],
    [{ brightness: 11 }, /invalid adjustments: brightness/],
    [{ contrast: 'high' }, /invalid adjustments: contrast/],
    [{ saturation: NaN }, /invalid adjustments: saturation/],
    [[], /expected an object/],
    ['blur(2)', /expected an object/],
    [42, /expected an object/],
    [null, /expected an object/],
  ])('rejects %o up front', async (adjustments, messagePart) => {
    await expectRejectedUpFront(
      convertHeic(INPUT, { adjustments: adjustments as never }),
      'invalid_input',
      messagePart
    );
  });

  it('rejects malformed depth masks and falloffs up front', async () => {
    const shortData = new Uint8Array(4 * 4 * 4 - 4);
    await expectRejectedUpFront(
      convertHeic(INPUT, { adjustments: { blur: 4, depthMask: { width: 2, height: 2, data: shortData } } as never }),
      'invalid_input',
      /depthMask\.data length/
    );
    await expectRejectedUpFront(
      convertHeic(INPUT, { adjustments: { blur: 4, depthMask: { width: 0, height: 2, data: new Uint8Array(32) } } as never }),
      'invalid_input',
      /positive integers/
    );
    await expectRejectedUpFront(
      convertHeic(INPUT, { adjustments: { blur: 4, depthMask: 'mask' } as never }),
      'invalid_input',
      /depthMask must be an object/
    );
    await expectRejectedUpFront(
      convertHeic(INPUT, {
        adjustments: { blur: 4, depthMask: { width: 1, height: 1, data: 'xx' } } as never,
      }),
      'invalid_input',
      /Uint8Array/
    );
    await expectRejectedUpFront(
      convertHeic(INPUT, { adjustments: { blur: 4, depthFalloff: -1 } }),
      'invalid_input',
      /depthFalloff/
    );
  });

  it('accepts a well-formed depth mask and rides it through the bag', async () => {
    const depthMask = { width: 2, height: 2, data: new Uint8ClampedArray(2 * 2 * 4).fill(255) };
    await convertHeic(INPUT, { adjustments: { blur: 4, depthMask, depthFalloff: 12 } });
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(10);
    const bag = args[9] as { adjustments?: { depthMask?: unknown; depthFalloff?: number } };
    expect(bag.adjustments?.depthMask).toBe(depthMask);
    expect(bag.adjustments?.depthFalloff).toBe(12);
  });

  it('accepts the documented bounds and ignores unknown keys', async () => {
    // Zero multipliers are valid CSS (black / gray / monochrome), not a
    // rejection — the bounds test pins that reading.
    await convertHeic(INPUT, {
      adjustments: { blur: 0, brightness: 0, contrast: 10, saturation: 0, bogus: true } as never,
    });
    const args = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(args).toHaveLength(10);
    expect((args[9] as { adjustments?: object }).adjustments).toEqual({
      blur: 0,
      brightness: 0,
      contrast: 10,
      saturation: 0,
      bogus: true,
    });
  });
});

describe('convertHeic — adjustments pass-through', () => {
  beforeEach(() => {
    resetConvertMocks();
  });

  it('rides the trailing render-options bag only when set', async () => {
    const adjustments = { blur: 3, contrast: 1.1 };
    await convertHeic(INPUT, { adjustments });
    const withBag = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(withBag).toHaveLength(10);
    expect((withBag[9] as { adjustments?: object }).adjustments).toBe(adjustments);

    resetConvertMocks();
    await convertHeic(INPUT, {});
    const without = mockState.renderAndEncodeMock.mock.calls[0] as unknown[];
    expect(without).toHaveLength(9);
  });

  it('validates on the main thread for convertMany too', async () => {
    await expectRejectedUpFront(
      convertMany([INPUT], { adjustments: { blur: -2 } as never }),
      'invalid_input',
      /invalid adjustments: blur/
    );
  });
});
