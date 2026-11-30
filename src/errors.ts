import type { ScanErrorCode } from "./types";

/**
 * Represents a categorized scanner failure that can be exposed through a structured result.
 *
 * @class
 */
export class ScanFailure extends Error {
  /** Identifies the stable machine-readable failure category. */
  public readonly code: ScanErrorCode;

  /**
   * Creates a categorized scanner failure while preserving an optional underlying cause.
   *
   * @param {ScanErrorCode} code - The stable scanner failure category.
   * @param {string} message - The safe human-readable failure message.
   * @param {ErrorOptions} [options] - Native error options such as the underlying cause.
   */
  public constructor(code: ScanErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScanFailure";
    this.code = code;
  }
}

/**
 * Normalizes a worker thread failure. A worker that ran out of heap, or whose task raised a `RangeError`, is
 * reported as a `RangeError`, which a scan maps to `RESOURCE_LIMIT` like the same failure on the main thread.
 *
 * @param {unknown} error - The worker's `error` event value, or the error a task reported.
 * @returns {Error} The failure to reject the task with.
 */
export function workerFailure(error: unknown): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  return (failure as { code?: unknown }).code === "ERR_WORKER_OUT_OF_MEMORY" ? new RangeError(failure.message, { cause: failure }) : failure;
}
