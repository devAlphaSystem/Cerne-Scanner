import sharp from "sharp";

import { releaseDetectionKernels } from "./detection/kernels";
import { releaseOpenCvPool, startOpenCvPool } from "./detection/opencv-pool";
import { getOpenCv } from "./opencv";
import { releaseRasterPool, warmRasterPool } from "./output/raster-pool";

/**
 * Initializes the shared OpenCV runtime and the scanner's worker threads before the first scan to avoid
 * cold-start latency.
 *
 * It starts the OpenCV worker threads, which build independent edge maps and warp row bands in parallel, and
 * the encoder worker threads, in parallel with the runtime, so the first scan after it already uses them.
 *
 * Worker threads that cannot start, for example under the permission model without `--allow-worker`, do not
 * make it reject: scans then run that work on the main thread and in libvips, with the same results.
 *
 * @returns {Promise<void>} Resolves when the scanner runtime is ready.
 * @throws {Error} If the OpenCV runtime cannot be loaded or initialized.
 * @since 0.1.0
 */
export async function warmupScanner(): Promise<void> {
  await Promise.all([getOpenCv(), startOpenCvPool(), warmRasterPool()]);
}

/**
 * Releases the process-wide imaging caches that scanning leaves behind.
 *
 * Encoding populates the libvips operation cache, which is bounded but never
 * reclaimed on its own; after a batch it holds tens of megabytes for the
 * lifetime of the process. Call this once the application has finished scanning
 * to return that memory. Later scans still work and only lose the warm cache.
 *
 * The libvips cache is shared by every `sharp` user in the process, so this also
 * drops entries created elsewhere in the application.
 *
 * It also stops the encoder worker threads; strips already queued finish first,
 * and a later scan starts new workers. It ends the OpenCV worker threads too,
 * which returns their WebAssembly heaps to the operating system; a later warmup
 * starts them again. It drops the detection kernels' WebAssembly memory, which a
 * later scan allocates again. The main thread's OpenCV runtime is deliberately not
 * released: its WebAssembly heap lives for the lifetime of the process, and
 * WebAssembly memory is never returned to the operating system.
 *
 * @returns {void}
 * @since 0.2.0
 *
 * @example
 * await scanDocument("./foto.jpg");
 * releaseScannerResources();
 */
export function releaseScannerResources(): void {
  releaseRasterPool();
  const limits = sharp.cache();
  sharp.cache(false);
  sharp.cache({
    memory: limits.memory.max,
    files: limits.files.max,
    items: limits.items.max,
  });
  releaseOpenCvPool();
  releaseDetectionKernels();
}
