import { describe, expect, it } from 'vitest';
import { buildAdjustmentFilter } from '../../src/render/canvas';
import type { DepthPlane } from '../../src/types';

const depthPlane = (overrides: Partial<DepthPlane> = {}): DepthPlane => ({
  width: 2,
  height: 2,
  count: 1,
  stride: 2,
  representation: 1,
  plane: new Uint8Array([0, 0, 255, 255]),
  ...overrides,
});

// The filter string is the adjustments contract's only canvas-facing output:
// component order and default-omission are pinned here so the render stage
// and any future preview pipeline share one definition.
describe('buildAdjustmentFilter', () => {
  it('is empty for an absent or all-default bag', () => {
    expect(buildAdjustmentFilter({})).toBe('');
    expect(buildAdjustmentFilter({ blur: 0, brightness: 1, contrast: 1, saturation: 1 })).toBe('');
  });

  it('emits blur only when positive', () => {
    expect(buildAdjustmentFilter({ blur: 4 })).toBe('blur(4px)');
    expect(buildAdjustmentFilter({ blur: 0.5 })).toBe('blur(0.5px)');
  });

  it('omits multiplier components equal to 1', () => {
    expect(buildAdjustmentFilter({ brightness: 1, contrast: 1.2, saturation: 1 })).toBe('contrast(1.2)');
  });

  it('omits blur from the filter string when a depth mask takes it over', () => {
    // With a mask, `blur` is the depth pass's outer radius — a uniform
    // filter component would blur the subject too.
    expect(
      buildAdjustmentFilter({ blur: 8, brightness: 1.2, depthMask: { width: 1, height: 1, data: new Uint8Array(4) } })
    ).toBe('brightness(1.2)');
  });

  it('omits blur from the filter string when a usable depth plane takes it over', () => {
    // A container depth plane makes `blur` the depth pass's outer radius too
    // — leaving it in the filter would blur the whole frame first.
    expect(buildAdjustmentFilter({ blur: 8, brightness: 1.2 }, depthPlane())).toBe('brightness(1.2)');
  });

  it('keeps blur when depthSource forces the painted matte and none is given', () => {
    // The plane is ignored under `'mask'`; with no matte the uniform sweep
    // is the documented fallback and must remain in the filter.
    expect(buildAdjustmentFilter({ blur: 8, depthSource: 'mask' }, depthPlane())).toBe('blur(8px)');
  });

  it('keeps blur for a zero-dimension plane (malformed probe result)', () => {
    expect(buildAdjustmentFilter({ blur: 8 }, depthPlane({ width: 0 }))).toBe('blur(8px)');
    expect(buildAdjustmentFilter({ blur: 8 }, depthPlane({ height: 0 }))).toBe('blur(8px)');
  });

  it('keeps blur for a malformed depth plane off the usable range', () => {
    const invalidPlanes: DepthPlane[] = [
      depthPlane({ width: 0 }),
      depthPlane({ width: 1.5 }),
      depthPlane({ height: 0 }),
      depthPlane({ height: 1.5 }),
      depthPlane({ stride: 2.5 }),
      depthPlane({ stride: 0 }),
      depthPlane({ stride: 3, plane: new Uint16Array(4) }),
      depthPlane({ width: 2, stride: 1, plane: new Uint8Array(4) }),
      depthPlane({ plane: new Uint8Array(3) }),
      depthPlane({ plane: undefined as unknown as Uint8Array }),
      depthPlane({ plane: null as unknown as Uint8Array }),
      depthPlane({ plane: [0, 0, 0, 0] as unknown as Uint8Array }),
      depthPlane({ plane: new Float32Array(4) as unknown as Uint8Array }),
    ];
    for (const bad of invalidPlanes) {
      expect(buildAdjustmentFilter({ blur: 8 }, bad)).toBe('blur(8px)');
    }
  });

  it('accepts a padded 16-bit plane and measures stride in bytes', () => {
    const wide = depthPlane({
      stride: 4,
      plane: new Uint16Array([0, 0, 0, 0]),
    });
    expect(buildAdjustmentFilter({ blur: 8 }, wide)).toBe('');
  });

  it('keeps a fixed component order: blur before the tone multipliers', () => {
    expect(
      buildAdjustmentFilter({ saturation: 0, contrast: 2, brightness: 0.5, blur: 3 })
    ).toBe('blur(3px) brightness(0.5) contrast(2) saturate(0)');
  });
});
