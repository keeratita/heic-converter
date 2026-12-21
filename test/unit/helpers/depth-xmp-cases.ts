export const DEPTH_XMP_FIELDS = [
  'floatMinValue',
  'floatMaxValue',
  'accuracy',
  'simulatedAperture',
] as const;

export interface DepthXmpExpected {
  floatMinValue?: number;
  floatMaxValue?: number;
  accuracy?: string;
  simulatedAperture?: number;
}

export interface DepthXmpParityCase {
  name: string;
  xmp: string;
  expected: DepthXmpExpected;
}

const FULL_XMP = `<x:xmpmeta>
  <apdi:FloatMinValue>0.348389</apdi:FloatMinValue>
  <apdi:FloatMaxValue>0.655762</apdi:FloatMaxValue>
  <depthData:Accuracy>relative</depthData:Accuracy>
  <depthBlurEffect:SimulatedAperture>2.8</depthBlurEffect:SimulatedAperture>
</x:xmpmeta>`;

const padTo = (body: string, length: number): string =>
  body + ' '.repeat(Math.max(0, length - body.length));

const TAG_128 = 'r'.repeat(128);
const TAG_129 = 'r'.repeat(129);

export const DEPTH_XMP_PARITY_CASES: DepthXmpParityCase[] = [
  {
    name: 'extracts overlapping fields',
    xmp: FULL_XMP,
    expected: {
      floatMinValue: 0.348389,
      floatMaxValue: 0.655762,
      accuracy: 'relative',
      simulatedAperture: 2.8,
    },
  },
  {
    name: 'accepts an XMP payload of exactly 64 KiB',
    xmp: padTo(FULL_XMP, 64 * 1024),
    expected: {
      floatMinValue: 0.348389,
      floatMaxValue: 0.655762,
      accuracy: 'relative',
      simulatedAperture: 2.8,
    },
  },
  {
    name: 'rejects an XMP payload over 64 KiB',
    xmp: padTo(FULL_XMP, 64 * 1024 + 1),
    expected: {},
  },
  {
    name: 'accepts a 128-byte tag value',
    xmp: `<depthData:Accuracy>${TAG_128}</depthData:Accuracy>`,
    expected: { accuracy: TAG_128 },
  },
  {
    name: 'rejects a 129-byte tag value',
    xmp: `<depthData:Accuracy>${TAG_129}</depthData:Accuracy>`,
    expected: {},
  },
  {
    name: 'trims tag values',
    xmp: `<depthData:Accuracy>  relative  </depthData:Accuracy>
      <apdi:FloatMinValue> 0.5 </apdi:FloatMinValue>`,
    expected: { accuracy: 'relative', floatMinValue: 0.5 },
  },
  {
    name: 'omits an aperture below 0.5',
    xmp: '<depthBlurEffect:SimulatedAperture>0.499</depthBlurEffect:SimulatedAperture>',
    expected: {},
  },
  {
    name: 'accepts the 0.5 aperture boundary',
    xmp: '<depthBlurEffect:SimulatedAperture>0.5</depthBlurEffect:SimulatedAperture>',
    expected: { simulatedAperture: 0.5 },
  },
  {
    name: 'accepts the 64 aperture boundary',
    xmp: '<depthBlurEffect:SimulatedAperture>64</depthBlurEffect:SimulatedAperture>',
    expected: { simulatedAperture: 64 },
  },
  {
    name: 'omits an aperture above 64',
    xmp: '<depthBlurEffect:SimulatedAperture>64.01</depthBlurEffect:SimulatedAperture>',
    expected: {},
  },
  {
    name: 'omits NaN, empty and whitespace-only fields',
    xmp: `<apdi:FloatMinValue>NaN</apdi:FloatMinValue>
      <apdi:FloatMaxValue></apdi:FloatMaxValue>
      <depthData:Accuracy>   </depthData:Accuracy>`,
    expected: {},
  },
];

export function pickDepthXmpFields(
  source: Partial<Record<keyof DepthXmpExpected, unknown>> | undefined
): DepthXmpExpected {
  const out: DepthXmpExpected = {};
  if (!source) return out;
  for (const field of DEPTH_XMP_FIELDS) {
    const value = source[field];
    if (value !== undefined) {
      (out as Record<string, unknown>)[field] = value;
    }
  }
  return out;
}
