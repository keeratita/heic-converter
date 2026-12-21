import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeHeicDepth, LibheifDecoder } from '../../src/index';
import { parseDepthXmp } from '../../src/depth-xmp';
import { HeicConverterError } from '../../src/errors';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, '../fixtures');
const WASM_PATH = path.resolve(__dirname, '../../dist/heic-decoder.wasm');
const hasWasm = existsSync(WASM_PATH);
const isCI = typeof process !== 'undefined' && !!process.env.CI;
const readFixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(path.join(FIXTURE_DIR, name)));
const wasmBinary = (): ArrayBuffer =>
  new Uint8Array(readFileSync(WASM_PATH)).buffer as ArrayBuffer;

const sha256 = (data: Uint8Array | Uint16Array): string => createHash('sha256').update(data).digest('hex');

const xmp = (body: string): Uint8Array => new TextEncoder().encode(body);

describe('parseDepthXmp', () => {
  it('parses Apple apdi/depthData/depthBlurEffect tags and normalizes fourcc integers', () => {
    const parsed = parseDepthXmp(
      xmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">
        <rdf:Description xmlns:apdi="a" xmlns:depthData="d" xmlns:depthBlurEffect="e">
          <apdi:StoredFormat>1278226488</apdi:StoredFormat>
          <apdi:NativeFormat>1751411059</apdi:NativeFormat>
          <apdi:IntMinValue>0</apdi:IntMinValue>
          <apdi:IntMaxValue>255</apdi:IntMaxValue>
          <apdi:FloatMinValue>0.348389</apdi:FloatMinValue>
          <apdi:FloatMaxValue>0.655762</apdi:FloatMaxValue>
          <depthData:Accuracy>relative</depthData:Accuracy>
          <depthData:Quality>high</depthData:Quality>
          <depthData:Filtered>True</depthData:Filtered>
          <depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>
        </rdf:Description>
      </x:xmpmeta>`)
    );
    expect(parsed).toEqual({
      scale: {
        storedFormat: 'L008',
        nativeFormat: 'hdis',
        intMinValue: 0,
        intMaxValue: 255,
        floatMinValue: 0.348389,
        floatMaxValue: 0.655762,
        accuracy: 'relative',
        quality: 'high',
        filtered: true,
      },
      simulatedAperture: 2.8,
    });
  });

  it('accepts literal format strings and alternate boolean spellings', () => {
    const parsed = parseDepthXmp(
      xmp(`<apdi:StoredFormat>L008</apdi:StoredFormat>
        <apdi:NativeFormat>hdis</apdi:NativeFormat>
        <depthData:Filtered>0</depthData:Filtered>`)
    );
    expect(parsed).toEqual({
      scale: { storedFormat: 'L008', nativeFormat: 'hdis', filtered: false },
    });
    expect(parseDepthXmp(xmp('<f>yes</f>'))).toEqual({});
    expect(parseDepthXmp(xmp('<depthData:Filtered>yes</depthData:Filtered>'))).toEqual({
      scale: { filtered: true },
    });
    expect(parseDepthXmp(xmp('<depthData:Filtered>false</depthData:Filtered>'))).toEqual({
      scale: { filtered: false },
    });
    expect(parseDepthXmp(xmp('<depthData:Filtered>no</depthData:Filtered>'))).toEqual({
      scale: { filtered: false },
    });
  });

  it('omits malformed, out-of-range, oversized and empty fields fail-safe', () => {
    expect(parseDepthXmp(new Uint8Array(0))).toEqual({});
    expect(parseDepthXmp(new Uint8Array(64 * 1024 + 1))).toEqual({});
    expect(parseDepthXmp(xmp('<apdi:StoredFormat>9999999999</apdi:StoredFormat>'))).toEqual({
      scale: { storedFormat: '9999999999' },
    });
    expect(parseDepthXmp(xmp('<apdi:StoredFormat>0</apdi:StoredFormat>'))).toEqual({
      scale: { storedFormat: '0' },
    });
    expect(
      parseDepthXmp(
        xmp(`<apdi:StoredFormat>12345</apdi:StoredFormat>
          <apdi:IntMinValue>1.5</apdi:IntMinValue>
          <apdi:FloatMinValue>notanumber</apdi:FloatMinValue>
          <depthData:Accuracy></depthData:Accuracy>
          <depthData:Quality>   </depthData:Quality>
          <depthData:Filtered>maybe</depthData:Filtered>
          <depthBlurEffect:SimulatedAperture>0.1</depthBlurEffect:SimulatedAperture>`)
      )
    ).toEqual({ scale: { storedFormat: '12345' } });
    // aperture range boundary > 64 is rejected; valid boundary accepted
    expect(
      parseDepthXmp(xmp('<depthBlurEffect:SimulatedAperture>65</depthBlurEffect:SimulatedAperture>'))
    ).toEqual({});
    expect(
      parseDepthXmp(xmp('<depthBlurEffect:SimulatedAperture>64</depthBlurEffect:SimulatedAperture>'))
    ).toEqual({ simulatedAperture: 64 });
    // unclosed or overlong tag values are ignored
    expect(parseDepthXmp(xmp('<apdi:FloatMinValue>0.5'))).toEqual({});
    expect(
      parseDepthXmp(xmp(`<apdi:FloatMinValue>${'1'.repeat(200)}</apdi:FloatMinValue>`))
    ).toEqual({});
    expect(parseDepthXmp(xmp('<apdi:IntMaxValue></apdi:IntMaxValue>'))).toEqual({});
    expect(parseDepthXmp(xmp('<apdi:IntMaxValue>abc</apdi:IntMaxValue>'))).toEqual({});
    expect(parseDepthXmp(xmp('plain text without tags'))).toEqual({});
  });
});

describe('decodeHeicDepth (real WASM)', () => {
  describe.skipIf(!hasWasm && !isCI)('fixture', () => {
    it('decodes the synthetic portrait fixture depth channel with metadata', async () => {
      const bytes = readFixture('portrait-depth.heic');
      const depth = await decodeHeicDepth(bytes, { decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }) });
      expect(depth).not.toBeNull();
      expect(depth).toMatchObject({
        width: 64,
        height: 64,
        bitDepth: 8,
        representation: 'uniform-disparity',
        scale: {
          storedFormat: 'L008',
          nativeFormat: 'hdis',
          intMinValue: 0,
          intMaxValue: 255,
          floatMinValue: 0.348389,
          floatMaxValue: 0.655762,
          accuracy: 'relative',
          quality: 'high',
          filtered: true,
        },
        simulatedAperture: 2.8,
      });
      expect(depth!.data).toBeInstanceOf(Uint8Array);
      expect(depth!.data.length).toBe(64 * 64);
      expect(depth!.dMin).toBeCloseTo(0.348389, 5);
      expect(depth!.dMax).toBeCloseTo(0.655762, 5);
      expect(depth!.zNear).toBeUndefined();
      expect(depth!.zFar).toBeUndefined();
      expect(sha256(depth!.data)).toBe('4e21994ae448d3d37452c700074c06c251443e68b5e8f69f409d7b2b00e58bb5');
    });

    it('returns null for a container without a depth channel', async () => {
      expect(
        await decodeHeicDepth(readFixture('example.heic'), {
          decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
        })
      ).toBeNull();
    });

    it('reports progress with the final 100 withheld until success', async () => {
      const events: number[] = [];
      await decodeHeicDepth(readFixture('portrait-depth.heic'), {
        decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
        onProgress: (percent) => events.push(percent),
      });
      expect(events[0]).toBe(0);
      expect(events[events.length - 1]).toBe(100);
    });

    it('decodes through a caller-owned LibheifDecoder instance', async () => {
      const decoder = new LibheifDecoder({ wasmBinary: wasmBinary() });
      const depth = await decoder.decodeDepth(readFixture('portrait-depth.heic'));
      expect(depth?.width).toBe(64);
      decoder.free();
    });

    it('rejects non-HEIC bytes with decode_failed', async () => {
      await expect(
        decodeHeicDepth(new Uint8Array([1, 2, 3, 4]), {
          decoder: new LibheifDecoder({ wasmBinary: wasmBinary() }),
        })
      ).rejects.toMatchObject({ code: 'decode_failed' });
    });

    it('surfaces a failed default-decoder init as decoder_init_failed in Node tests', async () => {
      // The fresh entry-owned decoder resolves its glue sibling from src in
      // this test runner (no dist wasm sibling), so init fails typed before
      // any decode work.
      await expect(decodeHeicDepth(readFixture('portrait-depth.heic'))).rejects.toMatchObject({
        code: 'decoder_init_failed',
      });
    });
  });
});

describe('decodeHeicDepth lifecycle and validation', () => {
  it('rejects pre-aborted signals before reading input', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      decodeHeicDepth(readFixture('portrait-depth.heic'), { signal: controller.signal })
    ).rejects.toMatchObject({ code: 'aborted' });
  });

  it('rejects invalid signals', async () => {
    await expect(
      decodeHeicDepth(readFixture('portrait-depth.heic'), {
        signal: 42 as unknown as AbortSignal,
      })
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('rejects an injected decoder without decodeDepth before initialization', async () => {
    const initialize = vi.fn();
    const decoder = {
      initialize,
      decode: vi.fn(),
      free: vi.fn(),
    };
    await expect(
      decodeHeicDepth(readFixture('portrait-depth.heic'), { decoder })
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(initialize).not.toHaveBeenCalled();
  });

  it('uses an injected decoder implementing decodeDepth without freeing it', async () => {
    const fakeDepth = {
      width: 1,
      height: 1,
      bitDepth: 8 as const,
      data: new Uint8Array([7]),
    };
    const decoder = {
      initialize: vi.fn().mockResolvedValue(undefined),
      decode: vi.fn(),
      decodeDepth: vi.fn().mockResolvedValue(fakeDepth),
      free: vi.fn(),
    };
    const result = await decodeHeicDepth(readFixture('portrait-depth.heic'), { decoder });
    expect(result).toBe(fakeDepth);
    expect(decoder.initialize).toHaveBeenCalledTimes(1);
    expect(decoder.free).not.toHaveBeenCalled();
  });

  it('surfaces decoder init failures as decoder_init_failed', async () => {
    const decoder = {
      initialize: vi.fn().mockRejectedValue(new Error('no wasm')),
      decode: vi.fn(),
      decodeDepth: vi.fn(),
      free: vi.fn(),
    };
    await expect(
      decodeHeicDepth(readFixture('portrait-depth.heic'), { decoder })
    ).rejects.toMatchObject({ code: 'decoder_init_failed' });
    expect(decoder.free).not.toHaveBeenCalled();
  });

  it('is a HeicConverterError with invalid_input for unsupported input types', async () => {
    await expect(decodeHeicDepth(42 as unknown as Uint8Array)).rejects.toBeInstanceOf(
      HeicConverterError
    );
  });
});
