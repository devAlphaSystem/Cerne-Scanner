import type { CvMat, CvRuntime } from "../opencv";
import { closeRect } from "./kernels";

/**
 * Names the independent edge maps, in the order their contours are ranked.
 *
 * Each map starts from the same blurred raster and depends on nothing else, which is what lets them run on
 * different threads: `adaptive` uses median-based Canny thresholds, `fixed` uses 45/135, `otsu` thresholds the
 * raster before Canny, and `local` uses a Gaussian adaptive threshold.
 */
export type EdgeMapKind = "adaptive" | "fixed" | "otsu" | "local";

/**
 * Sets the contour filters, copied from the profile so every thread applies exactly the same thresholds.
 */
export interface QuadSearch {
  /** Rejects contours whose absolute area is below this many pixels. */
  minContourArea: number;
  /** Rejects contours whose closed perimeter is below this many pixels. */
  minPerimeter: number;
  /** Lists the `approxPolyDP` epsilons, as fractions of the hull perimeter, in the order they are tried. */
  epsilonRatios: readonly number[];
}

/**
 * Describes one edge map to build from the blurred raster.
 */
export type EdgeMapTask = { kind: "adaptive"; low: number; high: number; closeSize: number } | { kind: "fixed" } | { kind: "otsu" } | { kind: "local"; blockSize: number };

/**
 * Holds one closed edge map and the convex four-point approximations found in it.
 */
export interface EdgeMapResult {
  /** Names the map so results can be put back in ranking order. */
  kind: EdgeMapKind;
  /** Contains the closed binary edge map, one byte per pixel. */
  map: Uint8Array;
  /** Contains eight `int32` values (four x,y vertices in OpenCV order) per approximation, in contour and epsilon order. */
  quads: Int32Array;
}

/**
 * Types the gradient overload of `Canny`, which the binding exports as `Canny1` and the type package omits.
 */
interface GradientCanny {
  Canny1(dx: CvMat, dy: CvMat, edges: CvMat, threshold1: number, threshold2: number, L2gradient: boolean): void;
}

/**
 * Lists the four-vertex convex approximations of every contour that passes the area and perimeter filters.
 *
 * The order is contour order, then epsilon order, which is the order the ranking evaluates them in.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {CvMat} map - The closed edge map.
 * @param {QuadSearch} search - The contour filters.
 * @param {Function} [check] - Called every hundred contours to stop on cancellation or deadline.
 * @returns {Int32Array} Eight values per approximation.
 */
function collectQuads(cv: CvRuntime, map: CvMat, search: QuadSearch, check?: () => void): Int32Array {
  const contours = new cv.MatVector();
  let hierarchy: CvMat | null = null;
  const values: number[] = [];
  try {
    hierarchy = new cv.Mat();
    cv.findContours(map, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let index = 0; index < contours.size(); index += 1) {
      if (index % 100 === 0) check?.();
      const contour = contours.get(index);
      try {
        if (Math.abs(cv.contourArea(contour, false)) < search.minContourArea) continue;
        if (cv.arcLength(contour, true) < search.minPerimeter) continue;
        const hull = new cv.Mat();
        try {
          cv.convexHull(contour, hull, false, true);
          const hullPerimeter = cv.arcLength(hull, true);
          for (const epsilonRatio of search.epsilonRatios) {
            const approximation = new cv.Mat();
            try {
              cv.approxPolyDP(hull, approximation, hullPerimeter * epsilonRatio, true);
              if (approximation.rows !== 4) continue;
              const vertices = approximation.data32S;
              if (vertices.length < 8 || !cv.isContourConvex(approximation)) continue;
              for (let value = 0; value < 8; value += 1) values.push(vertices[value] ?? 0);
            } finally {
              approximation.delete();
            }
          }
        } finally {
          hull.delete();
        }
      } finally {
        contour.delete();
      }
    }
  } finally {
    contours.delete();
    hierarchy?.delete();
  }
  return Int32Array.from(values);
}

/**
 * Closes an edge map with a `closeSize` square (the bytes `morphologyEx(MORPH_CLOSE)` writes, see {@link closeRect})
 * and collects its quadrilaterals.
 */
function finishMap(cv: CvRuntime, kind: EdgeMapKind, edges: CvMat, closeSize: number, search: QuadSearch, check?: () => void): EdgeMapResult {
  const map = closeRect(cv, edges.data, edges.cols, edges.rows, closeSize);
  const closed = cv.matFromArray(edges.rows, edges.cols, cv.CV_8UC1, map);
  try {
    return { kind, map, quads: collectQuads(cv, closed, search, check) };
  } finally {
    closed.delete();
  }
}

/**
 * Builds one edge map from the blurred raster and collects its quadrilaterals.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {CvMat} blur - The 5x5 Gaussian-blurred grayscale raster.
 * @param {EdgeMapTask} task - The map to build.
 * @param {QuadSearch} search - The contour filters.
 * @param {Function} [check] - Called between contours to stop on cancellation or deadline.
 * @returns {EdgeMapResult} The closed map and its quadrilaterals.
 */
export function buildEdgeMap(cv: CvRuntime, blur: CvMat, task: EdgeMapTask, search: QuadSearch, check?: () => void): EdgeMapResult {
  const edges = new cv.Mat();
  const intermediate = new cv.Mat();
  try {
    if (task.kind === "adaptive") {
      cv.Canny(blur, edges, task.low, task.high, 3, true);
      return finishMap(cv, "adaptive", edges, task.closeSize, search, check);
    }
    if (task.kind === "fixed") {
      cv.Canny(blur, edges, 45, 135, 3, true);
      return finishMap(cv, "fixed", edges, 5, search, check);
    }
    if (task.kind === "otsu") {
      cv.threshold(blur, intermediate, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.Canny(intermediate, edges, 20, 80, 3, false);
      return finishMap(cv, "otsu", edges, 5, search, check);
    }
    cv.adaptiveThreshold(blur, intermediate, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, task.blockSize, 7);
    cv.Canny(intermediate, edges, 15, 60, 3, false);
    return finishMap(cv, "local", edges, 7, search, check);
  } finally {
    intermediate.delete();
    edges.delete();
  }
}

/**
 * Builds the adaptive and fixed maps from one shared gradient.
 *
 * `Canny` on an 8-bit image computes a 3x3 `CV_16S` Sobel pair with replicated borders before hysteresis;
 * computing that pair once and passing it to the gradient overload produces the same maps with one Sobel pass
 * fewer.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {CvMat} blur - The 5x5 Gaussian-blurred grayscale raster.
 * @param {{ low: number; high: number; closeSize: number }} adaptive - The adaptive map's thresholds and closing size.
 * @param {QuadSearch} search - The contour filters.
 * @param {Function} [check] - Called between contours to stop on cancellation or deadline.
 * @returns {[EdgeMapResult, EdgeMapResult]} The adaptive and fixed maps.
 */
export function buildGradientMaps(cv: CvRuntime, blur: CvMat, adaptive: { low: number; high: number; closeSize: number }, search: QuadSearch, check?: () => void): [EdgeMapResult, EdgeMapResult] {
  const dx = new cv.Mat();
  const dy = new cv.Mat();
  const adaptiveEdges = new cv.Mat();
  const fixedEdges = new cv.Mat();
  try {
    cv.Sobel(blur, dx, cv.CV_16S, 1, 0, 3, 1, 0, cv.BORDER_REPLICATE);
    cv.Sobel(blur, dy, cv.CV_16S, 0, 1, 3, 1, 0, cv.BORDER_REPLICATE);
    const gradientCanny = cv as unknown as GradientCanny;
    gradientCanny.Canny1(dx, dy, adaptiveEdges, adaptive.low, adaptive.high, true);
    gradientCanny.Canny1(dx, dy, fixedEdges, 45, 135, true);
    return [finishMap(cv, "adaptive", adaptiveEdges, adaptive.closeSize, search, check), finishMap(cv, "fixed", fixedEdges, 5, search, check)];
  } finally {
    fixedEdges.delete();
    adaptiveEdges.delete();
    dy.delete();
    dx.delete();
  }
}

/**
 * Computes rows `[rowStart, rowEnd)` of the Gaussian adaptive threshold of the blurred raster.
 *
 * The threshold blurs with a `blockSize` kernel and replicated borders, so each output row reads `blockSize / 2`
 * rows on either side. Thresholding a band that includes those rows and keeping its middle gives the same bytes
 * as thresholding the whole raster.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {Uint8Array} blur - The blurred raster, row-major.
 * @param {number} width - The raster width.
 * @param {number} height - The raster height.
 * @param {number} rowStart - The first output row.
 * @param {number} rowEnd - One past the last output row.
 * @param {number} blockSize - The odd threshold block size.
 * @returns {Uint8Array} The thresholded rows.
 */
export function localThresholdRows(cv: CvRuntime, blur: Uint8Array, width: number, height: number, rowStart: number, rowEnd: number, blockSize: number): Uint8Array {
  const halo = blockSize >> 1;
  const bandStart = Math.max(0, rowStart - halo);
  const bandEnd = Math.min(height, rowEnd + halo);
  const band = cv.matFromArray(bandEnd - bandStart, width, cv.CV_8UC1, blur.subarray(bandStart * width, bandEnd * width));
  const thresholded = new cv.Mat();
  try {
    cv.adaptiveThreshold(band, thresholded, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, 7);
    return thresholded.data.slice((rowStart - bandStart) * width, (rowEnd - bandStart) * width);
  } finally {
    thresholded.delete();
    band.delete();
  }
}

/**
 * Finishes the `local` map from an already thresholded raster.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime.
 * @param {Uint8Array} thresholded - The Gaussian adaptive threshold of the blurred raster.
 * @param {number} width - The raster width.
 * @param {number} height - The raster height.
 * @param {QuadSearch} search - The contour filters.
 * @returns {EdgeMapResult} The closed map and its quadrilaterals.
 */
export function finishLocalMap(cv: CvRuntime, thresholded: Uint8Array, width: number, height: number, search: QuadSearch): EdgeMapResult {
  const source = cv.matFromArray(height, width, cv.CV_8UC1, thresholded);
  const edges = new cv.Mat();
  try {
    cv.Canny(source, edges, 15, 60, 3, false);
    return finishMap(cv, "local", edges, 7, search);
  } finally {
    edges.delete();
    source.delete();
  }
}
