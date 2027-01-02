import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/render/canvas', () => ({
  assertBackgroundColor: vi.fn(),
  assertEncodeCapability: vi.fn(),
  assertEncodeEnvironment: vi.fn(),
}));

vi.mock('../../src/validate', () => ({
  throwIfAborted: vi.fn(),
  validateBatchOptions: vi.fn(),
  validateConvertOptions: vi.fn(),
}));

import {
  assertBackgroundColor,
  assertEncodeCapability,
  assertEncodeEnvironment,
} from '../../src/render/canvas';
import {
  throwIfAborted,
  validateBatchOptions,
  validateConvertOptions,
} from '../../src/validate';
import { assertBrowserAdmission, assertWorkerAdmission } from '../../src/preconditions';

let order: string[];

beforeEach(() => {
  order = [];
  vi.mocked(validateConvertOptions).mockImplementation(() => {
    order.push('validate');
  });
  vi.mocked(validateBatchOptions).mockImplementation(() => {
    order.push('batch');
  });
  vi.mocked(assertEncodeEnvironment).mockImplementation(() => {
    order.push('environment');
  });
  vi.mocked(assertEncodeCapability).mockImplementation(async (format) => {
    order.push(`capability:${format}`);
  });
  vi.mocked(assertBackgroundColor).mockImplementation(() => {
    order.push('background');
  });
  vi.mocked(throwIfAborted).mockImplementation(() => {
    order.push('abort');
  });
});

describe('assertBrowserAdmission', () => {
  it('runs the single-conversion gates in order through the abort check', async () => {
    const signal = {} as AbortSignal;
    await assertBrowserAdmission(
      { to: 'webp', background: '#000', signal },
      'single'
    );

    expect(order).toEqual([
      'validate',
      'environment',
      'capability:webp',
      'background',
      'abort',
    ]);
    expect(validateConvertOptions).toHaveBeenCalledWith({
      to: 'webp',
      background: '#000',
      signal,
    });
    expect(assertBackgroundColor).toHaveBeenCalledWith('#000');
    expect(throwIfAborted).toHaveBeenCalledWith(signal);
    expect(validateBatchOptions).not.toHaveBeenCalled();
  });

  it('batch admission adds batch validation, defaults the format, and skips the up-front abort', async () => {
    await assertBrowserAdmission({}, 'batch');

    expect(order).toEqual([
      'validate',
      'batch',
      'environment',
      'capability:jpeg',
      'background',
    ]);
    expect(throwIfAborted).not.toHaveBeenCalled();
  });
});

describe('assertWorkerAdmission', () => {
  it('runs shared option and background checks before worker-only knobs (single)', () => {
    assertWorkerAdmission({ background: '#fff' }, 'single', () => {
      order.push('knobs');
    });

    expect(order).toEqual(['validate', 'background', 'knobs']);
    expect(assertBackgroundColor).toHaveBeenCalledWith('#fff');
    expect(validateBatchOptions).not.toHaveBeenCalled();
    expect(assertEncodeEnvironment).not.toHaveBeenCalled();
    expect(assertEncodeCapability).not.toHaveBeenCalled();
    expect(throwIfAborted).not.toHaveBeenCalled();
  });

  it('batch worker admission validates batch options before the worker knobs callback', () => {
    assertWorkerAdmission({ continueOnError: true }, 'batch', () => {
      order.push('knobs');
    });

    expect(order).toEqual(['validate', 'background', 'batch', 'knobs']);
  });
});
