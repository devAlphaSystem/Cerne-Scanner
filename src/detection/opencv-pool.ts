import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

import { workerFailure } from "../errors";
import { getOpenCvBinary, type OpenCvBinary } from "../opencv";
import type { EdgeMapTask, QuadSearch } from "./edge-chains";

/**
 * Describes work the pool runs on a worker's own OpenCV runtime. The raster a task reads travels separately in
 * the worker's arena (see {@link OpenCvPool.run}); rasters are row-major.
 */
export type PoolTask = { type: "map"; width: number; height: number; map: EdgeMapTask; search: QuadSearch } | { type: "localRows"; width: number; height: number; rowStart: number; rowEnd: number; blockSize: number } | { type: "localFinish"; width: number; height: number; search: QuadSearch } | { type: "warpRows"; sourceWidth: number; sourceHeight: number; sourceTop: number; inverse: number[]; width: number; rowStart: number; rowEnd: number; cubic: boolean };

/**
 * Carries one task. The input occupies the arena's first `inputLength` bytes; a task with `outputLength` writes
 * that many bytes at `outputOffset`. `arena` is present only when the pool replaced the worker's arena.
 */
export interface PoolRequest {
  id: number;
  task: PoolTask;
  inputLength: number;
  outputOffset: number;
  outputLength: number;
  arena?: SharedArrayBuffer;
}

/** Hands a starting worker the compiled OpenCV binary; it is the first message every worker receives. */
export interface PoolStart {
  type: "start";
  binary: OpenCvBinary;
}

/** Reports a worker's start-up or the outcome of one task. */
export type PoolReply = { type: "ready" } | { type: "failed"; message: string } | { type: "done"; id: number; result: unknown } | { type: "error"; id: number; rangeError: boolean; message: string };

interface Job {
  task: PoolTask;
  input: Uint8Array;
  output: Uint8Array | null;
  id: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface PoolWorker {
  thread: Worker;
  arena: SharedArrayBuffer | null;
}

/**
 * Caps the extra OpenCV runtimes. Two workers next to the main thread cover the three balanced edge maps, and
 * the accurate profile's Gaussian threshold split in two halves; a third would shorten only accurate scans, by
 * about 25 ms, for another runtime's memory.
 */
const MAX_POOL_WORKERS = 2;

/**
 * Rounds a worker arena up to a power of two from this size, so a slightly larger task reuses the arena; every
 * replaced arena stays allocated until the worker collects garbage.
 */
const MIN_ARENA_BYTES = 1 << 20;

/**
 * Bounds the bytes one task moves through a worker's arena, input and output together. A worker's arena and the
 * part of its OpenCV heap a task touches stay allocated for the life of the worker, so larger work, such as the
 * row bands of a very large warp, runs on the calling thread instead. Detection rasters, at most 16 MiB, stay
 * below it.
 */
export const MAX_POOL_TASK_BYTES = 1 << 26;

/**
 * Reports the arena bytes a task needs: its input, padded to eight bytes, then its output.
 *
 * @param {number} inputLength - The bytes the task reads.
 * @param {number} outputLength - The bytes the task writes back through the arena.
 * @returns {number} The bytes to compare with {@link MAX_POOL_TASK_BYTES}.
 */
export function poolTaskBytes(inputLength: number, outputLength: number): number {
  return Math.ceil(inputLength / 8) * 8 + outputLength;
}

/** Rounds a worker arena up to a power of two from {@link MIN_ARENA_BYTES}. */
function arenaBytes(bytes: number): number {
  return Math.max(MIN_ARENA_BYTES, 2 ** Math.ceil(Math.log2(bytes)));
}

/**
 * Owns the worker threads, each with its own OpenCV runtime instantiated from the main thread's compiled module.
 *
 * Every buffer handed to a worker stays alive until that worker's own garbage collector runs, and an idle
 * worker rarely allocates enough to trigger it. Inputs and warp output therefore travel through one shared
 * arena per worker that is reused for every task, so nothing a scan sends lingers in a worker's heap; results a
 * worker creates are transferred back, which detaches them there.
 *
 * Idle workers are unreferenced so they never keep the process alive; a worker is referenced only while it runs
 * a task, because the scan awaiting that task must not see the process exit under it.
 *
 * A scan holds the pool from its first task to its last ({@link acquire} and {@link release}). Closing the pool
 * only stops new scans from taking it; the workers end once the last holder releases it, so scans that were
 * already running finish on the same workers.
 */
class OpenCvPool {
  readonly #idle: PoolWorker[] = [];
  readonly #busy = new Map<PoolWorker, Job>();
  readonly #queue: Job[] = [];
  #nextId = 0;
  #holders = 0;
  #closed = false;

  public constructor(threads: readonly Worker[]) {
    for (const thread of threads) {
      thread.removeAllListeners("error");
      thread.removeAllListeners("exit");
      if (thread.threadId < 0) continue;
      const worker: PoolWorker = { thread, arena: null };
      thread.on("message", (reply: PoolReply) => this.#settle(worker, reply));
      thread.on("error", (error: unknown) => this.#lose(worker, error));
      thread.on("exit", () => this.#lose(worker, new Error("An OpenCV worker stopped unexpectedly.")));
      thread.unref();
      this.#idle.push(worker);
    }
  }

  /** Reports whether the pool still has a worker and accepts new holders. */
  public get usable(): boolean {
    return !this.#closed && this.#running > 0;
  }

  get #running(): number {
    return this.#idle.length + this.#busy.size;
  }

  /**
   * Takes a hold on the pool for one scan.
   *
   * @returns {boolean} `true` when the pool is usable and now held; the holder must call {@link release}.
   */
  public acquire(): boolean {
    if (!this.usable) return false;
    this.#holders += 1;
    return true;
  }

  /** Drops a hold taken with {@link acquire}; the last one ends the workers of a closed pool. */
  public release(): void {
    this.#holders -= 1;
    if (this.#closed && this.#holders === 0) this.#shutDown();
  }

  /**
   * Queues a task and resolves with its result. When `signal` aborts before the task starts, the task leaves the
   * queue and rejects with the signal's reason; a task already on a worker finishes, and its output still lands
   * in `output`.
   *
   * @param {PoolTask} task - The work to run.
   * @param {Uint8Array} input - The raster the task reads; copied into the worker's arena when the task starts.
   * @param {Uint8Array|null} output - Receives the bytes a `warpRows` task writes, copied out of the arena.
   * @param {AbortSignal} signal - Withdraws the task while it waits in the queue.
   * @returns {Promise<T>} Resolves with the worker's result or rejects with its error.
   */
  public run<T>(task: PoolTask, input: Uint8Array, output: Uint8Array | null, signal: AbortSignal): Promise<T> {
    if (this.#running === 0) return Promise.reject(new Error("No OpenCV worker is running."));
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<T>((resolve, reject) => {
      const withdraw = (): void => {
        const index = this.#queue.indexOf(job);
        if (index < 0) return;
        this.#queue.splice(index, 1);
        job.reject(signal.reason);
      };
      const job: Job = {
        task,
        input,
        output,
        id: this.#nextId++,
        resolve: (value) => {
          signal.removeEventListener("abort", withdraw);
          resolve(value as T);
        },
        reject: (reason) => {
          signal.removeEventListener("abort", withdraw);
          reject(reason);
        },
      };
      signal.addEventListener("abort", withdraw, { once: true });
      this.#queue.push(job);
      this.#dispatch();
    });
  }

  /** Stops new scans from taking the pool; its workers end once no scan holds it. */
  public close(): void {
    this.#closed = true;
    if (this.#holders === 0) this.#shutDown();
  }

  /** Ends idle workers now and busy ones after their current task; queued tasks belong to no scan any more. */
  #shutDown(): void {
    this.#failQueue(new Error("The OpenCV worker pool was released."));
    for (const worker of this.#idle.splice(0)) void worker.thread.terminate();
  }

  #dispatch(): void {
    while (this.#queue.length > 0 && this.#idle.length > 0) {
      const worker = this.#idle.pop()!;
      const job = this.#queue.shift()!;
      const outputOffset = Math.ceil(job.input.byteLength / 8) * 8;
      const outputLength = job.output?.byteLength ?? 0;
      const request: PoolRequest = { id: job.id, task: job.task, inputLength: job.input.byteLength, outputOffset, outputLength };
      const needed = poolTaskBytes(job.input.byteLength, outputLength);
      let arena = worker.arena;
      try {
        if (arena === null || arena.byteLength < needed) {
          arena = new SharedArrayBuffer(arenaBytes(needed));
          request.arena = arena;
        }
        new Uint8Array(arena, 0, job.input.byteLength).set(job.input);
      } catch (error) {
        this.#idle.push(worker);
        job.reject(error);
        continue;
      }
      this.#busy.set(worker, job);
      worker.thread.ref();
      try {
        worker.thread.postMessage(request);
      } catch (error) {
        this.#busy.delete(worker);
        void worker.thread.terminate();
        job.reject(error);
        continue;
      }
      worker.arena = arena;
    }
    if (this.#running === 0) this.#failQueue(new Error("No OpenCV worker is running."));
  }

  #failQueue(error: unknown): void {
    for (const job of this.#queue.splice(0)) job.reject(error);
  }

  #settle(worker: PoolWorker, reply: PoolReply): void {
    const job = this.#busy.get(worker);
    if (job === undefined || (reply.type !== "done" && reply.type !== "error") || reply.id !== job.id) return;
    if (reply.type === "done" && job.output !== null && worker.arena !== null) job.output.set(new Uint8Array(worker.arena, Math.ceil(job.input.byteLength / 8) * 8, job.output.byteLength));
    this.#busy.delete(worker);
    worker.thread.unref();
    if (this.#closed && this.#holders === 0) void worker.thread.terminate();
    else this.#idle.push(worker);
    if (reply.type === "done") job.resolve(reply.result);
    else job.reject(reply.rangeError ? new RangeError(reply.message) : new Error(reply.message));
    this.#dispatch();
  }

  #lose(worker: PoolWorker, error: unknown): void {
    const job = this.#busy.get(worker);
    this.#busy.delete(worker);
    const index = this.#idle.indexOf(worker);
    if (index >= 0) this.#idle.splice(index, 1);
    const failure = workerFailure(error);
    job?.reject(failure);
    if (this.#running === 0) this.#failQueue(failure);
  }
}

/**
 * Starts a worker thread now and hands it the binary once it is compiled, so the thread's own start-up overlaps
 * reading and compiling the binary on the main thread.
 */
function spawnWorker(binary: Promise<OpenCvBinary>): Promise<Worker> {
  return new Promise<Worker>((resolve, reject) => {
    const worker = new Worker(new URL("./opencv-worker.cjs", import.meta.url));
    const fail = (error: unknown): void => {
      void worker.terminate();
      reject(error);
    };
    binary
      .then((compiled) => {
        const start: PoolStart = { type: "start", binary: compiled };
        worker.postMessage(start);
      })
      .catch(fail);
    worker.once("error", fail);
    worker.once("exit", () => reject(new Error("An OpenCV worker stopped during start-up.")));
    worker.once("message", (reply: PoolReply) => {
      if (reply.type === "ready") resolve(worker);
      else fail(new Error(reply.type === "failed" ? reply.message : "An OpenCV worker sent an unexpected first message."));
    });
  });
}

let poolPromise: Promise<OpenCvPool | null> | undefined;
let readyPool: OpenCvPool | null = null;
/** Counts releases, so a pool whose start-up a release interrupted ends instead of becoming the ready pool. */
let generation = 0;

/**
 * Starts the worker pool once per process; failures leave detection on the main thread.
 *
 * @returns {Promise<void>} Resolves when the pool is ready or known to be unavailable.
 */
export async function startOpenCvPool(): Promise<void> {
  poolPromise ??= (async (startedIn: number) => {
    const size = Math.min(MAX_POOL_WORKERS, availableParallelism() - 1);
    if (size < 1) return null;
    const binary = getOpenCvBinary().then((compiled) => {
      if (compiled === null) throw new Error("The OpenCV build cannot be shared with worker threads.");
      return compiled;
    });
    binary.catch(() => undefined);
    const started = await Promise.allSettled(Array.from({ length: size }, () => spawnWorker(binary)));
    const workers = started.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
    if (workers.length < size || startedIn !== generation) {
      for (const worker of workers) void worker.terminate();
      return null;
    }
    readyPool = new OpenCvPool(workers);
    return readyPool;
  })(generation);
  await poolPromise;
}

/**
 * Takes a hold on the pool when it is running, without waiting for one that is still starting. The caller must
 * call `release()` on the returned pool once its last task has settled or been abandoned.
 *
 * @returns {OpenCvPool|null} The held pool, or `null` to run everything on the calling thread.
 */
export function acquireOpenCvPool(): OpenCvPool | null {
  return readyPool?.acquire() === true ? readyPool : null;
}

/** Ends the pool's workers once no scan holds them; a later warmup starts a new pool. */
export function releaseOpenCvPool(): void {
  generation += 1;
  readyPool?.close();
  readyPool = null;
  poolPromise = undefined;
}

export type { OpenCvPool };
