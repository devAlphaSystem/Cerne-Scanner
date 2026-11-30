import type { WorkGuard } from "../deadline";
import { arrayToCorners, cornersToArray, distance, orderCorners, polygonArea, touchesImageFrame } from "../geometry/points";
import { getOpenCv, type CvMat, type CvRuntime } from "../opencv";
import type { ResolvedOptions } from "../options";
import type { DecodedImage } from "../document/decode-image";
import type { DocumentDetection, Point } from "../types";
import { buildEdgeMap, buildGradientMaps, type EdgeMapResult, type QuadSearch } from "./edge-chains";
import { greyAndBlur } from "./kernels";
import { acquireOpenCvPool, type OpenCvPool } from "./opencv-pool";

interface Candidate {
  points: [Point, Point, Point, Point];
  method: "contour";
  areaRatio: number;
  edgeSupport: number;
  score: number;
}

interface FittedLine {
  point: Point;
  direction: Point;
}

/**
 * Describes a one-byte-per-pixel raster: an OpenCV matrix or a plain copy of one.
 */
interface Plane {
  readonly data: Uint8Array;
  readonly cols: number;
  readonly rows: number;
}

/**
 * Describes the outcome of document-candidate analysis for one decoded image.
 */
interface DetectionStats {
  /** Reports how many contour and frame candidates were evaluated. */
  candidatesEvaluated: number;
  /** Provides the selected document detection, or `null` when none qualifies. */
  detection: DocumentDetection | null;
}

const clamp = (value: number, minimum = 0, maximum = 1): number => Math.min(maximum, Math.max(minimum, value));

function medianLuminance(blur: Plane): number {
  const data = blur.data;
  const histogram = new Uint32Array(256);
  for (let index = 0; index < data.length; index += 1) {
    const value = data[index] ?? 0;
    histogram[value] = (histogram[value] ?? 0) + 1;
  }
  const middle = blur.rows * blur.cols * 0.5;
  let count = 0;
  for (let value = 0; value < histogram.length; value += 1) {
    count += histogram[value] ?? 0;
    if (count >= middle) return value;
  }
  return 127;
}

function samplePixel(data: Uint8Array, width: number, height: number, x: number, y: number): number | null {
  const column = Math.round(x);
  const row = Math.round(y);
  if (column < 0 || row < 0 || column >= width || row >= height) return null;
  return data[row * width + column] ?? null;
}

function edgeSupport(points: readonly Point[], edges: Plane): number {
  const data = edges.data;
  const width = edges.cols;
  const height = edges.rows;
  const radius = Math.max(1, Math.min(3, Math.round(Math.min(width, height) / 500)));
  let supported = 0;
  let total = 0;
  for (let side = 0; side < points.length; side += 1) {
    const start = points[side];
    const end = points[(side + 1) % points.length];
    if (start === undefined || end === undefined) continue;
    const samples = Math.max(20, Math.round(distance(start, end) / 3));
    for (let index = 0; index <= samples; index += 1) {
      const t = index / samples;
      const x = start.x + (end.x - start.x) * t;
      const y = start.y + (end.y - start.y) * t;
      let hit = false;
      for (let offsetY = -radius; offsetY <= radius && !hit; offsetY += 1) {
        for (let offsetX = -radius; offsetX <= radius; offsetX += 1) {
          if ((samplePixel(data, width, height, x + offsetX, y + offsetY) ?? 0) > 0) {
            hit = true;
            break;
          }
        }
      }
      supported += hit ? 1 : 0;
      total += 1;
    }
  }
  return total === 0 ? 0 : supported / total;
}

function contrastSupport(points: readonly Point[], gray: Plane): number {
  const data = gray.data;
  const width = gray.cols;
  const height = gray.rows;
  const offset = Math.max(4, Math.min(12, Math.round(Math.min(width, height) * 0.009)));
  let contrast = 0;
  let samplesUsed = 0;
  for (let side = 0; side < points.length; side += 1) {
    const start = points[side];
    const end = points[(side + 1) % points.length];
    if (start === undefined || end === undefined) continue;
    const length = distance(start, end);
    if (length < 1) continue;
    const normal = { x: -(end.y - start.y) / length, y: (end.x - start.x) / length };
    for (let index = 1; index <= 9; index += 1) {
      const t = index / 10;
      const x = start.x + (end.x - start.x) * t;
      const y = start.y + (end.y - start.y) * t;
      const inside = samplePixel(data, width, height, x + normal.x * offset, y + normal.y * offset);
      const outside = samplePixel(data, width, height, x - normal.x * offset, y - normal.y * offset);
      if (inside === null || outside === null) continue;
      contrast += clamp(Math.abs(inside - outside) / 70);
      samplesUsed += 1;
    }
  }
  return samplesUsed === 0 ? 0 : contrast / samplesUsed;
}

function angleScore(points: readonly Point[]): number {
  let score = 0;
  for (let index = 0; index < points.length; index += 1) {
    const previous = points[(index + points.length - 1) % points.length];
    const current = points[index];
    const next = points[(index + 1) % points.length];
    if (previous === undefined || current === undefined || next === undefined) continue;
    const a = { x: previous.x - current.x, y: previous.y - current.y };
    const b = { x: next.x - current.x, y: next.y - current.y };
    const denominator = Math.hypot(a.x, a.y) * Math.hypot(b.x, b.y);
    const angle = denominator === 0 ? 0 : (Math.acos(clamp((a.x * b.x + a.y * b.y) / denominator, -1, 1)) * 180) / Math.PI;
    score += clamp(1 - Math.abs(angle - 90) / 65);
  }
  return score / 4;
}

function parallelScore(points: readonly Point[]): number {
  const directions = points.map((point, index) => {
    const next = points[(index + 1) % points.length] ?? point;
    const length = distance(point, next) || 1;
    return { x: (next.x - point.x) / length, y: (next.y - point.y) / length };
  });
  const first = Math.abs((directions[0]?.x ?? 0) * (directions[2]?.x ?? 0) + (directions[0]?.y ?? 0) * (directions[2]?.y ?? 0));
  const second = Math.abs((directions[1]?.x ?? 0) * (directions[3]?.x ?? 0) + (directions[1]?.y ?? 0) * (directions[3]?.y ?? 0));
  return (first + second) / 2;
}

function evaluateCandidate(points: [Point, Point, Point, Point], method: Candidate["method"], gray: Plane, edges: Plane, minAreaRatio: number): Candidate | null {
  const areaRatio = polygonArea(points) / (gray.cols * gray.rows);
  if (areaRatio < minAreaRatio || areaRatio > 1.08) return null;
  const edgesScore = edgeSupport(points, edges);
  const contrast = contrastSupport(points, gray);
  const angles = angleScore(points);
  const parallel = parallelScore(points);
  const centroid = points.reduce((sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }), { x: 0, y: 0 });
  const centerDistance = Math.hypot(centroid.x - gray.cols / 2, centroid.y - gray.rows / 2) / Math.hypot(gray.cols / 2, gray.rows / 2);
  const center = clamp(1 - centerDistance);
  const widths = [distance(points[0], points[1]), distance(points[2], points[3])];
  const heights = [distance(points[1], points[2]), distance(points[3], points[0])];
  const ratio = Math.max(...widths) / Math.max(1, Math.max(...heights));
  const aspect = ratio >= 0.25 && ratio <= 4 ? 1 : clamp(1 - Math.abs(Math.log(ratio)) / 3);
  const area = clamp((areaRatio - minAreaRatio) / Math.max(0.2, 0.72 - minAreaRatio));
  const score = clamp(area * 0.22 + edgesScore * 0.22 + contrast * 0.22 + angles * 0.14 + parallel * 0.08 + center * 0.07 + aspect * 0.05);
  return { points, method, areaRatio, edgeSupport: edgesScore, score };
}

function candidateDistance(a: Candidate, b: Candidate, diagonal: number): number {
  return a.points.reduce((sum, point, index) => sum + distance(point, b.points[index] ?? point) / diagonal, 0) / 4;
}

function retainCandidate(candidates: Candidate[], candidate: Candidate, maximum: number, diagonal: number): void {
  const duplicate = candidates.findIndex((existing) => candidateDistance(existing, candidate, diagonal) < 0.015);
  if (duplicate >= 0) {
    if ((candidates[duplicate]?.score ?? 0) < candidate.score) candidates[duplicate] = candidate;
  } else {
    candidates.push(candidate);
  }
  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length > maximum) candidates.length = maximum;
}

/**
 * Derives the adaptive map's Canny thresholds from the blurred raster's median.
 *
 * @param {Plane} blur - The blurred grayscale raster.
 * @param {number} closeSize - The closing kernel size for the profile.
 * @returns {{ low: number; high: number; closeSize: number }} The thresholds and closing size.
 */
function adaptiveThresholds(blur: Plane, closeSize: number): { low: number; high: number; closeSize: number } {
  const median = medianLuminance(blur);
  return { low: Math.max(12, median * 0.1), high: Math.max(55, median * 0.34), closeSize };
}

/**
 * Builds the profile's edge maps, in ranking order: adaptive, then fixed and Otsu outside `fast`, then the
 * Gaussian adaptive threshold in `accurate`.
 *
 * With a pool, independent maps run on worker threads while the main thread builds its share; every thread runs
 * the same OpenCV build on the same bytes, so the maps are identical to building them one after another.
 *
 * @param {CvRuntime} cv - The main thread's runtime.
 * @param {CvMat} blur - The blurred grayscale raster.
 * @param {ResolvedOptions} options - The resolved profile.
 * @param {QuadSearch} search - The contour filters.
 * @param {OpenCvPool|null} pool - The worker pool, or `null` to build every map here.
 * @param {WorkGuard} guard - The cancellation and deadline guard.
 * @returns {Promise<EdgeMapResult[]>} The maps in ranking order.
 */
async function buildEdgeMaps(cv: CvRuntime, blur: CvMat, blurBytes: Uint8Array, options: ResolvedOptions, search: QuadSearch, pool: OpenCvPool | null, guard: WorkGuard): Promise<EdgeMapResult[]> {
  const check = (): void => guard.check();
  if (options.performance === "fast") return [buildEdgeMap(cv, blur, { kind: "adaptive", ...adaptiveThresholds(blur, 3) }, search, check)];
  const blockSize = Math.min(51, Math.max(15, Math.round(Math.min(blur.rows, blur.cols) / 32) | 1));
  if (pool === null) {
    const maps = [...buildGradientMaps(cv, blur, adaptiveThresholds(blur, 5), search, check), buildEdgeMap(cv, blur, { kind: "otsu" }, search, check)];
    if (options.performance === "accurate") maps.push(buildEdgeMap(cv, blur, { kind: "local", blockSize }, search, check));
    return maps;
  }

  const width = blur.cols;
  const height = blur.rows;
  if (options.performance === "balanced") {
    const remote = Promise.all([pool.run<EdgeMapResult>({ type: "map", width, height, map: { kind: "fixed" }, search }, blurBytes, null, guard.signal), pool.run<EdgeMapResult>({ type: "map", width, height, map: { kind: "otsu" }, search }, blurBytes, null, guard.signal)]);
    remote.catch(ignoreRejection);
    const local = buildEdgeMap(cv, blur, { kind: "adaptive", ...adaptiveThresholds(blur, 5) }, search, check);
    const [fixed, otsu] = await guard.race(remote);
    return [local, fixed, otsu];
  }

  const middle = Math.floor(height / 2);
  const halves = Promise.all([pool.run<Uint8Array>({ type: "localRows", width, height, rowStart: 0, rowEnd: middle, blockSize }, blurBytes, null, guard.signal), pool.run<Uint8Array>({ type: "localRows", width, height, rowStart: middle, rowEnd: height, blockSize }, blurBytes, null, guard.signal)]);
  halves.catch(ignoreRejection);
  const gradient = buildGradientMaps(cv, blur, adaptiveThresholds(blur, 5), search, check);
  const [top, bottom] = await guard.race(halves);
  const thresholded = new Uint8Array(width * height);
  thresholded.set(top, 0);
  thresholded.set(bottom, top.length);
  const remote = Promise.all([pool.run<EdgeMapResult>({ type: "map", width, height, map: { kind: "otsu" }, search }, blurBytes, null, guard.signal), pool.run<EdgeMapResult>({ type: "localFinish", width, height, search }, thresholded, null, guard.signal)]);
  const [otsu, local] = await guard.race(remote);
  return [...gradient, otsu, local];
}

/**
 * Marks a worker promise as observed, so a failure that arrives after the main thread has already thrown is not
 * reported as an unhandled rejection; the promise is still awaited, which reports the failure normally.
 */
function ignoreRejection(): void {}

function combineMaps(maps: readonly EdgeMapResult[], width: number, height: number): Plane {
  const data = new Uint8Array(width * height);
  const words = data.length >>> 2;
  const combined = new Uint32Array(data.buffer, 0, words);
  for (const { map } of maps) {
    const aligned = (map.byteOffset & 3) === 0;
    if (aligned) {
      const source = new Uint32Array(map.buffer, map.byteOffset, words);
      for (let index = 0; index < words; index += 1) combined[index] = (combined[index] ?? 0) | (source[index] ?? 0);
    }
    for (let index = aligned ? words << 2 : 0; index < data.length; index += 1) data[index] = (data[index] ?? 0) | (map[index] ?? 0);
  }
  return { data, cols: width, rows: height };
}

function quadPoints(quads: Int32Array, offset: number): [Point, Point, Point, Point] | null {
  try {
    return cornersToArray(orderCorners([0, 1, 2, 3].map((index) => ({ x: quads[offset + index * 2] ?? Number.NaN, y: quads[offset + index * 2 + 1] ?? Number.NaN }))));
  } catch {
    return null;
  }
}

function contourCandidates(maps: readonly EdgeMapResult[], gray: Plane, combined: Plane, options: ResolvedOptions, guard: WorkGuard): { candidates: Candidate[]; evaluated: number } {
  const candidates: Candidate[] = [];
  const diagonal = Math.hypot(gray.cols, gray.rows);
  const maximum = options.performance === "fast" ? 40 : options.performance === "balanced" ? 120 : 220;
  let evaluated = 0;
  for (const { quads } of maps) {
    guard.check();
    for (let offset = 0; offset + 8 <= quads.length; offset += 8) {
      const points = quadPoints(quads, offset);
      if (points === null) continue;
      evaluated += 1;
      const candidate = evaluateCandidate(points, "contour", gray, combined, options.minDocumentAreaRatio);
      if (candidate !== null) retainCandidate(candidates, candidate, maximum, diagonal);
    }
  }
  return { candidates, evaluated };
}

function fitSide(points: readonly Point[], start: Point, end: Point): FittedLine {
  if (points.length < 12) return { point: start, direction: { x: end.x - start.x, y: end.y - start.y } };
  const center = points.reduce((sum, point) => ({ x: sum.x + point.x / points.length, y: sum.y + point.y / points.length }), { x: 0, y: 0 });
  let xx = 0;
  let xy = 0;
  let yy = 0;
  for (const point of points) {
    const x = point.x - center.x;
    const y = point.y - center.y;
    xx += x * x;
    xy += x * y;
    yy += y * y;
  }
  const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
  let direction = { x: Math.cos(angle), y: Math.sin(angle) };
  if (direction.x * (end.x - start.x) + direction.y * (end.y - start.y) < 0) direction = { x: -direction.x, y: -direction.y };
  return { point: center, direction };
}

function fitEdgeSide(edges: Plane, start: Point, end: Point): FittedLine {
  const length = distance(start, end);
  if (length < 1) return { point: start, direction: { x: end.x - start.x, y: end.y - start.y } };
  const data = edges.data;
  const width = edges.cols;
  const height = edges.rows;
  const tangent = { x: (end.x - start.x) / length, y: (end.y - start.y) / length };
  const normal = { x: -tangent.y, y: tangent.x };
  const band = Math.max(3, Math.min(10, Math.round(Math.min(width, height) * 0.006)));
  const extension = length * 0.025;
  const minimumX = Math.max(0, Math.floor(Math.min(start.x, end.x) - band - Math.abs(tangent.x) * extension));
  const maximumX = Math.min(width - 1, Math.ceil(Math.max(start.x, end.x) + band + Math.abs(tangent.x) * extension));
  const minimumY = Math.max(0, Math.floor(Math.min(start.y, end.y) - band - Math.abs(tangent.y) * extension));
  const maximumY = Math.min(height - 1, Math.ceil(Math.max(start.y, end.y) + band + Math.abs(tangent.y) * extension));
  const points: Point[] = [];
  for (let y = minimumY; y <= maximumY; y += 1) {
    for (let x = minimumX; x <= maximumX; x += 1) {
      if ((data[y * width + x] ?? 0) === 0) continue;
      const relative = { x: x - start.x, y: y - start.y };
      const along = relative.x * tangent.x + relative.y * tangent.y;
      const across = Math.abs(relative.x * normal.x + relative.y * normal.y);
      if (along >= -extension && along <= length + extension && across <= band) points.push({ x, y });
    }
  }
  return fitSide(points, start, end);
}

function intersectLines(first: FittedLine, second: FittedLine): Point | null {
  const determinant = first.direction.x * second.direction.y - first.direction.y * second.direction.x;
  if (Math.abs(determinant) < 1e-6) return null;
  const delta = { x: second.point.x - first.point.x, y: second.point.y - first.point.y };
  const scale = (delta.x * second.direction.y - delta.y * second.direction.x) / determinant;
  return { x: first.point.x + first.direction.x * scale, y: first.point.y + first.direction.y * scale };
}

function refineCandidate(candidate: Candidate, edges: Plane): Candidate {
  const sides = candidate.points.map((point, index) => fitEdgeSide(edges, point, candidate.points[(index + 1) % 4] ?? point));
  const intersections = [intersectLines(sides[3] ?? sides[0]!, sides[0]!), intersectLines(sides[0]!, sides[1]!), intersectLines(sides[1]!, sides[2]!), intersectLines(sides[2]!, sides[3]!)];
  if (intersections.some((point) => point === null)) return candidate;
  let refined: [Point, Point, Point, Point];
  try {
    refined = cornersToArray(orderCorners(intersections as Point[]));
  } catch {
    return candidate;
  }
  const maximumShift = Math.min(edges.cols, edges.rows) * 0.035;
  if (refined.some((point, index) => distance(point, candidate.points[index] ?? point) > maximumShift) || polygonArea(refined) < polygonArea(candidate.points) * 0.88) return candidate;
  return { ...candidate, points: refined };
}

function frameDetection(gray: Plane, options: ResolvedOptions): DocumentDetection | null {
  if (!options.allowFrameFallback) return null;
  let bright = 0;
  let dark = 0;
  let sum = 0;
  const gridColumns = 4;
  const gridRows = 6;
  const darkCells = new Uint32Array(gridColumns * gridRows);
  const data = gray.data;
  const width = gray.cols;
  const height = gray.rows;
  const columnCells = new Uint8Array(width);
  for (let x = 0; x < width; x += 1) columnCells[x] = Math.min(gridColumns - 1, Math.floor((x * gridColumns) / width));
  for (let y = 0; y < height; y += 1) {
    const rowCell = Math.min(gridRows - 1, Math.floor((y * gridRows) / height)) * gridColumns;
    const rowStart = y * width;
    for (let x = 0; x < width; x += 1) {
      const value = data[rowStart + x] ?? 0;
      sum += value;
      if (value >= 165) bright += 1;
      if (value <= 110) {
        dark += 1;
        const cellIndex = rowCell + (columnCells[x] ?? 0);
        darkCells[cellIndex] = (darkCells[cellIndex] ?? 0) + 1;
      }
    }
  }
  const pixels = height * width;
  const brightRatio = bright / pixels;
  const darkRatio = dark / pixels;
  const mean = sum / pixels;
  const aspect = Math.min(width, height) / Math.max(width, height);
  const occupiedRows = new Set<number>();
  const occupiedColumns = new Set<number>();
  let occupiedCells = 0;
  const minimumCellDarkPixels = Math.max(2, Math.floor(pixels / (gridColumns * gridRows) / 1000));
  for (let index = 0; index < darkCells.length; index += 1) {
    if ((darkCells[index] ?? 0) < minimumCellDarkPixels) continue;
    occupiedCells += 1;
    occupiedRows.add(Math.floor(index / gridColumns));
    occupiedColumns.add(index % gridColumns);
  }
  if (brightRatio < 0.62 || darkRatio < 0.002 || mean < 160 || aspect < 0.35 || occupiedCells < 6 || occupiedRows.size < 3 || occupiedColumns.size < 2) return null;
  const corners = arrayToCorners([
    { x: 0, y: 0 },
    { x: width - 1, y: 0 },
    { x: width - 1, y: height - 1 },
    { x: 0, y: height - 1 },
  ]);
  const confidence = clamp(0.47 + brightRatio * 0.12 + Math.min(0.08, darkRatio * 1.6));
  if (confidence < options.minConfidence) return null;
  return { corners, confidence, method: "frame", areaRatio: 1, edgeSupport: 0, touchesFrame: true, candidatesEvaluated: 1 };
}

/**
 * Selects a document quadrilateral through contour and whole-frame analysis governed by the resolved
 * performance profile.
 *
 * @param {DecodedImage} image - The oriented RGB image raster to analyze.
 * @param {ResolvedOptions} options - The validated detection thresholds and performance profile.
 * @param {WorkGuard} guard - The operation guard used to enforce cancellation and timeout limits.
 * @returns {Promise<DetectionStats>} Resolves with the accepted detection and total number of evaluated candidates.
 * @throws {ScanFailure} If cancellation or the deadline stops the operation.
 * @throws {Error} If OpenCV initialization or processing fails.
 */
export async function detectCorners(image: DecodedImage, options: ResolvedOptions, guard: WorkGuard): Promise<DetectionStats> {
  const cv = await getOpenCv();
  guard.check();
  let pool: OpenCvPool | null = null;
  let blur: CvMat | null = null;
  try {
    pool = options.performance === "fast" ? null : acquireOpenCvPool();
    const smoothed = greyAndBlur(cv, image.data, image.width, image.height, 3);
    const gray: Plane = { data: smoothed.grey, cols: image.width, rows: image.height };
    blur = cv.matFromArray(image.height, image.width, cv.CV_8UC1, smoothed.blur);
    const search: QuadSearch = {
      minContourArea: gray.cols * gray.rows * options.minDocumentAreaRatio * 0.7,
      minPerimeter: Math.min(gray.cols, gray.rows) * 0.8,
      epsilonRatios: options.performance === "fast" ? [0.02, 0.04] : options.performance === "balanced" ? [0.012, 0.02, 0.035, 0.055] : [0.008, 0.014, 0.022, 0.035, 0.05, 0.07],
    };
    const maps = await buildEdgeMaps(cv, blur, smoothed.blur, options, search, pool, guard);
    guard.check();
    const combined = combineMaps(maps, gray.cols, gray.rows);
    const { candidates, evaluated } = contourCandidates(maps, gray, combined, options, guard);
    const best = candidates[0];
    if (best !== undefined && best.score >= options.minConfidence) {
      const refined = options.performance === "fast" ? best : refineCandidate(best, combined);
      const corners = arrayToCorners(refined.points);
      if (refined.areaRatio >= 0.65 && touchesImageFrame(corners, image.width, image.height)) {
        const frame = frameDetection(gray, options);
        if (frame !== null) {
          return { candidatesEvaluated: evaluated + 1, detection: { ...frame, candidatesEvaluated: evaluated + 1 } };
        }
      }
      return {
        candidatesEvaluated: evaluated,
        detection: {
          corners,
          confidence: best.score,
          method: best.method,
          areaRatio: polygonArea(refined.points) / (image.width * image.height),
          edgeSupport: best.edgeSupport,
          touchesFrame: touchesImageFrame(corners, image.width, image.height),
          candidatesEvaluated: evaluated,
        },
      };
    }

    const frame = frameDetection(gray, options);
    return { candidatesEvaluated: evaluated + (frame === null ? 0 : 1), detection: frame === null ? null : { ...frame, candidatesEvaluated: evaluated + 1 } };
  } finally {
    pool?.release();
    blur?.delete();
  }
}
