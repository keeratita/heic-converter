import { describe, it, expect, vi } from 'vitest';

// When the lazy livp-walker chunk cannot be fetched, both Live Photo entry
// points must reject with a `HeicConverterError` carrying a machine-readable
// code, not a raw module-load error (the worker-load.test.ts pattern).
vi.mock('../../src/livp-walker', () => {
  throw new Error('Failed to fetch dynamically imported module .../dist/livp-walker-XXXX.mjs');
});

import { isLivp, heicFromLivp } from '../../src/livp';
import { HeicConverterError } from '../../src/errors';

const INPUT = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

describe('livp entry points when the walker chunk cannot be loaded', () => {
  it('isLivp rejects with HeicConverterError(livp_load_failed)', async () => {
    const error = await isLivp(INPUT).catch((e) => e);
    expect(error).toBeInstanceOf(HeicConverterError);
    expect(error.code).toBe('livp_load_failed');
    expect(error.message).toContain('Live Photo walker chunk');
    expect(error.message).toContain('dist/livp-walker-');
    // The original failure stays reachable for diagnostics.
    expect(error.cause).toBeDefined();
  });

  it('heicFromLivp rejects with the same typed error', async () => {
    const error = await heicFromLivp(INPUT).catch((e) => e);
    expect(error).toBeInstanceOf(HeicConverterError);
    expect(error.code).toBe('livp_load_failed');
    expect(error.message).toContain('dist/livp-walker-');
    expect(error.cause).toBeDefined();
  });
});
