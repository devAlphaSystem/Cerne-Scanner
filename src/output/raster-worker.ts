import type * as WorkerThreads from "node:worker_threads";
import type * as Zlib from "node:zlib";

/**
 * Describes one horizontal strip of enhancement and encoding work handed to a raster worker.
 */
export interface StripTask {
  /**
   * Holds the whole source raster at offset zero, shared by every strip of the same image. The pool reuses the
   * same few arenas for every job, so the copies a worker keeps until its own garbage collection runs never
   * pin memory beyond them.
   */
  arena: SharedArrayBuffer;
  /** Gives the arena offset that receives the enhanced raster when the caller needs raw pixels, or `null` for PNG-only work. */
  targetOffset: number | null;
  /** Specifies the raster width in pixels. */
  width: number;
  /** Specifies the raster height in pixels. */
  height: number;
  /** Specifies the interleaved channel count of the source and target rasters, either 1 or 3. */
  bands: number;
  /** Selects the CLAHE window and slope, or `null` to pass pixels through unchanged. */
  clahe: { width: number; height: number; maxSlope: number } | null;
  /** Requests a PNG IDAT chunk for the strip, or `null` when only raw pixels are needed. */
  png: { level: number; first: boolean; last: boolean } | null;
  /** Specifies the first row of the strip. */
  rowStart: number;
  /** Specifies the row after the last row of the strip. */
  rowEnd: number;
}

/**
 * Describes the outcome of one strip.
 */
export interface StripResult {
  /** Holds the complete IDAT chunk (length, type, data, CRC) when PNG output was requested. */
  chunk: Uint8Array | null;
  /** Reports the Adler-32 partial sum of the strip's uncompressed scanlines, started from zero. */
  adlerA: number;
  /** Reports the Adler-32 weighted partial sum of the strip's uncompressed scanlines, started from zero. */
  adlerB: number;
  /** Reports the number of uncompressed scanline bytes the strip contributed. */
  length: number;
}

/**
 * Reports a worker's start-up, once its kernels are warm, or the outcome of one strip.
 */
export type RasterReply = { type: "ready" } | { type: "done"; result: StripResult } | { type: "error"; rangeError: boolean; message: string };

/**
 * Runs inside every raster worker and serves {@link StripTask} messages.
 *
 * The function body is the worker program: the pool turns it into source text, so it must not reference
 * anything outside its own scope. Its modules arrive as arguments for the same reason.
 *
 * The CLAHE here reproduces libvips `hist_local` exactly. libvips clips every histogram bin at `max_slope`
 * counts (not at a multiple of the mean), so the result for a pixel depends only on `min(count, maxSlope)`
 * per bin of its window: for slope 1 that is the window's occupancy bitmap, for slope 2 the occupancy
 * bitmap plus a "two or more" bitmap. Per-column bitmaps come from per-column counts updated one row at a
 * time, and the window bitmap is their OR (or saturating pair count) over the window width, computed with
 * van Herk / Gil-Werman prefix and suffix passes, so every pixel costs a fixed number of word operations
 * instead of a histogram update per window row. Those steps run in a WebAssembly SIMD kernel assembled from
 * clahe.wat, whose compiled module the pool hands every worker as `workerData`.
 *
 * @param {typeof WorkerThreads} threads - The `node:worker_threads` module of the worker.
 * @param {typeof Zlib} zlib - The `node:zlib` module of the worker.
 * @returns {void}
 */
export function rasterWorkerProgram(threads: typeof WorkerThreads, zlib: typeof Zlib): void {
  const ADLER_MODULUS = 65521;
  const CRC_TABLE = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }

  function crc32(bytes: Uint8Array, start: number, end: number): number {
    let c = -1;
    for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 255]! ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  }

  const byteScratch = new Map<string, Uint8Array>();

  /** Returns a reusable byte view of the given length; its contents are whatever the last user left. */
  function bytes(key: string, length: number): Uint8Array {
    let buffer = byteScratch.get(key);
    if (buffer === undefined || buffer.length < length) {
      buffer = new Uint8Array(length);
      byteScratch.set(key, buffer);
    }
    return buffer.subarray(0, length);
  }

  function mirror(i: number, n: number): number {
    const period = 2 * n;
    const m = ((i % period) + period) % period;
    return m < n ? m : period - 1 - m;
  }

  /** Describes the exports of the CLAHE kernel assembled from clahe.wat. */
  interface ClaheKernel {
    memory: WebAssembly.Memory;
    addRow(row: number, bands: number, width: number, counts: number, occ: number, colBytes: number, planes: number): void;
    slideRow(out: number, into: number, bands: number, width: number, counts: number, occ: number, colBytes: number, planes: number): void;
    passesOne(occ: number, colOf: number, pre: number, suf: number, span: number, winW: number): void;
    passesTwo(occ: number, colOf: number, pre: number, suf: number, span: number, winW: number): void;
    queryOne(src: number, bands: number, width: number, winW: number, area: number, pre: number, suf: number, mask: number, scale: number, dst: number): void;
    queryTwo(src: number, bands: number, width: number, winW: number, area: number, pre: number, suf: number, mask: number, scale: number, dst: number): void;
  }

  const kernel = new WebAssembly.Instance(threads.workerData as WebAssembly.Module, {}).exports as unknown as ClaheKernel;
  /** Holds, for every grey level t, the 256-bit bitmap of levels 0 through t, as eight 32-bit words. */
  const MASK_OFFSET = 0;
  /** Holds the area-to-level table of the current window, up to the largest window area plus one. */
  const SCALE_OFFSET = 256 * 32;
  const LARGEST_AREA = 255 * 255;
  let scaleArea = -1;

  function reserve(bytes: number): Uint8Array {
    const have = kernel.memory.buffer.byteLength;
    if (bytes > have) kernel.memory.grow(Math.ceil((bytes - have) / 65536));
    return new Uint8Array(kernel.memory.buffer);
  }

  {
    reserve(SCALE_OFFSET + LARGEST_AREA + 1);
    const masks = new Int32Array(kernel.memory.buffer, MASK_OFFSET, 256 * 8);
    for (let t = 0; t < 256; t += 1) for (let w = 0; w < 8; w += 1) masks[t * 8 + w] = w < t >>> 5 ? -1 : w === t >>> 5 ? (2 << (t & 31)) - 1 : 0;
  }

  function align(offset: number): number {
    return (offset + 15) & ~15;
  }

  /**
   * Computes CLAHE rows [rowStart, rowEnd) of `src` and returns them as a view of the kernel's memory, whose row 0
   * is `rowStart`; the view stays valid until the next call.
   *
   * The kernel reproduces libvips `hist_local` exactly (see the doc comment of this program): the rows a strip's
   * windows read are copied, mirrored at the image edges, into the kernel's memory, and each output row costs one
   * call to the column-update, block-pass and query functions, so every one of them is optimized after the first
   * rows.
   */
  function claheRows(src: Uint8Array, width: number, height: number, bands: number, winW: number, winH: number, slope: number, rowStart: number, rowEnd: number): Uint8Array {
    if (slope !== 1 && slope !== 2) throw new RangeError("Unsupported CLAHE slope.");
    if (winH > 255 || winW > 255) throw new RangeError("Unsupported CLAHE window size.");
    const area = winW * winH;
    const halfW = winW >> 1;
    const halfH = winH >> 1;
    const span = width + winW - 1;
    const colBytes = 32 * slope;
    const stride = width * bands;
    const rows = rowEnd - rowStart;
    const sourceRows = rows + winH - 1;
    const colOf = align(SCALE_OFFSET + LARGEST_AREA + 1);
    const counts = align(colOf + span * 4);
    const occ = align(counts + width * 256);
    const pre = align(occ + width * colBytes);
    const suf = align(pre + span * colBytes);
    const source = align(suf + span * colBytes);
    const output = align(source + sourceRows * stride);
    const heap = reserve(output + rows * stride);
    if (scaleArea !== area) {
      for (let s = 0; s <= area; s += 1) heap[SCALE_OFFSET + s] = Math.floor((255 * s) / area);
      scaleArea = area;
    }
    const columns = new Int32Array(heap.buffer, colOf, span);
    for (let x = 0; x < span; x += 1) columns[x] = mirror(x - halfW, width) * colBytes;
    for (let i = 0; i < sourceRows; i += 1) {
      const row = mirror(rowStart - halfH + i, height) * stride;
      heap.set(src.subarray(row, row + stride), source + i * stride);
    }
    const passes = slope === 1 ? kernel.passesOne : kernel.passesTwo;
    const query = slope === 1 ? kernel.queryOne : kernel.queryTwo;
    for (let band = 0; band < bands; band += 1) {
      heap.fill(0, counts, counts + width * 256);
      heap.fill(0, occ, occ + width * colBytes);
      for (let r = 0; r < winH; r += 1) kernel.addRow(source + r * stride + band, bands, width, counts, occ, colBytes, slope);
      for (let y = 0; y < rows; y += 1) {
        if (y > 0) kernel.slideRow(source + (y - 1) * stride + band, source + (y - 1 + winH) * stride + band, bands, width, counts, occ, colBytes, slope);
        passes(occ, colOf, pre, suf, span, winW);
        query(source + (y + halfH) * stride + band, bands, width, winW, area, pre, suf, MASK_OFFSET, SCALE_OFFSET, output + y * stride + band);
      }
    }
    return heap.subarray(output, output + rows * stride);
  }

  /** Filters one scanline with libpng's minimum-sum-of-absolute-differences choice and writes it at `o`. */
  function filterRow(rows: Uint8Array, cur: number, prv: number, rowBytes: number, bpp: number, out: Uint8Array, o: number, candidates: Uint8Array): void {
    let best = 0;
    let bestSum = 0;
    for (let i = 0; i < rowBytes; i += 1) {
      const v = rows[cur + i]!;
      bestSum += v < 128 ? v : 256 - v;
    }
    let sum = 0;
    for (let i = 0; i < rowBytes && sum < bestSum; i += 1) {
      const v = (rows[cur + i]! - (i >= bpp ? rows[cur + i - bpp]! : 0)) & 255;
      candidates[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
    if (sum < bestSum) {
      best = 1;
      bestSum = sum;
    }
    sum = 0;
    for (let i = 0; i < rowBytes && sum < bestSum; i += 1) {
      const v = (rows[cur + i]! - (prv >= 0 ? rows[prv + i]! : 0)) & 255;
      candidates[rowBytes + i] = v;
      sum += v < 128 ? v : 256 - v;
    }
    if (sum < bestSum) {
      best = 2;
      bestSum = sum;
    }
    sum = 0;
    for (let i = 0; i < rowBytes && sum < bestSum; i += 1) {
      const left = i >= bpp ? rows[cur + i - bpp]! : 0;
      const up = prv >= 0 ? rows[prv + i]! : 0;
      const v = (rows[cur + i]! - ((left + up) >> 1)) & 255;
      candidates[2 * rowBytes + i] = v;
      sum += v < 128 ? v : 256 - v;
    }
    if (sum < bestSum) {
      best = 3;
      bestSum = sum;
    }
    sum = 0;
    for (let i = 0; i < rowBytes && sum < bestSum; i += 1) {
      const a = i >= bpp ? rows[cur + i - bpp]! : 0;
      const b = prv >= 0 ? rows[prv + i]! : 0;
      const c = i >= bpp && prv >= 0 ? rows[prv + i - bpp]! : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const v = (rows[cur + i]! - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      candidates[3 * rowBytes + i] = v;
      sum += v < 128 ? v : 256 - v;
    }
    if (sum < bestSum) best = 4;
    out[o] = best;
    if (best === 0) out.set(rows.subarray(cur, cur + rowBytes), o + 1);
    else out.set(candidates.subarray((best - 1) * rowBytes, best * rowBytes), o + 1);
  }

  /**
   * Filters `count` scanlines of `bpp`-byte pixels. `rows` holds the previous scanline first when `hasPrevious` is true.
   */
  function filterScanlines(rows: Uint8Array, rowBytes: number, bpp: number, count: number, hasPrevious: boolean, key: string): Uint8Array {
    const out = bytes(key, count * (rowBytes + 1));
    const candidates = bytes("candidates", rowBytes * 4);
    for (let row = 0; row < count; row += 1) {
      const cur = (hasPrevious ? row + 1 : row) * rowBytes;
      filterRow(rows, cur, hasPrevious || row > 0 ? cur - rowBytes : -1, rowBytes, bpp, out, row * (rowBytes + 1), candidates);
    }
    return out;
  }

  /**
   * Turns filtered grey scanlines into the filtered scanlines of the same image stored as RGB.
   *
   * With R = G = B every PNG filter works on each channel exactly as on the grey value, and every
   * filter's sum of absolute differences is three times the grey one, so the filter choice is the same
   * and each filtered grey byte simply appears three times.
   */
  function expandGreyScanlines(grey: Uint8Array, width: number, count: number): Uint8Array {
    const out = bytes("scanlines", count * (width * 3 + 1));
    for (let row = 0; row < count; row += 1) {
      let i = row * (width + 1);
      let o = row * (width * 3 + 1);
      out[o] = grey[i]!;
      i += 1;
      o += 1;
      for (let x = 0; x < width; x += 1, i += 1, o += 3) {
        const v = grey[i]!;
        out[o] = v;
        out[o + 1] = v;
        out[o + 2] = v;
      }
    }
    return out;
  }

  function runStrip(task: StripTask): { result: StripResult; transfer: ArrayBuffer[] } {
    const stride = task.width * task.bands;
    const source = new Uint8Array(task.arena, 0, stride * task.height);
    const withPrevious = task.png !== null && task.rowStart > 0;
    const first = withPrevious ? task.rowStart - 1 : task.rowStart;
    let rows: Uint8Array;
    if (task.clahe === null) {
      rows = source.subarray(first * stride, task.rowEnd * stride);
    } else {
      rows = claheRows(source, task.width, task.height, task.bands, task.clahe.width, task.clahe.height, task.clahe.maxSlope, first, task.rowEnd);
    }
    if (task.targetOffset !== null) new Uint8Array(task.arena, task.targetOffset + task.rowStart * stride, (task.rowEnd - task.rowStart) * stride).set(rows.subarray((task.rowStart - first) * stride));
    if (task.png === null) return { result: { chunk: null, adlerA: 0, adlerB: 0, length: 0 }, transfer: [] };

    const count = task.rowEnd - task.rowStart;
    const scanlines = task.bands === 3 ? filterScanlines(rows, task.width * 3, 3, count, withPrevious, "scanlines") : expandGreyScanlines(filterScanlines(rows, task.width, 1, count, withPrevious, "greyScanlines"), task.width, count);
    let a = 0;
    let b = 0;
    for (let i = 0; i < scanlines.length;) {
      const end = Math.min(scanlines.length, i + 3800);
      for (; i < end; i += 1) {
        a += scanlines[i]!;
        b += a;
      }
      a %= ADLER_MODULUS;
      b %= ADLER_MODULUS;
    }
    const deflated = zlib.deflateRawSync(scanlines, { level: task.png.level, finishFlush: task.png.last ? zlib.constants.Z_FINISH : zlib.constants.Z_SYNC_FLUSH });
    const header = task.png.first ? 2 : 0;
    const dataLength = header + deflated.byteLength;
    const chunk = new Uint8Array(12 + dataLength);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, dataLength);
    chunk[4] = 0x49;
    chunk[5] = 0x44;
    chunk[6] = 0x41;
    chunk[7] = 0x54;
    if (header > 0) {
      chunk[8] = 0x78;
      chunk[9] = 0x9c;
    }
    chunk.set(deflated, 8 + header);
    view.setUint32(8 + dataLength, crc32(chunk, 4, 8 + dataLength));
    return { result: { chunk, adlerA: a, adlerB: b, length: scanlines.byteLength }, transfer: [chunk.buffer] };
  }

  /**
   * Runs every strip variant on a small synthetic raster so the kernels are optimized before the first task,
   * while the scan that spawned the worker is still detecting the page.
   */
  function warmUp(): void {
    const WARM_UP_ROUNDS = 2;
    const width = 128;
    const height = 96;
    const arena = new SharedArrayBuffer(width * height * 3 * 2);
    const pixels = new Uint8Array(arena, 0, width * height * 3);
    for (let i = 0; i < pixels.length; i += 1) pixels[i] = Math.imul(i, 2654435761) >>> 24;
    const targetOffset = width * height * 3;
    const window = { width: 32, height: 32, maxSlope: 1 };
    const variants: Pick<StripTask, "bands" | "clahe" | "png" | "targetOffset">[] = [
      { bands: 3, clahe: window, png: { level: 6, first: false, last: false }, targetOffset: null },
      { bands: 3, clahe: window, png: null, targetOffset },
      { bands: 1, clahe: window, png: { level: 6, first: false, last: false }, targetOffset: null },
      { bands: 1, clahe: { ...window, maxSlope: 2 }, png: null, targetOffset },
      { bands: 3, clahe: null, png: { level: 6, first: false, last: false }, targetOffset: null },
    ];
    for (let round = 0; round < WARM_UP_ROUNDS; round += 1) for (const variant of variants) runStrip(structuredClone({ arena, targetOffset: variant.targetOffset, width, height, bands: variant.bands, clahe: variant.clahe, png: variant.png, rowStart: 16, rowEnd: 80 }));
  }

  const port = threads.parentPort;
  if (port === null) return;
  warmUp();
  const reply = (message: RasterReply, transfer: ArrayBuffer[] = []): void => port.postMessage(message, transfer);
  reply({ type: "ready" });
  port.on("message", (task: StripTask) => {
    try {
      if (task.rowEnd <= task.rowStart) {
        reply({ type: "done", result: { chunk: null, adlerA: 0, adlerB: 0, length: 0 } });
        return;
      }
      const { result, transfer } = runStrip(task);
      reply({ type: "done", result }, transfer);
    } catch (error) {
      reply({ type: "error", rangeError: error instanceof RangeError, message: error instanceof Error ? error.message : String(error) });
    }
  });
}
