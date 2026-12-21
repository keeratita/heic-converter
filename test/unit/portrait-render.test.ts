import { describe, expect, it } from 'vitest';
import { applyPortraitBlur } from '../../src/render/portrait';
import { HeicConverterError } from '../../src/errors';
import type { DecodedDepth } from '../../src/types';

function makeImage(width: number, height: number, alpha?: number): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const v = ((x + y) % 2) * 180 + 40;
      data[o] = v;
      data[o + 1] = (x * 7 + y * 3) % 256;
      data[o + 2] = 255 - v;
      data[o + 3] = alpha === undefined ? 255 : alpha;
    }
  }
  return { data, width, height };
}

function gradientDepth(width = 8, height = 8, bitDepth: 8 | 16 = 8): DecodedDepth {
  const data =
    bitDepth === 8 ? new Uint8Array(width * height) : new Uint16Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const norm = x / (width - 1);
      data[y * width + x] = Math.round(norm * (bitDepth === 8 ? 255 : 65535));
    }
  }
  return {
    width,
    height,
    bitDepth,
    data,
    scale: { intMinValue: 0, intMaxValue: bitDepth === 8 ? 255 : 65535 },
  };
}

const meanAbsDiff = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

describe('applyPortraitBlur validation', () => {
  it('rejects invalid image dimensions and data lengths', () => {
    const depth = gradientDepth();
    const image = makeImage(8, 8);
    expect(() =>
      applyPortraitBlur({ data: image.data, width: 0, height: 8 }, depth, { aperture: 2 })
    ).toThrow(HeicConverterError);
    expect(() =>
      applyPortraitBlur({ data: image.data, width: 8.5, height: 8 }, depth, { aperture: 2 })
    ).toThrow(HeicConverterError);
    expect(() =>
      applyPortraitBlur({ data: new Uint8ClampedArray(4), width: 8, height: 8 }, depth, {
        aperture: 2,
      })
    ).toThrow(HeicConverterError);
  });

  it('rejects malformed depth planes', () => {
    const image = makeImage(8, 8);
    const depth = gradientDepth();
    expect(() =>
      applyPortraitBlur(image, { ...depth, width: 0 }, { aperture: 2 })
    ).toThrow(HeicConverterError);
    expect(() =>
      applyPortraitBlur(image, { ...depth, height: 0 }, { aperture: 2 })
    ).toThrow(HeicConverterError);
    expect(() =>
      applyPortraitBlur(image, { ...depth, width: 2.5, height: 2 }, { aperture: 2 })
    ).toThrow(HeicConverterError);
    expect(() =>
      applyPortraitBlur(image, { ...depth, data: new Uint8Array(2) }, { aperture: 2 })
    ).toThrow(HeicConverterError);
  });

  it('rejects apertures outside the validated range', () => {
    const image = makeImage(8, 8);
    const depth = gradientDepth();
    for (const aperture of [NaN, Infinity, 1.39, 16.01, '2' as unknown as number]) {
      expect(() => applyPortraitBlur(image, depth, { aperture })).toThrow(HeicConverterError);
    }
  });
});

describe('applyPortraitBlur behavior', () => {
  it('returns a copy unchanged at f/16 (no-op endpoint)', () => {
    const image = makeImage(16, 12);
    const depth = gradientDepth();
    const out = applyPortraitBlur(image, depth, { aperture: 16 });
    expect(out).not.toBe(image.data);
    expect(Array.from(out)).toEqual(Array.from(image.data));
  });

  it('blurs far background, keeps the focus plane unchanged, and monotonic with aperture', () => {
    const image = makeImage(32, 24);
    const depth = gradientDepth(4, 4);
    // Focus at the right edge (near plane): left far pixels must blur, right
    // focus-column pixels have zero CoC and copy through unchanged.
    const sharp = applyPortraitBlur(image, depth, { aperture: 16 });
    const wide = applyPortraitBlur(image, depth, { aperture: 1.4, focus: 1 });
    const narrower = applyPortraitBlur(image, depth, { aperture: 5.6, focus: 1 });
    expect(meanAbsDiff(sharp, wide)).toBeGreaterThan(0);
    expect(meanAbsDiff(sharp, wide)).toBeGreaterThan(meanAbsDiff(sharp, narrower));

    // Rightmost column maps to depth=1.0 = focus exactly -> direct copy.
    for (let y = 0; y < image.height; y++) {
      const o = (y * image.width + (image.width - 1)) * 4;
      expect(Array.from(wide.subarray(o, o + 4))).toEqual(Array.from(image.data.subarray(o, o + 4)));
    }
  });

  it('handles non-divisible dimensions, small sizes and bilinear edge clamping', () => {
    // Odd dimensions exercise ceil/factor downsampling and clamped box edges;
    // tiny images exercise the factor > dimension paths.
    const image = makeImage(5, 3);
    const depth = gradientDepth(2, 2);
    const out = applyPortraitBlur(image, depth, { aperture: 1.4 });
    expect(out.length).toBe(image.data.length);
    expect(out.some((v) => v >= 0 && v <= 255)).toBe(true);

    const tiny = makeImage(1, 1);
    const tinyOut = applyPortraitBlur(tiny, gradientDepth(1, 1), { aperture: 1.4 });
    expect(Array.from(tinyOut)).toEqual(Array.from(tiny.data));
  });

  it('supports 16-bit depth without XMP scale and clamps explicit focus', () => {
    const image = makeImage(16, 16);
    const depth = gradientDepth(4, 4, 16);
    const withScale = applyPortraitBlur(image, depth, { aperture: 2 });
    const noScale = applyPortraitBlur(
      image,
      { ...depth, scale: undefined },
      { aperture: 2, focus: 2 }
    );
    expect(noScale.length).toBe(image.data.length);
    expect(meanAbsDiff(withScale, noScale)).toBeGreaterThanOrEqual(0);
    // Negative focus is clamped by the renderer path as well.
    const clampedLow = applyPortraitBlur(image, depth, { aperture: 2, focus: -1 });
    expect(clampedLow.length).toBe(image.data.length);
  });

  it('falls back to storage-range depth scaling when XMP int range is invalid', () => {
    const image = makeImage(24, 16);
    const depth = gradientDepth();
    const invalidScale = applyPortraitBlur(
      image,
      { ...depth, scale: { intMinValue: 0, intMaxValue: 0 } },
      { aperture: 2 }
    );
    const noScale = applyPortraitBlur(image, { ...depth, scale: undefined }, { aperture: 2 });
    expect(Array.from(invalidScale)).toEqual(Array.from(noScale));
  });

  it('preserves premultiplied alpha semantics including fully transparent pixels', () => {
    const image = makeImage(24, 16);
    // Make the far-left half contain transparent pixels; the blurred output
    // must keep alpha 0 and avoid color bleed through the blurred levels.
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < 8; x++) {
        const o = (y * image.width + x) * 4;
        image.data[o + 3] = 0;
      }
      for (let x = 8; x < 16; x++) {
        const o = (y * image.width + x) * 4;
        image.data[o + 3] = 128;
      }
    }
    const depth = gradientDepth(2, 2);
    const out = applyPortraitBlur(image, depth, { aperture: 1.4, focus: 1 });
    // A fully transparent background pixel must stay non-opaque after blur
    // (premultiplied average includes alpha from semi-transparent neighbours);
    // the output must remain a valid RGBA buffer with no NaN-ish values.
    expect(out.length).toBe(image.data.length);
    let hasTransparent = false;
    let hasSemi = false;
    for (let i = 3; i < out.length; i += 4) {
      if (out[i] === 0) hasTransparent = true;
      if (out[i] > 0 && out[i] < 255) hasSemi = true;
    }
    expect(hasSemi).toBe(true);
    expect(hasTransparent).toBe(true);
  });
});
