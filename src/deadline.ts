import { ScanFailure } from "./errors";
import type { ResolvedOptions } from "./options";
import { elapsedMilliseconds, startTimer, type MonotonicTimestamp } from "./timing";

/**
 * Converts an aborted signal into the categorized failure that stopped the work.
 *
 * The scanner's own guard aborts with a {@link ScanFailure} reason so a deadline is reported as `TIMEOUT`
 * instead of a generic cancellation; any other reason is reported as `ABORTED`.
 *
 * @param {AbortSignal} [signal] - The signal to inspect, which may be absent.
 * @returns {ScanFailure|null} The failure to raise, or `null` when the signal is absent or still active.
 */
export function failureFromSignal(signal: AbortSignal | undefined): ScanFailure | null {
  if (signal?.aborted !== true) return null;
  return signal.reason instanceof ScanFailure ? signal.reason : new ScanFailure("ABORTED", "Scanning was aborted.", { cause: signal.reason });
}

/**
 * Coordinates caller cancellation and elapsed-time limits for scanner operations.
 *
 * @class
 */
export class WorkGuard {
  readonly #startedAt: MonotonicTimestamp;
  readonly #options: ResolvedOptions;
  readonly #controller = new AbortController();
  readonly #abortListener?: () => void;
  readonly #timeout?: NodeJS.Timeout;
  #stopReason: "aborted" | "timeout" | null = null;

  /**
   * Creates a guard tied to resolved scanner options and a monotonic start time.
   *
   * @param {ResolvedOptions} options - The validated timeout and cancellation settings.
   * @param {MonotonicTimestamp} [startedAt=startTimer()] - The timestamp from which the deadline is measured.
   */
  public constructor(options: ResolvedOptions, startedAt = startTimer()) {
    this.#options = options;
    this.#startedAt = startedAt;
    if (options.signal?.aborted === true) {
      this.#stop("aborted");
    } else if (options.signal !== undefined) {
      this.#abortListener = (): void => this.#stop("aborted");
      options.signal.addEventListener("abort", this.#abortListener, { once: true });
    }
    if (options.timeoutMs > 0 && this.#stopReason === null) {
      this.#timeout = setTimeout(() => this.#stop("timeout"), Math.max(0, options.timeoutMs - elapsedMilliseconds(this.#startedAt)));
      this.#timeout.unref();
    }
  }

  public get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Stops processing when caller cancellation or the configured deadline is active.
   *
   * @throws {ScanFailure} If the caller aborted scanning or the deadline has elapsed.
   */
  public check(): void {
    if (this.#stopReason === "aborted") {
      throw new ScanFailure("ABORTED", "Scanning was aborted.");
    }
    if (this.#stopReason === "timeout") {
      throw new ScanFailure("TIMEOUT", "Scanning exceeded its configured deadline.");
    }
    if (this.#options.signal?.aborted === true) {
      this.#stop("aborted");
      throw new ScanFailure("ABORTED", "Scanning was aborted.");
    }
    if (this.#options.timeoutMs > 0 && elapsedMilliseconds(this.#startedAt) >= this.#options.timeoutMs) {
      this.#stop("timeout");
      throw new ScanFailure("TIMEOUT", "Scanning exceeded its configured deadline.");
    }
  }

  /**
   * Settles with the work, or rejects with the stopping failure as soon as cancellation or the deadline stops
   * the scan. Work running on another thread keeps running; its eventual result is dropped.
   *
   * @param {Promise<T>} work - The pending work.
   * @returns {Promise<T>} The work's value.
   * @throws {ScanFailure} If the caller aborted scanning or the deadline elapsed first.
   */
  public race<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const stop = (): void => {
        try {
          this.check();
        } catch (error) {
          reject(error);
        }
      };
      if (this.#controller.signal.aborted) stop();
      else this.#controller.signal.addEventListener("abort", stop, { once: true });
      work.then(
        (value) => {
          this.#controller.signal.removeEventListener("abort", stop);
          resolve(value);
        },
        (error: unknown) => {
          this.#controller.signal.removeEventListener("abort", stop);
          reject(error);
        },
      );
    });
  }

  /** Releases the timer and external abort listener owned by the guard. */
  public dispose(): void {
    if (this.#timeout !== undefined) clearTimeout(this.#timeout);
    if (this.#abortListener !== undefined && this.#options.signal !== undefined) this.#options.signal.removeEventListener("abort", this.#abortListener);
  }

  #stop(reason: "aborted" | "timeout"): void {
    if (this.#stopReason !== null) return;
    this.#stopReason = reason;
    this.#controller.abort(reason === "timeout" ? new ScanFailure("TIMEOUT", "Scanning exceeded its configured deadline.") : new ScanFailure("ABORTED", "Scanning was aborted."));
  }
}
