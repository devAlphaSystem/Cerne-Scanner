import type { WorkGuard } from "../deadline";
import { acquireOpenCvPool, MAX_POOL_TASK_BYTES, poolTaskBytes, type OpenCvPool } from "../detection/opencv-pool";
import { cornersToArray } from "../geometry/points";
import { getOpenCv, type CvMat, type CvRuntime } from "../opencv";
import type { DecodedImage } from "../document/decode-image";
import type { DocumentCorners, PerformanceProfile } from "../types";
import { sourceRowsForBand, warpRows } from "./warp-rows";

/**
 * Represents a perspective-corrected image in RGB pixel form.
 */
export interface WarpedImage {
  /** Contains the corrected image's interleaved RGB bytes. */
  data: Uint8Array;
  /** Specifies the corrected image width in pixels. */
  width: number;
  /** Specifies the corrected image height in pixels. */
  height: number;
}

/**
 * Splits the output into this many row bands, one on the main thread and one per pool worker.
 */
const WARP_BANDS = 3;

/**
 * `remap` asserts that both rasters stay below `SHRT_MAX` on each axis, one pixel less than the warp accepts.
 */
const MAX_REMAP_AXIS = 32_766;

/**
 * Warps the output in row bands, the first on this thread and the others on the pool, or returns `null` when a
 * band would move more than {@link MAX_POOL_TASK_BYTES} through a worker.
 */
async function warpInBands(cv: CvRuntime, pool: OpenCvPool, image: DecodedImage, source: CvMat, transform: CvMat, width: number, height: number, cubic: boolean, guard: WorkGuard): Promise<Uint8Array | null> {
  const inverse = new cv.Mat();
  let matrix: number[];
  try {
    cv.invert(transform, inverse, cv.DECOMP_LU);
    matrix = Array.from(inverse.data64F);
  } finally {
    inverse.delete();
  }
  const rowBytes = width * 3;
  const sourceRowBytes = image.width * 3;
  const bounds = Array.from({ length: WARP_BANDS + 1 }, (_, band) => Math.floor((height * band) / WARP_BANDS));
  const bands = bounds.slice(1, -1).map((rowStart, band) => {
    const rowEnd = bounds[band + 2] ?? height;
    return { rowStart, rowEnd, rows: sourceRowsForBand(matrix, width, rowStart, rowEnd, image.height) ?? { top: 0, bottom: image.height } };
  });
  if (bands.some(({ rowStart, rowEnd, rows }) => poolTaskBytes((rows.bottom - rows.top) * sourceRowBytes, (rowEnd - rowStart) * rowBytes) > MAX_POOL_TASK_BYTES)) return null;
  const data = new Uint8Array(width * height * 3);
  const remote = Promise.all(
    bands.map(({ rowStart, rowEnd, rows }) => {
      const task = { type: "warpRows", sourceWidth: image.width, sourceHeight: rows.bottom - rows.top, sourceTop: rows.top, inverse: matrix, width, rowStart, rowEnd, cubic } as const;
      return pool.run<null>(task, image.data.subarray(rows.top * sourceRowBytes, rows.bottom * sourceRowBytes), data.subarray(rowStart * rowBytes, rowEnd * rowBytes), guard.signal);
    }),
  );
  remote.catch(() => undefined);
  const firstEnd = bounds[1] ?? height;
  warpRows(cv, source, matrix, width, 0, firstEnd, cubic, data.subarray(0, firstEnd * rowBytes));
  await guard.race(remote);
  return data;
}

/**
 * Corrects document perspective by mapping detected corners onto a rectangular output canvas.
 *
 * With the worker pool running, the output is computed in row bands on several threads; each band is the same
 * bytes `warpPerspective` writes for those rows.
 *
 * @param {DecodedImage} image - The decoded source image and its coordinate transform.
 * @param {DocumentCorners} sourceCorners - The document corners in oriented source-image coordinates.
 * @param {number} width - The target canvas width in pixels.
 * @param {number} height - The target canvas height in pixels.
 * @param {PerformanceProfile} performance - The profile that selects interpolation quality.
 * @param {WorkGuard} guard - The operation guard used to enforce cancellation and deadlines.
 * @returns {Promise<WarpedImage>} Resolves with a perspective-corrected RGB image.
 * @throws {ScanFailure} If the operation is aborted or exceeds its deadline.
 * @throws {Error} If OpenCV initialization or perspective transformation fails.
 */
export async function warpPerspective(image: DecodedImage, sourceCorners: DocumentCorners, width: number, height: number, performance: PerformanceProfile, guard: WorkGuard): Promise<WarpedImage> {
  const cv = await getOpenCv();
  guard.check();
  const localCorners = cornersToArray(sourceCorners).map((point) => ({ x: (point.x - image.offsetX) * image.coordinateScaleX, y: (point.y - image.offsetY) * image.coordinateScaleY }));
  let pool: OpenCvPool | null = null;
  let source: CvMat | null = null;
  let destination: CvMat | null = null;
  let sourcePoints: CvMat | null = null;
  let destinationPoints: CvMat | null = null;
  let transform: CvMat | null = null;
  try {
    pool = Math.max(image.width, image.height, width, height) <= MAX_REMAP_AXIS && height >= WARP_BANDS ? acquireOpenCvPool() : null;
    source = cv.matFromArray(image.height, image.width, cv.CV_8UC3, image.data);
    sourcePoints = cv.matFromArray(
      4,
      1,
      cv.CV_32FC2,
      localCorners.flatMap((point) => [point.x, point.y]),
    );
    destinationPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1]);
    transform = cv.getPerspectiveTransform(sourcePoints, destinationPoints);
    const banded = pool === null ? null : await warpInBands(cv, pool, image, source, transform, width, height, performance === "accurate", guard);
    if (banded !== null) {
      guard.check();
      return { data: banded, width, height };
    }
    destination = new cv.Mat();
    const interpolation = performance === "accurate" ? cv.INTER_CUBIC : cv.INTER_LINEAR;
    cv.warpPerspective(source, destination, transform, new cv.Size(width, height), interpolation, cv.BORDER_CONSTANT, new cv.Scalar(255, 255, 255, 255));
    guard.check();
    const data = new Uint8Array(destination.data.length);
    data.set(destination.data);
    return { data, width, height };
  } finally {
    pool?.release();
    transform?.delete();
    destinationPoints?.delete();
    sourcePoints?.delete();
    destination?.delete();
    source?.delete();
  }
}
