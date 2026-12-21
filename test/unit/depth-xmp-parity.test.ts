import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseDepthXmp } from '../../src/depth-xmp';
import { DEPTH_XMP_PARITY_CASES, pickDepthXmpFields } from './helpers/depth-xmp-cases';

const read = (relative: string): string =>
  readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');

// The depth XMP parser is intentionally duplicated between the lazy
// decoder-wrapper chunk and the self-contained inspect walker (sharing it
// would add a shared chunk request to the peek path). The same boundary cases
// run through parseDepthXmp here and getHeicInfo in inspect.test.ts so a
// behavioral divergence fails either way; the C++ XMP cap is pinned against
// the wrapper source.
describe('depth XMP behavioral parity', () => {
  for (const testCase of DEPTH_XMP_PARITY_CASES) {
    it(`parseDepthXmp matches the shared cases: ${testCase.name}`, () => {
      const parsed = parseDepthXmp(new TextEncoder().encode(testCase.xmp));
      expect(
        pickDepthXmpFields({
          floatMinValue: parsed.scale?.floatMinValue,
          floatMaxValue: parsed.scale?.floatMaxValue,
          accuracy: parsed.scale?.accuracy,
          simulatedAperture: parsed.simulatedAperture,
        })
      ).toEqual(testCase.expected);
    });
  }

  it('pins the C++ XMP cap to the same 64 KiB budget', () => {
    const cpp = read('build-wasm/wrapper/main.cpp');
    expect(cpp).toContain('const size_t kMaxDepthXmpBytes = 64 * 1024;');
  });
});
