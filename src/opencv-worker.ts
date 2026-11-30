import { parentPort } from "node:worker_threads";

import { buildEdgeMap, finishLocalMap, localThresholdRows } from "./detection/edge-chains";
import type { PoolReply, PoolRequest, PoolStart } from "./detection/opencv-pool";
import { instantiateOpenCv, type CvRuntime } from "./opencv";
import { warpRows } from "./processing/warp-rows";

/**
 * Runs one pool task on this thread's OpenCV runtime.
 *
 * @param {CvRuntime} cv - The worker's runtime.
 * @param {PoolRequest} request - The task and where its input and output sit in the arena.
 * @param {SharedArrayBuffer} arena - The buffer shared with the pool for this worker.
 * @returns {{ result: unknown; transfer: ArrayBuffer[] }} The result and the buffers to move back.
 */
function runTask(cv: CvRuntime, request: PoolRequest, arena: SharedArrayBuffer): { result: unknown; transfer: ArrayBuffer[] } {
  const { task } = request;
  const input = new Uint8Array(arena, 0, request.inputLength);
  if (task.type === "map") {
    const blur = cv.matFromArray(task.height, task.width, cv.CV_8UC1, input);
    try {
      const result = buildEdgeMap(cv, blur, task.map, task.search);
      return { result, transfer: [result.map.buffer as ArrayBuffer, result.quads.buffer as ArrayBuffer] };
    } finally {
      blur.delete();
    }
  }
  if (task.type === "localRows") {
    const rows = localThresholdRows(cv, input, task.width, task.height, task.rowStart, task.rowEnd, task.blockSize);
    return { result: rows, transfer: [rows.buffer as ArrayBuffer] };
  }
  if (task.type === "warpRows") {
    const source = cv.matFromArray(task.sourceHeight, task.sourceWidth, cv.CV_8UC3, input);
    try {
      warpRows(cv, source, task.inverse, task.width, task.rowStart, task.rowEnd, task.cubic, new Uint8Array(arena, request.outputOffset, request.outputLength), task.sourceTop);
      return { result: null, transfer: [] };
    } finally {
      source.delete();
    }
  }
  const result = finishLocalMap(cv, input, task.width, task.height, task.search);
  return { result, transfer: [result.map.buffer as ArrayBuffer, result.quads.buffer as ArrayBuffer] };
}

const port = parentPort;
if (port !== null) {
  let arena: SharedArrayBuffer | null = null;
  port.once("message", (start: PoolStart) => {
    instantiateOpenCv(start.binary).then(
      (cv) => {
        port.on("message", (request: PoolRequest) => {
          if (request.arena !== undefined) arena = request.arena;
          let outcome: { result: unknown; transfer: ArrayBuffer[] };
          try {
            if (arena === null) throw new Error("The OpenCV worker received a task before its arena.");
            outcome = runTask(cv, request, arena);
          } catch (error) {
            const reply: PoolReply = { type: "error", id: request.id, rangeError: error instanceof RangeError, message: error instanceof Error ? error.message : String(error) };
            port.postMessage(reply);
            return;
          }
          const reply: PoolReply = { type: "done", id: request.id, result: outcome.result };
          port.postMessage(reply, outcome.transfer);
        });
        const ready: PoolReply = { type: "ready" };
        port.postMessage(ready);
      },
      (error: unknown) => {
        const failed: PoolReply = { type: "failed", message: error instanceof Error ? error.message : String(error) };
        port.postMessage(failed);
      },
    );
  });
}
