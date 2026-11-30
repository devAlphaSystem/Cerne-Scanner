import type { CvRuntime } from "../opencv";
import { MORPHOLOGY_WASM_BASE64, SMOOTH_WASM_BASE64 } from "./kernels-wasm";

interface MorphologyKernel {
  memory: WebAssembly.Memory;
  rows(src: number, dst: number, pad: number, width: number, height: number, radius: number, op: number): void;
  cols(src: number, dst: number, width: number, height: number, radius: number, op: number): void;
}

interface SmoothKernel {
  memory: WebAssembly.Memory;
  grey(src: number, dst: number, count: number, channels: number): void;
  rows(src: number, dst: number, width: number, height: number): void;
  cols(src: number, dst: number, width: number, height: number, table: number): void;
}

/** Bounds the source rows copied into the grey kernel's memory at once. */
const STAGING_BYTES = 1 << 18;

let morphology: MorphologyKernel | undefined;
let smooth: SmoothKernel | undefined;
let simd: boolean | undefined;

/**
 * Reports, once per thread, whether this runtime runs the kernels. V8 leaves WebAssembly SIMD out where the
 * processor lacks it (SSE4.1 on x64); the OpenCV operations the kernels reproduce then run instead, with the same
 * bytes and the speed of the scanner before the kernels.
 */
function simdAvailable(): boolean {
  simd ??= WebAssembly.validate(Buffer.from(SMOOTH_WASM_BASE64, "base64")) && WebAssembly.validate(Buffer.from(MORPHOLOGY_WASM_BASE64, "base64"));
  return simd;
}

function instantiate<T>(base64: string): T {
  return new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(base64, "base64")), {}).exports as unknown as T;
}

function reserve(memory: WebAssembly.Memory, bytes: number): Uint8Array {
  const have = memory.buffer.byteLength;
  if (bytes > have) memory.grow(Math.ceil((bytes - have) / 65536));
  return new Uint8Array(memory.buffer);
}

function align(offset: number): number {
  return (offset + 15) & ~15;
}

/**
 * Mirrors an index with OpenCV's `BORDER_REFLECT_101`.
 *
 * @param {number} index - The index, possibly outside `[0, length)`.
 * @param {number} length - The axis length, at least 1.
 * @returns {number} The mirrored index.
 */
function reflect101(index: number, length: number): number {
  if (length === 1) return 0;
  let mirrored = index;
  for (;;) {
    if (mirrored < 0) mirrored = -mirrored;
    else if (mirrored >= length) mirrored = 2 * length - 2 - mirrored;
    else return mirrored;
  }
}

/**
 * Computes `cvtColor(RGB2GRAY)` and `GaussianBlur(5x5, 0, 0, BORDER_DEFAULT)` of an 8-bit raster with the bytes
 * OpenCV produces.
 *
 * OpenCV converts with `(R * 9798 + G * 19235 + B * 3735 + 16384) >> 15`, and its 8-bit Gaussian with sigma 0 and
 * size 5 takes the bit-exact fixed-point path, whose kernel is the binomial `[1 4 6 4 1] / 16` on both axes with
 * one rounding after the column pass. The kernel computes both in WebAssembly SIMD; without SIMD, OpenCV does.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime, used when the kernel cannot run.
 * @param {Uint8Array} pixels - Interleaved pixels whose first three channels are R, G and B.
 * @param {number} width - The raster width.
 * @param {number} height - The raster height.
 * @param {number} channels - The interleaved channel count, 3 or 4.
 * @returns {{ grey: Uint8Array; blur: Uint8Array }} New grey and blurred planes, row-major.
 */
export function greyAndBlur(cv: CvRuntime, pixels: Uint8Array, width: number, height: number, channels: number): { grey: Uint8Array; blur: Uint8Array } {
  if (!simdAvailable()) return openCvGreyAndBlur(cv, pixels, width, height, channels);
  smooth ??= instantiate<SmoothKernel>(SMOOTH_WASM_BASE64);
  const kernel = smooth;
  const count = width * height;
  const rowSums = 2 * width;
  const grey = 0;
  const blur = align(grey + count + 16);
  const ring = align(blur + count + 16);
  const table = align(ring + 5 * rowSums + 32);
  const staging = align(table + 20);
  const stagedRows = Math.max(1, Math.min(height, Math.floor(STAGING_BYTES / (width * channels))));
  const heap = reserve(kernel.memory, staging + stagedRows * width * channels);
  for (let row = 0; row < height; row += stagedRows) {
    const rows = Math.min(stagedRows, height - row);
    heap.set(pixels.subarray(row * width * channels, (row + rows) * width * channels), staging);
    kernel.grey(staging, grey + row * width, rows * width, channels);
  }
  const windows = new Int32Array(heap.buffer, table, 5);
  let summed = 0;
  for (let y = 0; y < height; y += 1) {
    for (const last = Math.min(height - 1, y + 2); summed <= last; summed += 1) kernel.rows(grey + summed * width, ring + (summed % 5) * rowSums, width, 1);
    for (let offset = 0; offset < 5; offset += 1) windows[offset] = reflect101(y + offset - 2, height) % 5;
    kernel.cols(ring, blur + y * width, width, 1, table);
  }
  return { grey: heap.slice(grey, grey + count), blur: heap.slice(blur, blur + count) };
}

function openCvGreyAndBlur(cv: CvRuntime, pixels: Uint8Array, width: number, height: number, channels: number): { grey: Uint8Array; blur: Uint8Array } {
  const source = cv.matFromArray(height, width, channels === 4 ? cv.CV_8UC4 : cv.CV_8UC3, pixels);
  const grey = new cv.Mat();
  const blur = new cv.Mat();
  try {
    cv.cvtColor(source, grey, channels === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    cv.GaussianBlur(grey, blur, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);
    return { grey: grey.data.slice(), blur: blur.data.slice() };
  } finally {
    blur.delete();
    grey.delete();
    source.delete();
  }
}

/**
 * Computes `morphologyEx(MORPH_CLOSE)` with a `size` x `size` rectangle, a centred anchor, one iteration and
 * `BORDER_CONSTANT` with `morphologyDefaultBorderValue()`.
 *
 * That border reads as 0 for the dilation and 255 for the erosion, the identities of max and min, so each output
 * is the max (then min) over the window clipped to the image; a rectangle is a row window times a column window,
 * so separable passes give the same bytes. Without WebAssembly SIMD, OpenCV runs the closing itself.
 *
 * @param {CvRuntime} cv - The thread's OpenCV runtime, used when the kernel cannot run.
 * @param {Uint8Array} source - The 8-bit raster, row-major.
 * @param {number} width - The raster width.
 * @param {number} height - The raster height.
 * @param {number} size - The odd kernel size.
 * @returns {Uint8Array} A new closed raster.
 */
export function closeRect(cv: CvRuntime, source: Uint8Array, width: number, height: number, size: number): Uint8Array {
  if (!simdAvailable()) return openCvClose(cv, source, width, height, size);
  morphology ??= instantiate<MorphologyKernel>(MORPHOLOGY_WASM_BASE64);
  const radius = size >> 1;
  const plane = width * height;
  const second = align(plane + 16);
  const pad = 2 * second;
  const heap = reserve(morphology.memory, pad + width + 2 * radius + 16);
  heap.set(source, 0);
  morphology.rows(0, second, pad, width, height, radius, 0);
  morphology.cols(second, 0, width, height, radius, 0);
  morphology.rows(0, second, pad, width, height, radius, 1);
  morphology.cols(second, 0, width, height, radius, 1);
  return heap.slice(0, plane);
}

function openCvClose(cv: CvRuntime, source: Uint8Array, width: number, height: number, size: number): Uint8Array {
  const input = cv.matFromArray(height, width, cv.CV_8UC1, source.slice());
  const closed = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(size, size));
  try {
    cv.morphologyEx(input, closed, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 1, cv.BORDER_CONSTANT, cv.morphologyDefaultBorderValue());
    return closed.data.slice();
  } finally {
    kernel.delete();
    closed.delete();
    input.delete();
  }
}

/**
 * Drops this thread's kernel instances so their WebAssembly memory, which never shrinks, can be collected; the
 * next detection creates new ones.
 *
 * @returns {void}
 */
export function releaseDetectionKernels(): void {
  morphology = undefined;
  smooth = undefined;
}
