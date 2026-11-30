import type { CvRuntime, CvMat } from "../opencv";

/**
 * Bounds the coordinate map built per `remap` call to this many destination rows, which keeps the map at
 * eight bytes per pixel of one band instead of the whole output.
 */
const ROWS_PER_REMAP = 64;

/**
 * Extends a band's source rows past the rows its corners map to: one above and two below for the bicubic
 * support, plus two for single-precision rounding of interior coordinates.
 */
const SOURCE_ROW_MARGIN = 4;

/**
 * Returns the source rows a destination band can read, so a worker copies only those into its heap.
 *
 * On a rectangle where the projective denominator keeps one sign, each source coordinate is monotone along every
 * line, so its extremes are at the band's corners. Subtracting the crop's first row from a single-precision
 * `sy` below 2^24 is exact, which keeps every sample identical to warping the whole source.
 *
 * @param {ArrayLike<number>} inverse - The nine entries of the inverted homography, row-major.
 * @param {number} width - The destination width.
 * @param {number} rowStart - The band's first destination row.
 * @param {number} rowEnd - One past the band's last destination row.
 * @param {number} sourceHeight - The source height.
 * @returns {{ top: number; bottom: number }|null} The source rows `[top, bottom)`, or `null` to use the whole source.
 */
export function sourceRowsForBand(inverse: ArrayLike<number>, width: number, rowStart: number, rowEnd: number, sourceHeight: number): { top: number; bottom: number } | null {
  const m = Array.from(inverse);
  const [, , , m3 = 0, m4 = 0, m5 = 0, m6 = 0, m7 = 0, m8 = 0] = m;
  let minimum = Infinity;
  let maximum = -Infinity;
  let positive = 0;
  for (const [x, y] of [
    [0, rowStart],
    [width - 1, rowStart],
    [0, rowEnd - 1],
    [width - 1, rowEnd - 1],
  ] as const) {
    const w = m6 * x + m7 * y + m8;
    if (!(Math.abs(w) > 1e-9)) return null;
    if (w > 0) positive += 1;
    const sy = (m3 * x + m4 * y + m5) / w;
    if (!Number.isFinite(sy)) return null;
    minimum = Math.min(minimum, sy);
    maximum = Math.max(maximum, sy);
  }
  if (positive !== 0 && positive !== 4) return null;
  const top = Math.max(0, Math.floor(minimum) - SOURCE_ROW_MARGIN);
  const bottom = Math.min(sourceHeight, Math.ceil(maximum) + SOURCE_ROW_MARGIN + 1);
  return bottom - top >= 1 && bottom - top < sourceHeight && sourceHeight < 1 << 24 ? { top, bottom } : null;
}

/**
 * Writes the source coordinates OpenCV's bilinear 8-bit perspective kernel computes, in the same
 * single-precision order: `w = x*M6 + y*M7 + M8`, `sx = (x*M0 + y*M1 + M2) / w`, `sy = (x*M3 + y*M4 + M5) / w`.
 *
 * @param {Float32Array} map - The interleaved x,y output for `rowEnd - rowStart` rows.
 * @param {Float32Array} m - The inverse homography, already rounded to single precision.
 * @param {number} width - The destination width.
 * @param {number} rowStart - The first destination row.
 * @param {number} rowEnd - One past the last destination row.
 * @param {number} rowOffset - The first source row held by the cropped source, subtracted from each `sy`.
 */
function fillLinearMap(map: Float32Array, m: Float32Array, width: number, rowStart: number, rowEnd: number, rowOffset: number): void {
  const f = Math.fround;
  const [m0 = 0, m1 = 0, m2 = 0, m3 = 0, m4 = 0, m5 = 0, m6 = 0, m7 = 0, m8 = 0] = m;
  let offset = 0;
  for (let y = rowStart; y < rowEnd; y += 1) {
    const y1 = f(y * m1);
    const y4 = f(y * m4);
    const y7 = f(y * m7);
    for (let x = 0; x < width; x += 1) {
      const w = f(f(f(x * m6) + y7) + m8);
      map[offset] = f(f(f(x * m0) + y1) + m2) / w;
      map[offset + 1] = f(f(f(f(x * m3) + y4) + m5) / w) - rowOffset;
      offset += 2;
    }
  }
}

/**
 * Writes the source coordinates OpenCV's generic bicubic warp computes: the row terms in single precision,
 * then `1 / (Mz + M6*x)` and both products in double precision, rounded to single precision on store.
 *
 * @param {Float32Array} map - The interleaved x,y output for `rowEnd - rowStart` rows.
 * @param {Float32Array} m - The inverse homography, already rounded to single precision.
 * @param {number} width - The destination width.
 * @param {number} rowStart - The first destination row.
 * @param {number} rowEnd - One past the last destination row.
 * @param {number} rowOffset - The first source row held by the cropped source, subtracted from each `sy`.
 */
function fillCubicMap(map: Float32Array, m: Float32Array, width: number, rowStart: number, rowEnd: number, rowOffset: number): void {
  const f = Math.fround;
  const [m0 = 0, m1 = 0, m2 = 0, m3 = 0, m4 = 0, m5 = 0, m6 = 0, m7 = 0, m8 = 0] = m;
  let offset = 0;
  for (let y = rowStart; y < rowEnd; y += 1) {
    const rowX = f(f(y * m1) + m2);
    const rowY = f(f(y * m4) + m5);
    const rowZ = f(f(y * m7) + m8);
    for (let x = 0; x < width; x += 1) {
      const inverseZ = 1 / (rowZ + m6 * x);
      map[offset] = (rowX + m0 * x) * inverseZ;
      map[offset + 1] = f((rowY + m3 * x) * inverseZ) - rowOffset;
      offset += 2;
    }
  }
}

/**
 * Computes destination rows `[rowStart, rowEnd)` of `warpPerspective(source, M, size, interpolation, BORDER_CONSTANT, white)`.
 *
 * Each output pixel depends only on its own absolute coordinates, the source and the inverse matrix, and
 * `remap` with single-precision coordinates runs the same interpolation as the warp kernels, so any split into
 * row bands reproduces the warp byte for byte.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {CvMat} source - The RGB source raster.
 * @param {ArrayLike<number>} inverse - The nine double-precision entries of the inverted homography, row-major.
 * @param {number} width - The destination width.
 * @param {number} rowStart - The first destination row.
 * @param {number} rowEnd - One past the last destination row.
 * @param {boolean} cubic - Selects bicubic instead of bilinear interpolation.
 * @param {Uint8Array} output - Receives rows `[rowStart, rowEnd)`, starting at its first byte.
 * @param {number} [sourceRowOffset=0] - The first source row `source` holds when it is a crop from {@link sourceRowsForBand}.
 */
export function warpRows(cv: CvRuntime, source: CvMat, inverse: ArrayLike<number>, width: number, rowStart: number, rowEnd: number, cubic: boolean, output: Uint8Array, sourceRowOffset = 0): void {
  const matrix = Float32Array.from(inverse);
  const bandRows = Math.max(1, Math.min(ROWS_PER_REMAP, rowEnd - rowStart));
  const map = new Float32Array(width * bandRows * 2);
  const noSecondMap = new cv.Mat();
  const white = new cv.Scalar(255, 255, 255, 255);
  try {
    for (let row = rowStart; row < rowEnd; row += bandRows) {
      const rows = Math.min(bandRows, rowEnd - row);
      if (cubic) fillCubicMap(map, matrix, width, row, row + rows, sourceRowOffset);
      else fillLinearMap(map, matrix, width, row, row + rows, sourceRowOffset);
      const coordinates = cv.matFromArray(rows, width, cv.CV_32FC2, rows === bandRows ? map : map.subarray(0, width * rows * 2));
      const band = new cv.Mat();
      try {
        cv.remap(source, band, coordinates, noSecondMap, cubic ? cv.INTER_CUBIC : cv.INTER_LINEAR, cv.BORDER_CONSTANT, white);
        output.set(band.data, (row - rowStart) * width * 3);
      } finally {
        band.delete();
        coordinates.delete();
      }
    }
  } finally {
    noSecondMap.delete();
  }
}
