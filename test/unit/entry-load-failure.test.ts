import { describe, expect, it, vi } from 'vitest';

/**
 * The public entry is a lazy facade over `src/convert.ts`, `src/inspect.ts`,
 * `src/livp.ts` and `src/decode.ts`. A failed chunk fetch must reject with
 * `HeicConverterError('module_load_failed')` (original failure on `cause`),
 * never a raw module-load error — the same typed-error contract as the
 * feature-chunk failures.
 */
vi.mock('../../src/convert', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/convert-XXXX.mjs');
});
vi.mock('../../src/inspect', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/inspect-XXXX.mjs');
});
vi.mock('../../src/livp', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/livp-XXXX.mjs');
});
vi.mock('../../src/decode', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/decode-XXXX.mjs');
});

import {
  convertHeic,
  convertMany,
  convertHeicInWorker,
  convertManyInWorker,
  decodeHeic,
  decodeHeicAll,
  decodeHeicDepth,
  getHeicInfo,
  heicFromLivp,
  isHeic,
  isLivp,
  HeicConverterError,
} from '../../src/index';

const INPUT = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

const expectModuleLoadFailure = async (promise: Promise<unknown>, chunk: string): Promise<void> => {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HeicConverterError);
  expect(error).toMatchObject({ code: 'module_load_failed' });
  expect((error as Error).message).toContain(`Failed to load ${chunk} chunk:`);
  // The original module-load failure stays reachable for diagnostics.
  expect((error as Error).cause).toBeDefined();
};

describe('public entry chunk-load failures', () => {
  it('maps the conversion module failure for all four conversion entry points', async () => {
    await expectModuleLoadFailure(convertHeic(INPUT), 'convert');
    await expectModuleLoadFailure(convertMany([INPUT]), 'convert');
    await expectModuleLoadFailure(convertHeicInWorker(INPUT, { workerUrl: '/worker.js' }), 'convert');
    await expectModuleLoadFailure(
      convertManyInWorker([INPUT], { workerUrl: '/worker.js' }),
      'convert'
    );
  });

  it('maps the inspection module failure for both inspection entry points', async () => {
    await expectModuleLoadFailure(isHeic(INPUT), 'inspect');
    await expectModuleLoadFailure(getHeicInfo(INPUT), 'inspect');
  });

  it('maps the Live Photo module failure for both Live Photo entry points', async () => {
    await expectModuleLoadFailure(isLivp(INPUT), 'livp');
    await expectModuleLoadFailure(heicFromLivp(INPUT), 'livp');
  });

  it('maps the raw-decode module failure for the raw-decode entry points', async () => {
    await expectModuleLoadFailure(decodeHeic(INPUT), 'decode');
    await expectModuleLoadFailure(decodeHeicAll(INPUT), 'decode');
    await expectModuleLoadFailure(decodeHeicDepth(INPUT), 'decode');
  });
});
