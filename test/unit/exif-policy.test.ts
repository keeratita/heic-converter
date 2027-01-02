import { describe, expect, it } from 'vitest';
import {
  formatCarriesExif,
  preservesExif,
  shouldNormalizeExifOrientation,
} from '../../src/exif-rules';
import { planExif, resolveExifEdits } from '../../src/exif-policy';

describe('exif-rules', () => {
  it('reads preserveExif only through the shared predicate', () => {
    expect(preservesExif(true)).toBe(true);
    expect(preservesExif('safe')).toBe(true);
    expect(preservesExif(false)).toBe(false);
    expect(preservesExif(undefined)).toBe(false);
  });

  it('recognizes EXIF-carrying formats case-insensitively', () => {
    for (const format of ['jpeg', 'jpg', 'JPEG', 'Png']) {
      expect(formatCarriesExif(format), format).toBe(true);
    }
    for (const format of ['webp', 'svg', 'avif', 'heic']) {
      expect(formatCarriesExif(format), format).toBe(false);
    }
  });

  it('normalizes the orientation tag unless a pending rotation is kept verbatim', () => {
    expect(shouldNormalizeExifOrientation(undefined, true)).toBe(true);
    expect(shouldNormalizeExifOrientation(undefined, false)).toBe(true);
    expect(shouldNormalizeExifOrientation(1, false)).toBe(true);
    expect(shouldNormalizeExifOrientation(9, false)).toBe(true);
    expect(shouldNormalizeExifOrientation(6, true)).toBe(true);
    expect(shouldNormalizeExifOrientation(6, false)).toBe(false);
  });
});

describe('exif-policy', () => {
  it('returns an empty no-op spec when nothing is requested', () => {
    expect(resolveExifEdits({})).toEqual({ set: {}, strip: [] });
    expect(resolveExifEdits({ preserveExif: false, exif: {} })).toEqual({ set: {}, strip: [] });
  });

  it('passes set edits through and collects explicit strip targets', () => {
    const set = { fNumber: 2.8, iso: 400 };
    const spec = resolveExifEdits({
      preserveExif: true,
      exif: { set, strip: ['gps', 'serial'] },
    });
    expect(spec.set).toBe(set);
    expect(spec.strip).toEqual(['gps', 'serial']);
  });

  it('maps preserveExif "safe" to the gps + serial preset and unions explicit targets', () => {
    expect(resolveExifEdits({ preserveExif: 'safe' })).toEqual({
      set: {},
      strip: ['gps', 'serial'],
    });
    expect(
      resolveExifEdits({ preserveExif: 'safe', exif: { strip: ['serial', 'gps'] } })
    ).toEqual({ set: {}, strip: ['gps', 'serial'] });
    expect(resolveExifEdits({ preserveExif: 'safe', exif: { strip: ['gps'] } })).toEqual({
      set: {},
      strip: ['gps', 'serial'],
    });
  });

  it('never mutates the input options', () => {
    const options = {
      preserveExif: 'safe' as const,
      exif: { set: { make: 'A' }, strip: ['serial' as const] },
    };
    const snapshot = JSON.stringify(options);
    resolveExifEdits(options);
    expect(JSON.stringify(options)).toBe(snapshot);
  });

  it('plans the pre-pass gate from preservation, edit request, block presence and format', () => {
    const base = { format: 'jpeg', hasExif: true };

    const preserve = planExif({ preserveExif: true }, base);
    expect(preserve).toEqual({
      preserve: true,
      spec: { set: {}, strip: [] },
      failClosed: false,
      needsPrepass: true,
    });

    const safe = planExif({ preserveExif: 'safe' }, base);
    expect(safe).toEqual({
      preserve: true,
      spec: { set: {}, strip: ['gps', 'serial'] },
      failClosed: true,
      needsPrepass: true,
    });

    expect(planExif({ preserveExif: true }, { ...base, format: 'webp' }).needsPrepass).toBe(false);
    expect(planExif({ preserveExif: true }, { ...base, hasExif: false }).needsPrepass).toBe(false);
    expect(planExif({ exif: { set: { make: 'Acme' } } }, base)).toMatchObject({
      preserve: false,
      failClosed: false,
      needsPrepass: true,
    });
    expect(planExif(undefined, base).needsPrepass).toBe(false);
  });
});
