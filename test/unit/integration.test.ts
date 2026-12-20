import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { convertHeic, LibheifDecoder, decodeHeic, getHeicInfo } from '../../src/index';
import { normalizeOrientationTag } from '../../src/render/exif';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/example.heic');
const ALPHA_FIXTURE_PATH = path.resolve(__dirname, '../fixtures/colors-with-alpha.heic');
const ORIENTED_FIXTURE_PATH = path.resolve(__dirname, '../fixtures/exif-orientation-6.heic');
const IROT_FIXTURE_PATH = path.resolve(__dirname, '../fixtures/irot-orientation-6.heic');
const MULTI_IMAGE_FIXTURE_PATH = path.resolve(__dirname, '../fixtures/multi-image.heic');

const hasWasm = fs.existsSync(WASM_PATH);
const hasFixture =
  fs.existsSync(FIXTURE_PATH) &&
  fs.existsSync(ALPHA_FIXTURE_PATH) &&
  fs.existsSync(ORIENTED_FIXTURE_PATH) &&
  fs.existsSync(IROT_FIXTURE_PATH) &&
  fs.existsSync(MULTI_IMAGE_FIXTURE_PATH);
const isCI = typeof process !== 'undefined' && !!process.env.CI;

if (!hasWasm || !hasFixture) {
  if (isCI) {
    // CI must never silently skip the real-WASM pipeline: a missing build or
    // artifact would hide the regressions this suite exists to catch. Let
    // `beforeAll` crash the suite instead.
    console.error(
      '[integration] dist/heic-decoder.wasm or test fixtures are missing in CI — this suite will FAIL.'
    );
  } else {
    console.warn(
      '[integration] Real-WASM integration suite is SKIPPED because dist/heic-decoder.wasm or test/fixtures are missing — run `npm run build` first.'
    );
  }
}

// Integration coverage of the real WASM decoder against real HEIC fixtures.
// Runs in Node, which can decode but not canvas-encode (see the last test).
// Outside CI it skips automatically when build artifacts or fixtures are
// missing (run `npm run build` first); on CI it fails hard.
describe.skipIf((!hasWasm || !hasFixture) && !isCI)('Integration Tests - Real WASM Pipeline', () => {
  let heicBytes: Uint8Array;
  let wasmBinary: ArrayBuffer;

  beforeAll(() => {
    heicBytes = new Uint8Array(fs.readFileSync(FIXTURE_PATH));
    // In Node the WASM must be provided explicitly (no fetch); the browser loads
    // it via `locateFile`/fetch instead.
    wasmBinary = fs.readFileSync(WASM_PATH).buffer;
  });

  it('should decode a real HEIC fixture with the real WASM decoder', async () => {
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();
    const decoded = await decoder.decode(heicBytes);

    expect(decoded).toBeDefined();
    expect(decoded.width).toBeGreaterThan(0);
    expect(decoded.height).toBeGreaterThan(0);
    expect(decoded.data).toBeInstanceOf(Uint8ClampedArray);
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
  });

  it('should instantiate from a shared compiled module via moduleOverrides.instantiateWasm', async () => {
    // Backs the `API.md` recipe: compile once, instantiate per decoder. A glue
    // that ignored the override would fetch and compile itself, so the spy
    // proves the override is honoured.
    const compileSpy = vi.spyOn(WebAssembly, 'compile');
    const compiled = await WebAssembly.compile(wasmBinary);
    compileSpy.mockClear();
    let instantiateCalls = 0;

    const decoder = new LibheifDecoder({
      moduleOverrides: {
        instantiateWasm: (
          imports: WebAssembly.Imports,
          receiveInstance: (instance: WebAssembly.Instance) => void
        ) => {
          instantiateCalls += 1;
          // Synchronous, and must return the exports: `wasmExports` is assigned
          // from `createWasm()`'s return value, so returning undefined clobbers
          // what `receiveInstance` just stored.
          return receiveInstance(new WebAssembly.Instance(compiled, imports));
        },
      },
    });
    await decoder.initialize();
    const decoded = await decoder.decode(heicBytes);

    expect(decoded.width).toBeGreaterThan(0);
    expect(instantiateCalls).toBe(1);
    expect(compileSpy).not.toHaveBeenCalled();
    decoder.free();
    compileSpy.mockRestore();
  });

  it('should return pixel data that outlives the decoder (owned copy, not a WASM view)', async () => {
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();
    const decoded = await decoder.decode(heicBytes);

    decoder.free();

    // The data must stay fully readable after the decoder and its WASM heap are
    // freed.
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
    expect(decoded.data.every((byte) => byte >= 0 && byte <= 255)).toBe(true);
  });

  it(
    'should keep earlier decode results intact when the same decoder decodes again',
    async () => {
      const decoder = new LibheifDecoder({ wasmBinary });
      await decoder.initialize();

      const first = await decoder.decode(heicBytes);

      // Byte-identical fingerprint of the first result. Never deep-compare a
      // large buffer here: an `Array.from` snapshot with `toEqual` walks
      // millions of boxed numbers and alone blew the 5s timeout under CI runner
      // contention. FNV-1a + byte-sum over the whole buffer still catches
      // heap-reuse corruption — the regression this pins is a future `main.cpp`
      // returning a `typed_memory_view` over the heap.
      const fingerprint = (bytes: Uint8ClampedArray): string => {
        let fnv = 0x811c9dc5;
        let sum = 0;
        for (let i = 0; i < bytes.length; i++) {
          const byte = bytes[i];
          fnv = Math.imul(fnv ^ byte, 0x01000193) >>> 0;
          sum = (sum + byte) >>> 0;
        }
        return `${bytes.length}:${fnv.toString(16)}:${sum.toString(16)}`;
      };
      const before = fingerprint(first.data);

      // A second decode on the same instance must not corrupt the first result.
      await decoder.decode(heicBytes);

      expect(fingerprint(first.data)).toBe(before);
      expect(first.data.length).toBe(first.width * first.height * 4);
    },
    // Real WASM init + two full decodes of the 1280x854 fixture: give slow
    // shared CI runners ample headroom over the 5s default.
    30000
  );

  it('should decode a real alpha channel from the colors-with-alpha fixture', async () => {
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();
    const decoded = await decoder.decode(new Uint8Array(fs.readFileSync(ALPHA_FIXTURE_PATH)));

    // 64x64 fixture. The alpha channel must be wired and varied — at least one
    // fully opaque and one semitransparent pixel — so a channel-order or
    // alpha-plane regression from a WASM rebuild fails here.
    expect(decoded.width).toBe(64);
    expect(decoded.height).toBe(64);
    let opaque = 0;
    let semiTransparent = 0;
    for (let i = 3; i < decoded.data.length; i += 4) {
      if (decoded.data[i] === 255) {
        opaque++;
      } else if (decoded.data[i] > 0) {
        semiTransparent++;
      }
    }
    expect(opaque).toBeGreaterThan(0);
    expect(semiTransparent).toBeGreaterThan(0);
  });

  it('should report progress callbacks during a real decode', async () => {
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();

    const progressValues: number[] = [];
    await decoder.decode(heicBytes, (percent) => progressValues.push(percent));

    expect(progressValues.length).toBeGreaterThan(0);
    expect(progressValues[0]).toBeGreaterThanOrEqual(0);
    expect(progressValues[progressValues.length - 1]).toBe(100);
    progressValues.forEach((value) => {
      expect(Number.isFinite(value)).toBe(true);
      // Documented `onProgress` contract: normalized into [0, 100].
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    });
  });

  it('reports EXIF orientation 6 for a file whose only display transform is the Exif tag', async () => {
    // Fixture: stored 1600x1200 landscape with EXIF tag 274 = 6 and no
    // `irot`/`imir` boxes — the class editors produce when they only rewrite
    // EXIF. libheif cannot apply a transform the container does not carry, so
    // the wrapper surfaces the tag and the canvas layer applies it at render.
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();
    const decoded = await decoder.decode(new Uint8Array(fs.readFileSync(ORIENTED_FIXTURE_PATH)));

    expect(decoded.width).toBe(1600);
    expect(decoded.height).toBe(1200);
    expect(decoded.orientation).toBe(6);
    decoder.free();
  });

  it('reports no pending orientation when libheif already applied the irot transform', async () => {
    // Fixture: same content stored landscape with an `irot` 90 box (plus the
    // EXIF tag). libheif applies `irot` at decode, so dimensions come back
    // swapped; the wrapper must not stack the EXIF tag on top — the
    // double-rotation guard.
    const decoder = new LibheifDecoder({ wasmBinary });
    await decoder.initialize();
    const decoded = await decoder.decode(new Uint8Array(fs.readFileSync(IROT_FIXTURE_PATH)));

    expect(decoded.width).toBe(1200);
    expect(decoded.height).toBe(1600);
    expect(decoded.orientation).toBeUndefined();
    decoder.free();
  });

  describe('EXIF passthrough (DecodedImage.exif)', () => {
    const EXIF_MARKER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"

    const decodeFixture = async (file: string) => {
      const decoder = new LibheifDecoder({ wasmBinary });
      await decoder.initialize();
      const decoded = await decoder.decode(new Uint8Array(fs.readFileSync(file)));
      return { decoder, decoded };
    };

    const expectExifBlock = (exif: Uint8Array | undefined): Uint8Array => {
      expect(exif).toBeInstanceOf(Uint8Array);
      const block = exif as Uint8Array;
      expect(block.length).toBeGreaterThanOrEqual(14); // marker + minimal TIFF
      expect(Array.from(block.subarray(0, 6))).toEqual(EXIF_MARKER);
      const le = block[6] === 0x49 && block[7] === 0x49;
      const be = block[6] === 0x4d && block[7] === 0x4d;
      expect(le || be).toBe(true);
      const magic = le
        ? block[8] | (block[9] << 8)
        : (block[8] << 8) | block[9];
      expect(magic).toBe(42);
      return block;
    };

    it('exposes the normalized "Exif\\0\\0"+TIFF block for Exif-item files', async () => {
      const { decoder, decoded } = await decodeFixture(ORIENTED_FIXTURE_PATH);
      const block = expectExifBlock(decoded.exif);
      // The fixture carries orientation 6, so the `0x0112` entry must be inside
      // the preserved TIFF, byte order per the TIFF header.
      const le = block[6] === 0x49;
      const tag = le ? [0x12, 0x01] : [0x01, 0x12];
      const found = Array.from(block).some(
        (_, i) => block[i] === tag[0] && block[i + 1] === tag[1]
      );
      expect(found).toBe(true);
      decoder.free();
    });

    it('reports the Exif block even when irot already drove orientation (preservation is unguarded)', async () => {
      // Apple-style fixture: `irot`/`imir` present means orientation stays
      // undefined, but the Exif item still exists and must be exposed for
      // `preserveExif` consumers.
      const { decoder, decoded } = await decodeFixture(IROT_FIXTURE_PATH);
      expect(decoded.orientation).toBeUndefined();
      expectExifBlock(decoded.exif);
      decoder.free();
    });

    it('omits the exif field for files without an Exif item', async () => {
      const { decoder, decoded } = await decodeFixture(FIXTURE_PATH);
      expect(decoded.exif).toBeUndefined();
      decoder.free();
    });

    it('keeps the exif block fully readable after the decoder is freed', async () => {
      const { decoder, decoded } = await decodeFixture(ORIENTED_FIXTURE_PATH);
      const copy = decoded.exif ? Array.from(decoded.exif) : undefined;
      decoder.free();

      // Owned copy: still matches what was read before `free()`, never a dangling
      // WASM-heap view (which would read zeros after memory reuse).
      expect(decoded.exif && Array.from(decoded.exif)).toEqual(copy);
      expect(copy && copy.length).toBeGreaterThanOrEqual(14);
    });

    it('normalizes the real fixture orientation tag to 1 without mutating the source', async () => {
      // Guards `normalizeOrientationTag` against the production TIFF: real IFD
      // offsets, a real entry table, byte order as libheif emits it.
      const { decoder, decoded } = await decodeFixture(ORIENTED_FIXTURE_PATH);
      const block = expectExifBlock(decoded.exif);

      const readOrientation = (b: Uint8Array): number | undefined => {
        const le = b[6] === 0x49;
        const u16 = (at: number): number =>
          le ? b[at] | (b[at + 1] << 8) : (b[at] << 8) | b[at + 1];
        const u32 = (at: number): number =>
          le
            ? ((b[at + 3] << 24) | (b[at + 2] << 16) | (b[at + 1] << 8) | b[at]) >>> 0
            : ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
        const ifd0 = 6 + u32(10);
        const entries = u16(ifd0);
        for (let i = 0; i < entries; i++) {
          const entry = ifd0 + 2 + i * 12;
          if (u16(entry) === 0x0112) {
            return le ? b[entry + 8] | (b[entry + 9] << 8) : (b[entry + 8] << 8) | b[entry + 9];
          }
        }
        return undefined;
      };

      expect(readOrientation(block)).toBe(6); // fixture's pinned property
      const normalized = normalizeOrientationTag(block);
      expect(normalized).not.toBe(block);
      expect(readOrientation(normalized)).toBe(1);
      expect(readOrientation(block)).toBe(6); // source block never mutated
      decoder.free();
    });
  });

  it('should decode a fixture through decodeHeic and leave the injected decoder alive', async () => {
    // The entry point's caller owns an injected decoder: decodeHeic must
    // decode, return owned pixels, and never free it.
    const decoder = new LibheifDecoder({ wasmBinary });
    const freeSpy = vi.spyOn(decoder, 'free');

    const decoded = await decodeHeic(heicBytes, { decoder });

    expect(decoded.width).toBeGreaterThan(0);
    expect(decoded.height).toBeGreaterThan(0);
    expect(decoded.data).toBeInstanceOf(Uint8ClampedArray);
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
    expect(freeSpy).not.toHaveBeenCalled();

    // Pixels are owned copies: they outlive the decoder the caller frees now.
    decoder.free();
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
    freeSpy.mockRestore();
  });

  it('should report the pending orientation and raw EXIF block through decodeHeic', async () => {
    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const orientedBytes = new Uint8Array(fs.readFileSync(ORIENTED_FIXTURE_PATH));
      const decoded = await decodeHeic(orientedBytes, { decoder });
      // Stored pixels + reported orientation (the caller applies it), and the
      // raw EXIF block rides along for the caller's own encoder.
      expect(decoded.orientation).toBe(6);
      expect(decoded.exif).toBeInstanceOf(Uint8Array);
      expect(decoded.exif!.length).toBeGreaterThan(6);
    } finally {
      decoder.free();
    }
  });

  it('should decode every top-level image of the multi-image fixture via the real C ABI', async () => {
    // The real container the multi-image exports were built for: two
    // independent items. The primary comes first (byte-identical to the
    // single-image decode's golden path) and the second image is genuinely
    // different pixels — not a duplicate of the primary.
    const bytes = new Uint8Array(fs.readFileSync(MULTI_IMAGE_FIXTURE_PATH));
    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const images = await decoder.decodeAll(bytes);

      expect(images).toHaveLength(2);
      for (const image of images) {
        expect([image.width, image.height]).toEqual([64, 64]);
        expect(image.data.length).toBe(64 * 64 * 4);
      }

      const { createHash } = await import('crypto');
      const sha = (d: Uint8ClampedArray): string =>
        createHash('sha256')
          .update(Buffer.from(d.buffer, d.byteOffset, d.length))
          .digest('hex');

      // The primary-first order matches the single-image API exactly.
      const single = await decoder.decode(bytes);
      expect(sha(images[0].data)).toBe(sha(single.data));
      expect(sha(images[1].data)).not.toBe(sha(single.data));
    } finally {
      decoder.free();
    }
  });

  it('should count the example fixture\'s two photos through decodeAll', async () => {
    // getHeicInfo reports imageCount 2 for this fixture; the C ABI must
    // agree — the enumeration semantics are libheif's top-level images,
    // the same ones the JS walker mirrors.
    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const images = await decoder.decodeAll(heicBytes);
      expect(images).toHaveLength(2);
      for (const image of images) {
        expect(image.width).toBeGreaterThan(0);
        expect(image.data.length).toBe(image.width * image.height * 4);
      }
    } finally {
      decoder.free();
    }
  });

  it('should map per-image progress into one monotonic 0-100 band through the real hooks', async () => {
    // The mocked suite pins the band math at the wrapper seam; this proves
    // the per-image __progressCb install/restore loop across consecutive
    // _heic_decode_at calls against libheif's actual hooks — the one joint
    // the mocks cannot represent.
    const bytes = new Uint8Array(fs.readFileSync(MULTI_IMAGE_FIXTURE_PATH));
    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const seen: number[] = [];
      const images = await decoder.decodeAll(bytes, (percent) => seen.push(percent));
      expect(images).toHaveLength(2);
      expect(seen.length).toBeGreaterThan(0);
      for (const percent of seen) {
        expect(percent).toBeGreaterThanOrEqual(0);
        expect(percent).toBeLessThanOrEqual(100);
      }
      // libheif's start hook fires 0 for the first image; the last image's
      // end hook maps to exactly 100.
      expect(seen[0]).toBe(0);
      expect(seen[seen.length - 1]).toBe(100);
    } finally {
      decoder.free();
    }
  });

  it('should put the primary first even when pitm names a non-first item', async () => {
    // The committed fixtures trivialize the C++ swap (pitm is already at the
    // top of their top-level order). Byte-edit a COPY of the fixture's pitm
    // id 1 → 2 in memory: the reordering must make images[0] the green item,
    // matching what the single-image decode returns.
    const edited = new Uint8Array(fs.readFileSync(MULTI_IMAGE_FIXTURE_PATH));
    // Locate the pitm box: the 'pitm' fourcc is the type field; v0 content is
    // version+flags (4 bytes) then the u16 big-endian item id.
    let pitmAt = -1;
    for (let i = 0; i + 10 <= edited.length; i++) {
      if (
        edited[i] === 0x70 /* p */ &&
        edited[i + 1] === 0x69 /* i */ &&
        edited[i + 2] === 0x74 /* t */ &&
        edited[i + 3] === 0x6d /* m */
      ) {
        pitmAt = i;
        break;
      }
    }
    expect(pitmAt, 'fixture has no pitm box').toBeGreaterThan(-1);
    const idOff = pitmAt + 8; // type(4) + version/flags(4)
    expect((edited[idOff] << 8) | edited[idOff + 1], 'sanity: pitm reads 1').toBe(1);
    edited[idOff] = 0;
    edited[idOff + 1] = 2;

    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const images = await decoder.decodeAll(edited);
      expect(images).toHaveLength(2);
      const { createHash } = await import('crypto');
      const sha = (d: Uint8ClampedArray): string =>
        createHash('sha256')
          .update(Buffer.from(d.buffer, d.byteOffset, d.length))
          .digest('hex');
      // images[0] is the single-image decode's result (now the green item),
      // and the remaining image follows.
      const single = await decoder.decode(edited);
      expect(sha(images[0].data)).toBe(sha(single.data));
      expect(sha(images[1].data)).not.toBe(sha(single.data));
      // Green-dominant first pixel (the edited primary), not red.
      expect(images[0].data[1]).toBeGreaterThan(images[0].data[0]);
    } finally {
      decoder.free();
    }
  });

  it('should keep decodeAll and the peek walker in parity on the UDR fixture', async () => {
    // The two classifiers diverge on exotic containers by design (the docs
    // say so); this pins the parity on the fixture most likely to move on a
    // libheif bump: the real iPhone 17 Pro Max UDR capture (grid + gain map +
    // aux items → 1 top-level image on both sides). The heaviest decode in
    // this suite (24.5 MP grid, ~624 ms locally) — explicit headroom so CI
    // contention cannot flake it into being ignored (the golden suite raises
    // its real-decode timeouts for the same reason).
    const udr = new Uint8Array(
      fs.readFileSync(path.resolve(__dirname, '../fixtures/iphone17-pro-max-udr.heic'))
    );
    const info = await getHeicInfo(udr);
    expect(info).not.toBeNull();
    expect(info!.imageCount).toBe(1);
    const decoder = new LibheifDecoder({ wasmBinary });
    try {
      const images = await decoder.decodeAll(udr);
      expect(images).toHaveLength(info!.imageCount);
      expect([images[0].width, images[0].height]).toEqual([5712, 4284]);
    } finally {
      decoder.free();
    }
  }, 20_000);

  it('should reject convertHeic in Node.js environments (no canvas) with a clear error', async () => {
    // Documented behavior: Node decodes raw RGBA and encodes externally, so
    // `convertHeic` needs canvas APIs Node lacks. The environment probe runs
    // before decoding, so the injected decoder is never initialized — fail fast,
    // no wasted WASM load or decode.
    const decoder = new LibheifDecoder({ wasmBinary });
    const initSpy = vi.spyOn(decoder, 'initialize');

    const error = await convertHeic(heicBytes, { to: 'png', decoder }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Canvas is not supported');
    expect(error.code).toBe('unsupported_environment');
    expect(initSpy).not.toHaveBeenCalled();
  });
});
