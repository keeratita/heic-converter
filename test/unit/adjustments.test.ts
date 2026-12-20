import { describe, expect, it } from 'vitest';
import { buildAdjustmentFilter } from '../../src/render/canvas';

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

  it('keeps a fixed component order: blur before the tone multipliers', () => {
    expect(
      buildAdjustmentFilter({ saturation: 0, contrast: 2, brightness: 0.5, blur: 3 })
    ).toBe('blur(3px) brightness(0.5) contrast(2) saturate(0)');
  });
});
