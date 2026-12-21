/** Mean absolute RGB difference over pixels matching `predicate`. */
export function meanRgbDiff(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  predicate: (x: number, y: number) => boolean
): number {
  let sum = 0;
  let count = 0;
  const height = a.length / (width * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!predicate(x, y)) continue;
      const o = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) sum += Math.abs(a[o + c] - b[o + c]);
      count += 3;
    }
  }
  return sum / count;
}
