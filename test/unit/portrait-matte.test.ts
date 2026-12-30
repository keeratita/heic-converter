import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeHeicMatte,
  getHeicInfo,
  LibheifDecoder,
} from '../../src/index';
import { applyPortraitBlur } from '../../src/render/portrait';
import { HeicConverterError } from '../../src/errors';
import { meanRgbDiff } from './helpers/pixel-diff';
import type { DecodedDepth, DecodedMatte, IHeicDecoder } from '../../src/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '../fixtures');
const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const hasWasm = existsSync(WASM_PATH);
const isCI = typeof process !== 'undefined' && !!process.env.CI;
const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));
const wasmBinary = (): ArrayBuffer =>
  new Uint8Array(readFileSync(WASM_PATH)).buffer as ArrayBuffer;

const PORTRAIT_MATTE_URI = 'urn:com:apple:photo:2018:aux:portraiteffectsmatte';

describe('decodeHeicMatte and getHeicInfo matteTypes (real WASM)', () => {
  describe.skipIf(!hasWasm && !isCI)('fixture', () => {
    it('detects Apple matte URIs via getHeicInfo without booting WASM', async () => {
      const info = await getHeicInfo(readFixture('portrait-depth-matte.heic'));
      expect(info?.hasDepth).toBe(true);
      expect(info?.matteTypes).toEqual([PORTRAIT_MATTE_URI]);

      const plain = await getHeicInfo(readFixture('portrait-depth.heic'));
      expect(plain?.matteTypes).toBeUndefined();
    });

    it('caps matteTypes at 16 distinct Apple matte URIs on synthetic containers', async () => {
      const be16 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];
      const be32 = (v: number): number[] => [
        (v >>> 24) & 0xff,
        (v >>> 16) & 0xff,
        (v >>> 8) & 0xff,
        v & 0xff,
      ];
      const ascii = (s: string): number[] => Array.from(Buffer.from(s, 'ascii'));
      const box = (type: string, payload: number[]): number[] => [
        ...be32(8 + payload.length),
        ...ascii(type),
        ...payload,
      ];
      const fullBox = (type: string, v: number, f: number, payload: number[]): number[] =>
        box(type, [v, (f >>> 16) & 0xff, (f >>> 8) & 0xff, f & 0xff, ...payload]);

      const count = 18;
      const ispe = fullBox('ispe', 0, 0, [...be32(16), ...be32(16)]);
      const ipcoChildren = [...ispe];
      const ipmaEntries: number[] = [...be16(1), 1, 1];
      const irefEntries: number[] = [];
      const infe = (id: number, type: string): number[] =>
        fullBox('infe', 2, 0, [...be16(id), ...be16(0), ...ascii(type), 0]);
      const iinfEntries: number[] = [...infe(1, 'hvc1')];
      for (let i = 0; i < count; i++) {
        iinfEntries.push(...infe(i + 2, 'hvc1'));
        const uri = `urn:com:apple:photo:2020:aux:synthetic${i}matte\0`;
        ipcoChildren.push(...fullBox('auxC', 0, 0, ascii(uri)));
        ipmaEntries.push(...be16(i + 2), 1, i + 2);
        irefEntries.push(...be32(14), ...ascii('auxl'), ...be16(i + 2), ...be16(1), ...be16(1));
      }
      const ftyp = box('ftyp', [...ascii('heic'), ...be32(0), ...ascii('heic')]);
      const pitm = fullBox('pitm', 0, 0, be16(1));
      const iinf = fullBox('iinf', 0, 0, [...be16(count + 1), ...iinfEntries]);
      const ipco = box('ipco', ipcoChildren);
      const ipma = fullBox('ipma', 0, 0, [...be32(count + 1), ...ipmaEntries]);
      const iprp = box('iprp', [...ipco, ...ipma]);
      const iref = fullBox('iref', 0, 0, irefEntries);
      const meta = fullBox('meta', 0, 0, [...pitm, ...iinf, ...iprp, ...iref]);
      const info = await getHeicInfo(new Uint8Array([...ftyp, ...meta]));
      expect(info?.matteTypes).toHaveLength(16);
    });

    it('decodes the portrait effects matte with expected foreground/background polarity', async () => {
      const matte = await decodeHeicMatte(readFixture('portrait-depth-matte.heic'), {
        decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
      });
      expect(matte).not.toBeNull();
      expect(matte?.width).toBe(64);
      expect(matte?.height).toBe(64);
      expect(matte?.bitDepth).toBe(8);
      expect(matte?.auxType).toBe(PORTRAIT_MATTE_URI);
      expect(matte?.data).toBeInstanceOf(Uint8Array);
      expect(matte?.data.length).toBe(64 * 64);

      // Left half was encoded at 255 (foreground subject), right half at 0 (background).
      let leftSum = 0;
      let rightSum = 0;
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 32; x++) {
          leftSum += matte!.data[y * 64 + x];
          rightSum += matte!.data[y * 64 + x + 32];
        }
      }
      expect(leftSum / (32 * 64)).toBeGreaterThan(200);
      expect(rightSum / (32 * 64)).toBeLessThan(55);
    });

    it('returns null when no matching matte exists', async () => {
      const missingOnPlain = await decodeHeicMatte(readFixture('portrait-depth.heic'), {
        decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
      });
      expect(missingOnPlain).toBeNull();

      const wrongUri = await decodeHeicMatte(readFixture('portrait-depth-matte.heic'), {
        auxType: 'urn:com:apple:photo:2019:aux:semantichairmatte',
        decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
      });
      expect(wrongUri).toBeNull();
    });

    it('reports progress and decodes through a caller-owned LibheifDecoder instance', async () => {
      const events: number[] = [];
      const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
      const matte = await decodeHeicMatte(readFixture('portrait-depth-matte.heic'), {
        decoder,
        onProgress: (p) => events.push(p),
      });
      expect(matte?.width).toBe(64);
      expect(events[0]).toBe(0);
      expect(events[events.length - 1]).toBe(100);
      decoder.free();
    });
  });
});

describe('decodeHeicMatte validation and lifecycle', () => {
  it('validates auxType and decoder capability up front', async () => {
    for (const auxType of ['', 'a'.repeat(257), 42 as unknown as string]) {
      await expect(
        decodeHeicMatte(new Uint8Array([1, 2, 3]), { auxType })
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    const unsupported: IHeicDecoder = {
      initialize: vi.fn(),
      decode: vi.fn(),
      free: vi.fn(),
    };
    await expect(
      decodeHeicMatte(new Uint8Array([1, 2, 3]), { decoder: unsupported })
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('handles abort, injected lifecycle, and owned cleanup', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      decodeHeicMatte(new Uint8Array([1, 2, 3]), { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });

    const matte: DecodedMatte = {
      width: 2,
      height: 2,
      bitDepth: 8,
      data: new Uint8Array([255, 255, 0, 0]),
      auxType: PORTRAIT_MATTE_URI,
    };
    const free = vi.fn();
    const decoder: IHeicDecoder = {
      initialize: vi.fn(async () => {}),
      decode: vi.fn(),
      decodeMatte: vi.fn(async () => matte),
      free,
    };
    expect(await decodeHeicMatte(new Uint8Array([1, 2, 3]), { decoder })).toEqual(matte);
    expect(free).not.toHaveBeenCalled();

    // Default owned path without dist sibling wasm surfaces decoder_init_failed cleanly.
    await expect(decodeHeicMatte(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
      code: 'decoder_init_failed',
    });
  });

  it('discards a matte facade call made after free() during load', async () => {
    const decoder = new LibheifDecoder();
    const pending = decoder.decodeMatte(new Uint8Array([1, 2, 3]));
    decoder.free();
    await expect(pending).rejects.toMatchObject({ code: 'decode_failed' });
  });
});

describe('applyPortraitBlur matte protection and explicit focus', () => {
  function checkerboard(width: number, height: number): {
    data: Uint8ClampedArray;
    width: number;
    height: number;
  } {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        const v = (x + y) % 2 === 0 ? 240 : 15;
        data[o] = v;
        data[o + 1] = 255 - v;
        data[o + 2] = v;
        data[o + 3] = 255;
      }
    }
    return { data, width, height };
  }

  it('rejects malformed matte planes with decode_failed', () => {
    const image = checkerboard(8, 8);
    const depth: DecodedDepth = {
      width: 4,
      height: 4,
      bitDepth: 8,
      data: new Uint8Array(16).fill(0),
    };
    for (const bad of [
      { width: 0, height: 2, bitDepth: 8, data: new Uint8Array(0), auxType: PORTRAIT_MATTE_URI },
      { width: 2, height: 0, bitDepth: 8, data: new Uint8Array(0), auxType: PORTRAIT_MATTE_URI },
      { width: 2.5, height: 2, bitDepth: 8, data: new Uint8Array(5), auxType: PORTRAIT_MATTE_URI },
      { width: 2, height: 2, bitDepth: 8, data: new Uint8Array(1), auxType: PORTRAIT_MATTE_URI },
    ] as DecodedMatte[]) {
      let caught: unknown;
      try {
        applyPortraitBlur(image, depth, { aperture: 2, matte: bad });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HeicConverterError);
      expect((caught as HeicConverterError).code).toBe('decode_failed');
    }
  });

  it('protects foreground matte pixels under default focus and relaxes damping when refocused behind', () => {
    const width = 32;
    const height = 16;
    const image = checkerboard(width, height);
    // All background depth (0) while default focus lands at 0 -> use mixed depth
    // so both halves have CoC without the matte.
    const depthData = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        depthData[y * width + x] = y < height / 2 ? 250 : 20;
      }
    }
    const depth: DecodedDepth = {
      width,
      height,
      bitDepth: 8,
      data: depthData,
      representation: 'uniform-disparity',
    };
    const matteData = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        matteData[y * width + x] = x < width / 2 ? 255 : 0;
      }
    }
    const matte8: DecodedMatte = {
      width,
      height,
      bitDepth: 8,
      data: matteData,
      auxType: PORTRAIT_MATTE_URI,
    };

    const withMatte = applyPortraitBlur(image, depth, { aperture: 1.4, matte: matte8 });
    const leftProtectedDiff = meanRgbDiff(
      image.data,
      withMatte,
      width,
      (x, y) => x < width / 2 && y >= height / 2
    );
    const rightBlurredDiff = meanRgbDiff(
      image.data,
      withMatte,
      width,
      (x, y) => x >= width / 2 && y >= height / 2
    );
    expect(leftProtectedDiff).toBe(0);
    expect(rightBlurredDiff).toBeGreaterThan(5);

    // 16-bit matte with explicit focus dragged behind the foreground subject relaxes damping.
    const matte16Data = new Uint16Array(width * height);
    for (let i = 0; i < matte16Data.length; i++) {
      matte16Data[i] = matteData[i] * 257;
    }
    const matte16: DecodedMatte = {
      width,
      height,
      bitDepth: 16,
      data: matte16Data,
      auxType: PORTRAIT_MATTE_URI,
    };
    const refocused = applyPortraitBlur(image, depth, {
      aperture: 1.4,
      focus: 0.1,
      matte: matte16,
    });
    const foregroundRefocusedDiff = meanRgbDiff(
      image.data,
      refocused,
      width,
      (x, y) => x < width / 2 && y < height / 2
    );
    expect(foregroundRefocusedDiff).toBeGreaterThan(5);
  });
});
