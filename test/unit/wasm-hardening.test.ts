import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string =>
  readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');

// Source-level pins for the C++ wrapper hardening whose observable difference
// is allocation behavior rather than decoded pixels (the real-WASM depth test
// covers the signalled-dimension pre-check behaviorally).
describe('WASM wrapper security hardening pins', () => {
  const cpp = read('build-wasm/wrapper/main.cpp');

  it('caps primary EXIF materialization with a remaining aggregate budget', () => {
    expect(cpp).toContain('const size_t kMaxExifParseBytes = 4 * 1024 * 1024;');
    expect(cpp).toContain('ScopedSecurityLimit exif_block_limit(');
    expect(cpp).toContain('&heif_security_limits::max_memory_block_size, kMaxExifParseBytes');
    expect(cpp).toContain('exif_block_limit.update(exif_budget);');
    expect(cpp).toContain('exif_budget -= msize;');
  });

  it('restores tightened context limits through the RAII guard', () => {
    expect(cpp).toContain('class ScopedSecurityLimit');
    expect(cpp).toContain('~ScopedSecurityLimit()');
    expect(cpp).toContain('ScopedSecurityLimit xmp_block_limit(');
    expect(cpp).toContain('kMaxDepthXmpBytes);');
    expect(cpp).toContain('ScopedSecurityLimit depth_pixel_limit(');
    expect(cpp).toContain('&heif_security_limits::max_image_size_pixels, kMaxDepthPixels');
  });

  it('checks signalled depth dimensions before decoding', () => {
    expect(cpp).toContain('heif_image_handle_get_width(depth_handle)');
    expect(cpp).toContain('depth_dimensions_exceed_limits(signalled_width, signalled_height)');
    expect(cpp).toContain('depth_dimension_error(signalled_width, signalled_height)');
  });
});
