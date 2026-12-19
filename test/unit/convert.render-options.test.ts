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

import { convertHeic, convertMany } from '../../src/index';
import { HeicConverterError } from '../../src/errors';

const INPUT = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

const expectRejectedUpFront = async (
  promise: Promise<unknown>,
  code: string,
  messagePart?: RegExp
): Promise<void> => {
  const error = await promise.catch((e) => e);
  expect(error).toBeInstanceOf(HeicConverterError);
  expect((error as HeicConverterError).code).toBe(code);
  if (messagePart) {
    expect((error as Error).message).toMatch(messagePart);
  }
  expect(mockState.decoderInstances).toHaveLength(0);
  expect(mockState.renderAndEncodeMock).not.toHaveBeenCalled();
};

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

  it.each(['', 42, null, {}, [], '#000'])(
    'rejects background %o up front (type check)',
    async (value) => {
      // '#000' is a VALID string — the type check passes it; this row pins
      // that only the non-string/empty forms fail here.
      if (value === '#000') {
        await convertHeic(INPUT, { background: value });
        expect(mockState.renderAndEncodeMock).toHaveBeenCalledOnce();
        return;
      }
      await expectRejectedUpFront(
        convertHeic(INPUT, { background: value } as never),
        'invalid_input',
        /background must be a non-empty CSS color string/
      );
    }
  );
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
