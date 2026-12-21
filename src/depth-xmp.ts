/**
 * Bounded, fail-safe parser for the XMP block Apple attaches to a Portrait
 * depth auxiliary item (`apdi` scale, `depthData` accuracy/quality, and
 * `depthBlurEffect:SimulatedAperture`).
 *
 * Self-contained and linear-scan only: no regex backtracking, no DOM, no
 * external dependency, and every tag value is length-clamped. Malformed or
 * absent fields are omitted, never thrown — metadata loss is always preferable
 * to failing a depth decode over XMP.
 */
import type { DepthScale } from './types';

export interface ParsedDepthXmp {
  scale?: DepthScale;
  simulatedAperture?: number;
}

/** Matches the WASM wrapper's kMaxDepthXmpBytes cap. */
export const MAX_DEPTH_XMP_BYTES = 64 * 1024;

const MAX_TAG_VALUE_BYTES = 128;

function readTag(text: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const i = text.indexOf(open);
  if (i < 0) return undefined;
  const start = i + open.length;
  const close = `</${tag}>`;
  const j = text.indexOf(close, start);
  if (j < 0 || j - start > MAX_TAG_VALUE_BYTES) return undefined;
  return text.slice(start, j).trim();
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function parseInteger(raw: string | undefined): number | undefined {
  const value = parseFiniteNumber(raw);
  return value !== undefined && Number.isInteger(value) ? value : undefined;
}

// Apple's raw XMP stores format fourccs as decimal integers in some captures
// (1278226488 = 'L008', 1751411059 = 'hdis') and as literal strings in others.
function parseFormat(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  if (/^\d{1,10}$/.test(raw)) {
    const n = Number(raw);
    if (n > 0 && n <= 0xffffffff) {
      const chars = [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff);
      if (chars.every((c) => c >= 0x20 && c <= 0x7e)) {
        return String.fromCharCode(...chars);
      }
    }
  }
  return raw;
}

function parseBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return undefined;
}

/**
 * Parses the depth item's XMP bytes. Returns an object with only the fields
 * that parsed; an all-empty result is `{}`.
 */
export function parseDepthXmp(bytes: Uint8Array): ParsedDepthXmp {
  if (bytes.length === 0 || bytes.length > MAX_DEPTH_XMP_BYTES) return {};
  const text = new TextDecoder().decode(bytes);
  const scale: DepthScale = {};

  const storedFormat = parseFormat(readTag(text, 'apdi:StoredFormat'));
  if (storedFormat !== undefined) scale.storedFormat = storedFormat;
  const nativeFormat = parseFormat(readTag(text, 'apdi:NativeFormat'));
  if (nativeFormat !== undefined) scale.nativeFormat = nativeFormat;
  const intMinValue = parseInteger(readTag(text, 'apdi:IntMinValue'));
  if (intMinValue !== undefined) scale.intMinValue = intMinValue;
  const intMaxValue = parseInteger(readTag(text, 'apdi:IntMaxValue'));
  if (intMaxValue !== undefined) scale.intMaxValue = intMaxValue;
  const floatMinValue = parseFiniteNumber(readTag(text, 'apdi:FloatMinValue'));
  if (floatMinValue !== undefined) scale.floatMinValue = floatMinValue;
  const floatMaxValue = parseFiniteNumber(readTag(text, 'apdi:FloatMaxValue'));
  if (floatMaxValue !== undefined) scale.floatMaxValue = floatMaxValue;
  const accuracy = readTag(text, 'depthData:Accuracy');
  if (accuracy !== undefined && accuracy.length > 0) scale.accuracy = accuracy;
  const quality = readTag(text, 'depthData:Quality');
  if (quality !== undefined && quality.length > 0) scale.quality = quality;
  const filtered = parseBoolean(readTag(text, 'depthData:Filtered'));
  if (filtered !== undefined) scale.filtered = filtered;

  const out: ParsedDepthXmp = {};
  if (Object.keys(scale).length > 0) out.scale = scale;
  const aperture = parseFiniteNumber(readTag(text, 'depthBlurEffect:SimulatedAperture'));
  if (aperture !== undefined && aperture >= 0.5 && aperture <= 64) {
    out.simulatedAperture = aperture;
  }
  return out;
}
