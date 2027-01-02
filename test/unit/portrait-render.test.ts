import { describe, expect, it } from 'vitest';
import { applyPortraitBlur } from '../../src/render/portrait';
import {
  resolvePortraitDefaultFocus,
  resolvePortraitOptics,
} from '../../src/render/portrait-optics';
import { HeicConverterError } from '../../src/errors';
import { meanRgbDiff } from './helpers/pixel-diff';
import type { DecodedDepth, DepthRepresentation } from '../../src/types';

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

function constantDepth(
  width: number,
  height: number,
  value: number,
  bitDepth: 8 | 16 = 8,
  representation?: DepthRepresentation
): DecodedDepth {
  const data =
    bitDepth === 8
      ? new Uint8Array(width * height).fill(value)
      : new Uint16Array(width * height).fill(value);
  return {
    width,
    height,
    bitDepth,
    data,
    ...(representation !== undefined ? { representation } : {}),
    scale: { intMinValue: 0, intMaxValue: bitDepth === 8 ? 255 : 65535 },
  };
}

const meanAbsDiff = (a: Uint8ClampedArray, b: Uint8ClampedArray): number => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

const errorOf = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (caught) {
    return caught;
  }
  return null;
};

describe('applyPortraitBlur validation', () => {
  it('rejects invalid image dimensions and data lengths with render_encode_failed', () => {
    const depth = gradientDepth();
    const image = makeImage(8, 8);
    for (const bad of [
      { data: image.data, width: 0, height: 8 },
      { data: image.data, width: 8.5, height: 8 },
      { data: new Uint8ClampedArray(4), width: 8, height: 8 },
    ]) {
      const error = errorOf(() => applyPortraitBlur(bad, depth, { aperture: 2 }));
      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('render_encode_failed');
    }
  });

  it('rejects malformed depth planes as decode_failed', () => {
    const image = makeImage(8, 8);
    const depth = gradientDepth();
    for (const bad of [
      { ...depth, width: 0 },
      { ...depth, height: 0 },
      { ...depth, width: 2.5, height: 2 },
      { ...depth, data: new Uint8Array(2) },
    ]) {
      const error = (() => {
        try {
          applyPortraitBlur(image, bad, { aperture: 2 });
        } catch (caught) {
          return caught;
        }
        return null;
      })();
      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('decode_failed');
    }
  });

  it('rejects apertures outside the validated range with invalid_input and bounds message', () => {
    const image = makeImage(8, 8);
    const depth = gradientDepth();
    for (const aperture of [NaN, Infinity, 1.39, 16.01, '2' as unknown as number]) {
      const error = errorOf(() => applyPortraitBlur(image, depth, { aperture }));
      expect(error).toBeInstanceOf(HeicConverterError);
      expect((error as HeicConverterError).code).toBe('invalid_input');
      expect((error as HeicConverterError).message).toContain('between 1.4 and 16');
    }
  });
});

describe('applyPortraitBlur behavior', () => {
  it('returns a copy unchanged at f/16 and supports the in-place endpoint', () => {
    const image = makeImage(16, 12);
    const depth = gradientDepth();
    const out = applyPortraitBlur(image, depth, { aperture: 16 });
    expect(out).not.toBe(image.data);
    expect(Array.from(out)).toEqual(Array.from(image.data));

    const before = Array.from(image.data);
    const inPlace = applyPortraitBlur(image, depth, { aperture: 16, inPlace: true });
    expect(inPlace).toBe(image.data);
    expect(Array.from(image.data)).toEqual(before);
  });

  it('leaves uniform depth unchanged with the default focus heuristic', () => {
    for (const [value, bitDepth] of [
      [0, 8],
      [255, 8],
      [0, 16],
      [65535, 16],
    ] as const) {
      const image = makeImage(16, 12);
      const before = Array.from(image.data);
      const out = applyPortraitBlur(image, constantDepth(4, 4, value, bitDepth), {
        aperture: 1.4,
      });
      expect(Array.from(out), `${bitDepth}-bit uniform ${value}`).toEqual(before);
    }
  });

  it('keeps a narrow near subject plane sharp and blurs the wide far background by default', () => {
    const image = makeImage(32, 16);
    const width = 4;
    const height = 2;
    const data = new Uint8Array(width * height);
    // Right column is the near subject (25% of samples); the rest is far.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) data[y * width + x] = x === width - 1 ? 255 : 0;
    }
    const depth: DecodedDepth = {
      width,
      height,
      bitDepth: 8,
      data,
      representation: 'uniform-disparity',
      scale: { intMinValue: 0, intMaxValue: 255 },
    };
    const out = applyPortraitBlur(image, depth, { aperture: 1.4 });
    const far = meanRgbDiff(image.data, out, image.width, (x) => x < 16);
    const near = meanRgbDiff(image.data, out, image.width, (x) => x >= 27);
    expect(far).toBeGreaterThan(0.5);
    expect(far).toBeGreaterThan(near * 3);
  });

  it('caches the default focus without changing uniform-z scale or matte semantics', () => {
    const image = makeImage(32, 24);
    // uniform-z scaled integer depth: larger stored value = farther.
    const depth: DecodedDepth = {
      width: 4,
      height: 2,
      bitDepth: 8,
      data: new Uint8Array([80, 80, 80, 120, 120, 150, 200, 200]),
      representation: 'uniform-z',
      scale: { intMinValue: 10, intMaxValue: 200 },
    };
    const matte = {
      width: 4,
      height: 2,
      bitDepth: 8 as const,
      data: new Uint8Array([0, 255, 255, 128, 0, 255, 64, 0]),
      auxType: 'urn:com:apple:photo:2018:aux:portraiteffectsmatte',
    };
    const aperture = 1.4;
    // The 8-sample 10th-percentile raw value is 80; uniform-z inverts it onto
    // the scale [10, 200] → focus = 1 - (80 - 10) / (200 - 10).
    const defaultFocus = resolvePortraitDefaultFocus(depth);
    expect(defaultFocus).toBeCloseTo(1 - 70 / 190, 12);

    const reference = applyPortraitBlur(image, depth, { aperture, matte });
    const cached = applyPortraitBlur(image, depth, {
      aperture,
      matte,
      resolvedDefaultFocus: defaultFocus,
    });
    expect(Array.from(cached)).toEqual(Array.from(reference));

    const defaultOptics = resolvePortraitOptics(
      depth,
      { resolvedDefaultFocus: defaultFocus },
      image,
      0.006
    );
    expect(defaultOptics.focus).toBe(defaultFocus);
    expect(defaultOptics.hasExplicitFocus).toBe(false);

    // Explicit focus wins over a supplied cached plane, and still applies the
    // relaxed explicit-focus matte damping rather than default protection.
    const explicit = applyPortraitBlur(image, depth, {
      aperture,
      matte,
      focus: 0.2,
      resolvedDefaultFocus: 0.95,
    });
    const explicitReference = applyPortraitBlur(image, depth, {
      aperture,
      matte,
      focus: 0.2,
    });
    expect(Array.from(explicit)).toEqual(Array.from(explicitReference));
    const explicitOptics = resolvePortraitOptics(
      depth,
      { focus: 0.2, resolvedDefaultFocus: 0.95 },
      image,
      0.006
    );
    expect(explicitOptics.focus).toBe(0.2);
    expect(explicitOptics.hasExplicitFocus).toBe(true);
    expect(meanAbsDiff(explicit, reference)).toBeGreaterThan(0);
  });

  it('inverts uniform-z (larger stored value = farther) for focus and blur', () => {
    const image = makeImage(32, 16);
    const width = 4;
    const height = 2;
    const data = new Uint8Array(width * height);
    // uniform-z: left column is small z (near), right is large z (far).
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) data[y * width + x] = [0, 85, 170, 255][x];
    }
    const depth: DecodedDepth = {
      width,
      height,
      bitDepth: 8,
      data,
      representation: 'uniform-z',
      scale: { intMinValue: 0, intMaxValue: 255 },
    };
    const out = applyPortraitBlur(image, depth, { aperture: 1.4 });
    const nearLeft = meanRgbDiff(image.data, out, image.width, (x) => x < 8);
    const farRight = meanRgbDiff(image.data, out, image.width, (x) => x >= 24);
    expect(farRight).toBeGreaterThan(0.5);
    expect(farRight).toBeGreaterThan(nearLeft * 3);
  });

  it('blurs far background, keeps the focus plane unchanged, and is monotonic with aperture', () => {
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

    // The internal in-place path produces the same pixels without a copy.
    const inPlaceImage = makeImage(32, 24);
    const inPlace = applyPortraitBlur(inPlaceImage, depth, {
      aperture: 1.4,
      focus: 1,
      inPlace: true,
    });
    expect(inPlace).toBe(inPlaceImage.data);
    expect(Array.from(inPlace)).toEqual(Array.from(wide));
  });

  it('clamps bilinear coordinates at image/depth edges before computing weights', () => {
    const image = makeImage(16, 16);
    // Leftmost depth column is the near focus plane; the next column is far.
    // Pixel x=0 must sample the clamped first column (focus) and stay sharp,
    // never blending toward the far second column.
    const data = new Uint8Array(2 * 2);
    for (let y = 0; y < 2; y++) {
      data[y * 2] = 255;
      data[y * 2 + 1] = 0;
    }
    const depth: DecodedDepth = {
      width: 2,
      height: 2,
      bitDepth: 8,
      data,
      representation: 'uniform-disparity',
      scale: { intMinValue: 0, intMaxValue: 255 },
    };
    const out = applyPortraitBlur(image, depth, { aperture: 1.4, focus: 1 });
    for (let y = 0; y < image.height; y++) {
      const o = (y * image.width) * 4;
      expect(Array.from(out.subarray(o, o + 4))).toEqual(Array.from(image.data.subarray(o, o + 4)));
    }
    // The far right half still changes (the clamp did not break blurring).
    const far = meanRgbDiff(image.data, out, image.width, (x) => x >= 10);
    expect(far).toBeGreaterThan(0.5);
  });

  it('clamps blurred pyramid-level sampling at the far left/top edge', () => {
    const width = 32;
    const height = 16;
    const image = makeImage(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        if (x < 4) {
          image.data[o] = 200;
          image.data[o + 1] = 0;
          image.data[o + 2] = 0;
        } else {
          image.data[o] = 0;
          image.data[o + 1] = 200;
          image.data[o + 2] = 0;
        }
        image.data[o + 3] = 255;
      }
    }
    // Left depth column is far; focus is the near right column. Aperture 5.6
    // produces a non-zero radius at the far left, forcing level sampling at
    // x=0 where the continuous coordinate is negative before the edge clamp.
    const depth: DecodedDepth = {
      width: 2,
      height: 1,
      bitDepth: 8,
      data: new Uint8Array([0, 255]),
      representation: 'uniform-disparity',
      scale: { intMinValue: 0, intMaxValue: 255 },
    };
    const out = applyPortraitBlur(image, depth, { aperture: 5.6, focus: 1 });
    const o = 0;
    expect(out[o + 3]).toBe(255);
    expect(out[o]).toBeGreaterThan(0);
    expect(out[o]).toBeGreaterThan(out[o + 1] * 2);
  });

  it('handles non-divisible dimensions and 1x1 images deterministically', () => {
    const image = makeImage(5, 3);
    const depth = gradientDepth(2, 2);
    const out = applyPortraitBlur(image, depth, { aperture: 1.4 });
    expect(out.length).toBe(image.data.length);
    expect(Array.from(out)).toEqual(Array.from(applyPortraitBlur(image, depth, { aperture: 1.4 })));
    expect(out).not.toBe(image.data);

    const tiny = makeImage(1, 1);
    const tinyOut = applyPortraitBlur(tiny, gradientDepth(1, 1), { aperture: 1.4 });
    expect(Array.from(tinyOut)).toEqual(Array.from(tiny.data));
  });

  it('normalizes 16-bit depth without XMP scale and clamps explicit focus', () => {
    const depth = gradientDepth(4, 4, 16);
    const explicitScale: DecodedDepth = {
      ...depth,
      scale: { intMinValue: 0, intMaxValue: 65535 },
    };
    const withScale = applyPortraitBlur(makeImage(16, 16), explicitScale, {
      aperture: 2,
      focus: 0.5,
    });
    const noScale = applyPortraitBlur(makeImage(16, 16), { ...depth, scale: undefined }, {
      aperture: 2,
      focus: 0.5,
    });
    expect(Array.from(noScale)).toEqual(Array.from(withScale));
    expect(meanAbsDiff(withScale, applyPortraitBlur(makeImage(16, 16), depth, { aperture: 16 }))).toBeGreaterThan(0);

    const focusZero = applyPortraitBlur(makeImage(16, 16), depth, { aperture: 2, focus: 0 });
    const clampedLow = applyPortraitBlur(makeImage(16, 16), depth, { aperture: 2, focus: -1 });
    expect(Array.from(clampedLow)).toEqual(Array.from(focusZero));
    const focusOne = applyPortraitBlur(makeImage(16, 16), depth, { aperture: 2, focus: 1 });
    const clampedHigh = applyPortraitBlur(makeImage(16, 16), depth, { aperture: 2, focus: 2 });
    expect(Array.from(clampedHigh)).toEqual(Array.from(focusOne));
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

  it('preserves premultiplied alpha: transparent far pixels stay zero, opaque near pixels stay opaque', () => {
    const width = 64;
    const height = 32;
    const image = makeImage(width, height);
    // Left 24 columns fully transparent; right columns opaque with a solid
    // color so straight-alpha blurring would visibly bleed color into alpha 0.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        if (x < 24) {
          image.data[o] = 255;
          image.data[o + 1] = 0;
          image.data[o + 2] = 0;
          image.data[o + 3] = 0;
        } else {
          image.data[o] = 10;
          image.data[o + 1] = 200;
          image.data[o + 2] = 30;
          image.data[o + 3] = 255;
        }
      }
    }
    const depth = gradientDepth(2, 2);
    const out = applyPortraitBlur(image, depth, { aperture: 1.4, focus: 1 });
    expect(out).not.toBe(image.data);
    // Far-left background pixels are outside the blur kernel's reach of the
    // opaque half at this size; their premultiplied alpha stays 0 with zero RGB.
    for (let y = 0; y < height; y++) {
      const o = (y * width) * 4;
      expect(Array.from(out.subarray(o, o + 4))).toEqual([0, 0, 0, 0]);
    }
    // Near-plane opaque right pixels stay fully opaque and unchanged.
    const oNear = (5 * width + (width - 1)) * 4;
    expect(Array.from(out.subarray(oNear, oNear + 4))).toEqual([10, 200, 30, 255]);
    // Every fully transparent output pixel has no residual RGB color.
    for (let i = 0; i < out.length; i += 4) {
      if (out[i + 3] === 0) {
        expect([out[i], out[i + 1], out[i + 2]]).toEqual([0, 0, 0]);
      }
    }
    // The blurred boundary reaches semi-transparent values rather than a hard
    // edge, and unpremultiplied colors stay the opaque source color (no red
    // bleed from the fully transparent red texels — straight-alpha averaging
    // would mix them in).
    let semiCount = 0;
    for (let i = 0; i < out.length; i += 4) {
      const alpha = out[i + 3];
      if (alpha > 0 && alpha < 255) {
        semiCount++;
        expect(out[i]).toBeLessThan(40);
        expect(out[i + 1]).toBeGreaterThan(160);
        expect(out[i + 2]).toBeLessThan(80);
      }
    }
    expect(semiCount).toBeGreaterThan(0);
  });
});
