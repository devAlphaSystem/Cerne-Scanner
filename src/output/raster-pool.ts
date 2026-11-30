import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import { workerFailure } from "../errors";
import { CLAHE_WASM_BASE64 } from "./clahe-wasm";
import { rasterWorkerProgram, type RasterReply, type StripResult, type StripTask } from "./raster-worker";

/**
 * Bounds the worker count: each worker is a V8 isolate of about 9 MB, and on SMT hosts the second hardware
 * thread of a core adds little to this integer-heavy kernel while slowing a cold first scan.
 */
const MAX_WORKERS = 8;

/** Keeps each worker isolate small: strips allocate typed arrays, which live outside the V8 heap. */
const WORKER_LIMITS = { maxYoungGenerationSizeMb: 2, maxOldGenerationSizeMb: 16 };

/** Splits each image into this many strips per worker so a slow worker does not hold the whole image. */
const STRIPS_PER_WORKER = 2;

/** Keeps a strip tall enough that re-priming the column histograms stays a small share of its work. */
const MIN_STRIP_ROWS = 48;

/** Keeps this many idle arenas between jobs, so a few scans in parallel reuse them instead of allocating. */
const MAX_IDLE_ARENAS = 2;

/**
 * Rounds arena capacity up to a power of two, starting here, so a slightly larger raster reuses an arena instead
 * of replacing it. Pages of an arena that no job reaches are never touched and stay out of the resident set.
 */
const MIN_ARENA_BYTES = 1 << 22;

/**
 * Bounds the arenas the pool keeps: 64 MiB holds the source and enhanced copies of the balanced profile's largest
 * default output (8 megapixels of RGB). A larger arena serves one job, and the workers that ran it end afterwards,
 * because each one holds that arena until its own garbage collection and keeps scratch memory sized to its
 * largest strip.
 */
const MAX_RETAINED_ARENA_BYTES = 1 << 26;

const MEBIBYTE = 1 << 20;

/**
 * Runs the worker program with its modules. Workers inherit `--input-type` from the command line and from
 * `NODE_OPTIONS`, which turns evaluated code into an ES module without `require`; dynamic `import()` works in
 * both module kinds. A program that cannot run, as happens when a bundler keeps function names (`keepNames`) or a
 * coverage tool instruments this file, makes every worker fail to start, and the encoder then uses libvips.
 */
const PROGRAM = `Promise.all([import("node:worker_threads"), import("node:zlib")]).then(([threads, zlib]) => (${rasterWorkerProgram.toString()})(threads, zlib));`;

/**
 * Reports that no raster worker can run in this process, for example under the permission model without
 * `--allow-worker`; the encoder then runs the same enhancement in libvips.
 */
export class RasterWorkersUnavailableError extends Error {
  public constructor(cause: unknown) {
    super("The raster worker threads cannot start in this process.", { cause });
    this.name = "RasterWorkersUnavailableError";
  }
}

interface QueuedStrip {
  task: StripTask;
  /** Cancels the strip's job; a strip whose job stopped is not sent again after its worker failed to start. */
  signal: AbortSignal | undefined;
  resolve: (result: StripResult) => void;
  reject: (error: Error) => void;
}

let claheModule: WebAssembly.Module | undefined;

/** Compiles the CLAHE kernel once per process; structured clone shares the compiled module with every worker. */
function claheKernelModule(): WebAssembly.Module {
  claheModule ??= new WebAssembly.Module(Buffer.from(CLAHE_WASM_BASE64, "base64"));
  return claheModule;
}

/**
 * Runs strip tasks on a lazily created set of worker threads.
 *
 * Idle workers are unreferenced so they never keep the process alive; a worker is referenced only while it
 * holds a task, because the caller's promise alone does not keep the event loop running.
 *
 * Every `SharedArrayBuffer` a worker receives stays allocated until that worker's own garbage collector runs,
 * and an idle worker almost never runs it, because nothing it receives counts towards its heap. Jobs therefore
 * borrow their raster memory from a few pool-level arenas that are reused, instead of a new buffer per job.
 *
 * A scan holds the pool from its start to the end of its encoding ({@link acquire} and {@link release}).
 * Closing the pool only keeps new scans from taking it; its workers end once no scan holds it, so scans that
 * were already running finish on this pool's workers, including any it starts for them in the meantime.
 */
class RasterPool {
  readonly #size: number;
  /** Bounds how many workers may run; a start failure lowers it until the pool next falls idle. */
  #limit: number;
  /** Holds every worker from its creation to its first terminal event, so each one leaves the count once. */
  readonly #live = new Set<Worker>();
  readonly #started = new WeakSet<Worker>();
  /** Marks busy workers that end once their strip settles, instead of going back to the idle list. */
  readonly #retiring = new WeakSet<Worker>();
  readonly #idle: Worker[] = [];
  readonly #busy = new Map<Worker, QueuedStrip>();
  readonly #queue: QueuedStrip[] = [];
  readonly #arenas: SharedArrayBuffer[] = [];
  #holders = 0;
  #closed = false;
  #anyStarted = false;
  #unavailable: RasterWorkersUnavailableError | null = null;

  public constructor(size: number) {
    this.#size = size;
    this.#limit = size;
  }

  /** Reports the number of workers the pool runs, which sets the strip count of a job. */
  public get size(): number {
    return this.#size;
  }

  /** Reports whether strips can run; `false` once no worker could start. */
  public get available(): boolean {
    return this.#unavailable === null;
  }

  /** Reports whether warming the pool would start no worker. */
  public get complete(): boolean {
    return this.#unavailable !== null || this.#closed || this.#live.size >= this.#limit;
  }

  /** Takes a hold for one scan; the holder must call {@link release} once its encoding has settled. */
  public acquire(): void {
    this.#holders += 1;
  }

  /** Drops a hold taken with {@link acquire}; the last one ends the workers of a closed pool. */
  public release(): void {
    this.#holders -= 1;
    if (this.#closed && this.#holders === 0) this.#shutDown();
  }

  /**
   * Queues the strips of one job. When `signal` aborts, the strips still queued are withdrawn and reject with its
   * reason; a strip already on a worker finishes, so the arena it reads stays valid until it settles.
   *
   * @param {StripTask[]} tasks - The strips to run.
   * @param {AbortSignal} [signal] - Cancels the strips that have not started.
   * @returns {Promise<StripResult>[]} One promise per strip, in order.
   */
  public runAll(tasks: readonly StripTask[], signal?: AbortSignal): Promise<StripResult>[] {
    const unavailable = this.#unavailable;
    if (unavailable !== null) return tasks.map(() => Promise.reject(unavailable));
    if (signal?.aborted === true) return tasks.map(() => Promise.reject(signal.reason as Error));
    if (this.#queue.length === 0 && this.#busy.size === 0) this.#limit = this.#size;
    const entries: QueuedStrip[] = [];
    const results = tasks.map((task) => new Promise<StripResult>((resolve, reject) => entries.push({ task, signal, resolve, reject })));
    this.#queue.push(...entries);
    if (signal !== undefined) {
      const withdraw = (): void => {
        for (const entry of entries) {
          const index = this.#queue.indexOf(entry);
          if (index < 0) continue;
          this.#queue.splice(index, 1);
          entry.reject(signal.reason as Error);
        }
      };
      signal.addEventListener("abort", withdraw, { once: true });
      void Promise.allSettled(results).then(() => signal.removeEventListener("abort", withdraw));
    }
    this.#dispatch();
    return results;
  }

  /**
   * Lends an arena of at least `bytes` bytes; {@link giveBack} returns it once no strip of the job can touch it.
   *
   * @param {number} bytes - The bytes the job needs.
   * @returns {SharedArrayBuffer} The smallest idle arena that fits, or a new one.
   */
  public lease(bytes: number): SharedArrayBuffer {
    let best = -1;
    for (let index = 0; index < this.#arenas.length; index += 1) {
      const length = this.#arenas[index]!.byteLength;
      if (length >= bytes && (best < 0 || length < this.#arenas[best]!.byteLength)) best = index;
    }
    if (best >= 0) return this.#arenas.splice(best, 1)[0]!;
    const rounded = Math.max(MIN_ARENA_BYTES, 2 ** Math.ceil(Math.log2(bytes)));
    return new SharedArrayBuffer(rounded <= MAX_RETAINED_ARENA_BYTES ? rounded : Math.ceil(bytes / MEBIBYTE) * MEBIBYTE);
  }

  /**
   * Takes an arena back, keeping the largest few within the cap for the next jobs. An arena above the cap is
   * dropped and the current workers end, idle ones now and busy ones after their strip, so the memory the job
   * left in them goes back to the system; later strips start new workers.
   *
   * @param {SharedArrayBuffer} arena - An arena from {@link lease} that no strip uses any more.
   */
  public giveBack(arena: SharedArrayBuffer): void {
    if (arena.byteLength > MAX_RETAINED_ARENA_BYTES) {
      for (const worker of this.#idle.splice(0)) this.#stop(worker);
      for (const worker of this.#busy.keys()) this.#retiring.add(worker);
      return;
    }
    if (this.#closed) return;
    this.#arenas.push(arena);
    if (this.#arenas.length <= MAX_IDLE_ARENAS) return;
    let smallest = 0;
    for (let index = 1; index < this.#arenas.length; index += 1) if (this.#arenas[index]!.byteLength < this.#arenas[smallest]!.byteLength) smallest = index;
    this.#arenas.splice(smallest, 1);
  }

  /** Keeps new scans from taking the pool and drops its arenas; the workers end once no scan holds it. */
  public close(): void {
    this.#closed = true;
    this.#arenas.length = 0;
    if (this.#holders === 0) this.#shutDown();
  }

  /** Ends idle workers now and busy ones when their strip settles; queued strips belong to no scan any more. */
  #shutDown(): void {
    this.#failQueue(new RasterWorkersUnavailableError(null));
    for (const worker of this.#idle.splice(0)) this.#stop(worker);
  }

  #failQueue(error: Error): void {
    for (const entry of this.#queue.splice(0)) entry.reject(error);
  }

  #dispatch(): void {
    while (this.#queue.length > 0) {
      let worker = this.#idle.pop();
      if (worker === undefined && (!this.#closed || this.#holders > 0) && this.#live.size < this.#limit) worker = this.#spawn();
      if (worker === undefined) break;
      const entry = this.#queue.shift()!;
      this.#busy.set(worker, entry);
      worker.ref();
      try {
        worker.postMessage(entry.task);
      } catch (error) {
        this.#busy.delete(worker);
        this.#stop(worker);
        entry.reject(workerFailure(error));
      }
    }
    if (this.#queue.length > 0 && this.#live.size === 0) this.#failQueue(this.#unavailable ?? new RasterWorkersUnavailableError(null));
  }

  #spawn(): Worker | undefined {
    let worker: Worker;
    try {
      worker = new Worker(PROGRAM, { eval: true, resourceLimits: WORKER_LIMITS, workerData: claheKernelModule() });
    } catch (error) {
      this.#startFailed(error);
      return undefined;
    }
    this.#live.add(worker);
    worker.unref();
    worker.on("message", (reply: RasterReply) => this.#receive(worker, reply));
    worker.on("error", (error: unknown) => this.#retire(worker, workerFailure(error)));
    worker.on("exit", () => this.#retire(worker, new Error("A raster worker stopped unexpectedly.")));
    return worker;
  }

  #receive(worker: Worker, reply: RasterReply): void {
    if (!this.#live.has(worker)) return;
    if (reply.type === "ready") {
      this.#started.add(worker);
      this.#anyStarted = true;
      return;
    }
    const entry = this.#busy.get(worker);
    this.#busy.delete(worker);
    worker.unref();
    if ((this.#closed && this.#holders === 0) || this.#retiring.has(worker)) this.#stop(worker);
    else this.#idle.push(worker);
    if (entry !== undefined) {
      if (reply.type === "done") entry.resolve(reply.result);
      else entry.reject(reply.rangeError ? new RangeError(reply.message) : new Error(reply.message));
    }
    this.#dispatch();
  }

  /** Ends a worker the pool no longer uses; its exit then finds it already out of the count. */
  #stop(worker: Worker): void {
    this.#live.delete(worker);
    void worker.terminate();
  }

  #retire(worker: Worker, error: Error): void {
    if (!this.#live.delete(worker)) return;
    const idleIndex = this.#idle.indexOf(worker);
    if (idleIndex >= 0) this.#idle.splice(idleIndex, 1);
    const entry = this.#busy.get(worker);
    this.#busy.delete(worker);
    if (this.#started.has(worker)) {
      entry?.reject(error);
    } else {
      if (entry?.signal?.aborted === true) entry.reject(entry.signal.reason as Error);
      else if (entry !== undefined) this.#queue.unshift(entry);
      this.#startFailed(error);
    }
    this.#dispatch();
  }

  /**
   * Stops growing the pool after a worker failed to start. When no worker of this pool ever started, the pool
   * reports itself unavailable and fails every queued strip with that reason.
   */
  #startFailed(error: unknown): void {
    this.#limit = this.#live.size;
    if (this.#anyStarted || this.#live.size > 0) return;
    this.#unavailable = new RasterWorkersUnavailableError(error);
    this.#failQueue(this.#unavailable);
  }
}

let pool: RasterPool | null = null;

function rasterPool(): RasterPool {
  pool ??= new RasterPool(Math.max(1, Math.min(MAX_WORKERS, Math.ceil(availableParallelism() / 2))));
  return pool;
}

/**
 * Describes one enhancement and encoding job over a whole raster.
 */
export interface RasterJob {
  /** Holds the interleaved source pixels, copied into shared memory for the workers. */
  pixels: Uint8Array;
  /** Specifies the raster width in pixels. */
  width: number;
  /** Specifies the raster height in pixels. */
  height: number;
  /** Specifies the interleaved channel count, either 1 or 3. */
  bands: number;
  /** Selects the CLAHE window and slope, or `null` to keep the pixels. */
  clahe: { width: number; height: number; maxSlope: number } | null;
  /** Requests PNG output at this zlib level, or `null` to return raw pixels. */
  pngLevel: number | null;
}

/**
 * Represents the outcome of a {@link RasterJob}: raw enhanced pixels or the IDAT chunks of a PNG.
 */
export interface RasterJobResult {
  /** Holds the enhanced raster when raw pixels were requested; it lives in pool memory that is reused after the job. */
  pixels: Buffer | null;
  /** Holds the PNG IDAT chunks in order, the last one carrying the Adler-32 trailer, when PNG output was requested. */
  idat: Uint8Array[] | null;
}

function adlerTrailerChunk(parts: StripResult[]): Uint8Array {
  const modulus = 65521;
  let a = 1;
  let b = 0;
  for (const part of parts) {
    b = (b + (part.length % modulus) * a + part.adlerB) % modulus;
    a = (a + part.adlerA) % modulus;
  }
  const chunk = new Uint8Array(16);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 4);
  chunk.set([0x49, 0x44, 0x41, 0x54], 4);
  view.setUint32(8, ((b << 16) | a) >>> 0);
  view.setUint32(12, crc32(chunk.subarray(4, 12)));
  return chunk;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

/**
 * Computes the CRC-32 used by PNG chunks.
 *
 * @param {Uint8Array} bytes - The chunk type and data.
 * @returns {number} The unsigned CRC-32.
 */
export function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255]! ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/**
 * Runs an enhancement and encoding job across a worker pool, one horizontal strip per task, and hands the
 * outcome to `use`. Raw pixels live in a pool arena that the next job reuses, so they are valid only until the
 * promise `use` returns settles.
 *
 * @param {RasterPool} workers - The pool the scan holds.
 * @param {RasterJob} job - The raster and the work to apply to it.
 * @param {AbortSignal|undefined} signal - Withdraws the strips that have not started when the scan stops.
 * @param {(result: RasterJobResult) => Promise<T>} use - Consumes the enhanced pixels or the PNG IDAT chunks.
 * @returns {Promise<T>} Resolves with what `use` returns.
 * @throws {RasterWorkersUnavailableError} If no raster worker can run the job.
 * @throws {Error} If a worker fails or stops while holding a strip, or with the signal's reason when it aborts.
 */
export async function runRasterJob<T>(workers: RasterPool, job: RasterJob, signal: AbortSignal | undefined, use: (result: RasterJobResult) => Promise<T>): Promise<T> {
  if (!workers.available) throw new RasterWorkersUnavailableError(null);
  const length = job.pixels.byteLength;
  const targetOffset = job.pngLevel === null ? length : null;
  const arena = workers.lease(targetOffset === null ? length : 2 * length);
  try {
    new Uint8Array(arena, 0, length).set(job.pixels);
    const strips = Math.max(1, Math.min(workers.size * STRIPS_PER_WORKER, Math.floor(job.height / MIN_STRIP_ROWS)));
    const rowsPerStrip = Math.ceil(job.height / strips);
    const tasks: StripTask[] = [];
    for (let rowStart = 0; rowStart < job.height; rowStart += rowsPerStrip) {
      const rowEnd = Math.min(job.height, rowStart + rowsPerStrip);
      tasks.push({
        arena,
        targetOffset,
        width: job.width,
        height: job.height,
        bands: job.bands,
        clahe: job.clahe,
        png: job.pngLevel === null ? null : { level: job.pngLevel, first: rowStart === 0, last: rowEnd === job.height },
        rowStart,
        rowEnd,
      });
    }
    const outcomes = await Promise.allSettled(workers.runAll(tasks, signal));
    const parts: StripResult[] = [];
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
      parts.push(outcome.value);
    }
    if (targetOffset !== null) return await use({ pixels: Buffer.from(arena, targetOffset, length), idat: null });
    return await use({ pixels: null, idat: [...parts.map((part) => part.chunk!), adlerTrailerChunk(parts)] });
  } finally {
    workers.giveBack(arena);
  }
}

/** Starts the pool's missing workers and waits until each one has warmed its kernels or failed to start. */
async function warm(workers: RasterPool): Promise<void> {
  if (workers.complete) return;
  const arena = new SharedArrayBuffer(1);
  await Promise.allSettled(workers.runAll(Array.from({ length: workers.size }, () => ({ arena, targetOffset: null, width: 1, height: 1, bands: 1, clahe: null, png: null, rowStart: 0, rowEnd: 0 }))));
}

/**
 * Starts every raster worker and waits until each one has warmed its kernels. Workers that cannot start leave
 * the pool smaller, or unavailable, which the encoder handles; this never rejects.
 *
 * @returns {Promise<void>} Resolves once every started worker has answered.
 */
export function warmRasterPool(): Promise<void> {
  return warm(rasterPool());
}

/**
 * Takes a hold on the raster pool for one scan and starts its workers in the background, so their start-up
 * overlaps the work before encoding. The scan encodes on this pool even when {@link releaseRasterPool} runs in
 * the meantime, and must call `release()` on it once its encoding has settled.
 *
 * @returns {RasterPool} The held pool.
 */
export function acquireRasterPool(): RasterPool {
  const workers = rasterPool();
  workers.acquire();
  void warm(workers);
  return workers;
}

/**
 * Releases the raster workers and arenas. Scans that hold the pool still finish on its workers, which end with
 * the last of them; a later scan starts new workers.
 *
 * @returns {void}
 */
export function releaseRasterPool(): void {
  pool?.close();
  pool = null;
}

export type { RasterPool };
