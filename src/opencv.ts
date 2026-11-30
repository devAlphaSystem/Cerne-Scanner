import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { compileFunction } from "node:vm";

import type { loadOpenCV } from "@opencvjs/node";

/**
 * Represents the asynchronously initialized OpenCV.js runtime used by detection and warping.
 */
export type CvRuntime = Awaited<ReturnType<typeof loadOpenCV>>;
/**
 * Represents an OpenCV matrix allocated by the scanner's shared runtime.
 */
export type CvMat = InstanceType<CvRuntime["Mat"]>;

/**
 * Holds what a thread needs to start its own OpenCV runtime without decoding or compiling the binary again.
 *
 * `@opencvjs/node` ships one 13 MB script that embeds the WebAssembly binary as a string literal. Requiring it
 * parses that literal, decodes it in JavaScript and keeps both copies alive for the life of the process. Reading
 * the file once instead yields a compiled module that worker threads can share and a glue script without the
 * literal.
 */
export interface OpenCvBinary {
  /** The compiled OpenCV module; structured clone shares it with worker threads without copying its code. */
  module: WebAssembly.Module;
  /** The Emscripten glue script with its embedded binary literal left empty. */
  glue: string;
  /** The glue's file path, used for its `require`, `__filename` and `__dirname`. */
  gluePath: string;
}

type OpenCvFactory = (options: { instantiateWasm: (imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) => object }) => Promise<CvRuntime>;

const GLUE_SPECIFIER = "@opencvjs/node/lib/opencv_js.js";
const LITERAL_START = Buffer.from("function findWasmBinary(){return binaryDecode('", "latin1");
const LITERAL_END = Buffer.from("')}function getBinarySync", "latin1");
const BACKSLASH = 0x5c;

/**
 * Decodes the glue's binary literal straight from the UTF-8 file bytes.
 *
 * The build writes one character per binary byte, every one at or below U+00FF, so each is one UTF-8 byte or a
 * two-byte sequence. Only `\n`, `\r`, `\'` and `\\` are escaped. Any other escape or sequence means a build this
 * reader was not written for, which must not turn into a binary that differs from the vendor's.
 *
 * @param {Buffer} file - The glue file bytes.
 * @param {number} start - The offset of the literal's first character.
 * @param {number} end - The offset of the literal's closing quote.
 * @returns {Uint8Array|null} The WebAssembly binary, or `null` for a literal written in another way.
 */
function decodeLiteral(file: Buffer, start: number, end: number): Uint8Array<ArrayBuffer> | null {
  const binary = new Uint8Array(end - start);
  let length = 0;
  for (let index = start; index < end; index += 1) {
    let byte = file[index] ?? 0;
    if (byte === BACKSLASH) {
      index += 1;
      const escaped = file[index] ?? 0;
      if (index >= end) return null;
      if (escaped === 0x6e) byte = 0x0a;
      else if (escaped === 0x72) byte = 0x0d;
      else if (escaped === 0x27 || escaped === BACKSLASH) byte = escaped;
      else return null;
    } else if (byte >= 0x80) {
      index += 1;
      const continuation = file[index] ?? 0;
      if (index >= end || (byte !== 0xc2 && byte !== 0xc3) || (continuation & 0xc0) !== 0x80) return null;
      byte = ((byte & 0x1f) << 6) | (continuation & 0x3f);
    }
    binary[length] = byte;
    length += 1;
  }
  return binary.subarray(0, length);
}

/**
 * Splits the single-file build into its glue and its binary, or returns `null` when the build cannot be read as
 * a file (an application bundle that inlined the package) or does not have the layout this reader was written
 * for (a dependency update); both cases use the stock loader instead.
 *
 * @returns {Promise<{ glue: string; wasm: Uint8Array; gluePath: string }|null>} The glue, the binary and the glue path.
 */
async function readOpenCvSource(): Promise<{ glue: string; wasm: Uint8Array<ArrayBuffer>; gluePath: string } | null> {
  let gluePath: string;
  let file: Buffer;
  try {
    gluePath = createRequire(import.meta.url).resolve(GLUE_SPECIFIER);
    file = await readFile(gluePath);
  } catch {
    return null;
  }
  const start = file.indexOf(LITERAL_START);
  if (start < 0 || file.indexOf(LITERAL_START, start + 1) >= 0) return null;
  const literalStart = start + LITERAL_START.length;
  const end = file.indexOf(LITERAL_END, literalStart);
  if (end < 0) return null;
  const wasm = decodeLiteral(file, literalStart, end);
  if (wasm === null || wasm.length < 8 || wasm[0] !== 0x00 || wasm[1] !== 0x61 || wasm[2] !== 0x73 || wasm[3] !== 0x6d) return null;
  return { glue: file.toString("utf8", 0, literalStart) + file.toString("utf8", end), wasm, gluePath };
}

let binaryPromise: Promise<OpenCvBinary | null> | undefined;
let runtimePromise: Promise<CvRuntime> | undefined;

/**
 * Returns the compiled OpenCV module and glue, reading the package once per process.
 *
 * @returns {Promise<OpenCvBinary|null>} Resolves with the shareable binary, or `null` for an unrecognized build.
 */
export function getOpenCvBinary(): Promise<OpenCvBinary | null> {
  binaryPromise ??= (async () => {
    const source = await readOpenCvSource();
    if (source === null) return null;
    return { module: await WebAssembly.compile(source.wasm), glue: source.glue, gluePath: source.gluePath };
  })();
  return binaryPromise;
}

/**
 * Starts one OpenCV runtime from an already compiled binary.
 *
 * @param {OpenCvBinary} binary - The compiled module and glue.
 * @returns {Promise<CvRuntime>} Resolves with an initialized runtime owned by the calling thread.
 * @throws {Error} If instantiation or runtime initialization fails.
 */
export function instantiateOpenCv(binary: OpenCvBinary): Promise<CvRuntime> {
  const run = compileFunction(binary.glue, ["exports", "require", "module", "__filename", "__dirname"], { filename: binary.gluePath });
  const container: { exports: unknown } = { exports: {} };
  run(container.exports, createRequire(binary.gluePath), container, binary.gluePath, dirname(binary.gluePath));
  const factory = container.exports as OpenCvFactory;
  return new Promise<CvRuntime>((resolve, reject) => {
    factory({
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(binary.module, imports)
          .then((instance) => done(instance, binary.module))
          .catch(reject);
        return {};
      },
    }).then(resolve, reject);
  });
}

/**
 * Starts the main thread's runtime from the shared binary, or with the package's own loader when that path
 * fails in any way: reading or decoding the vendor file, compiling the binary, or running the glue. A failure of
 * the package loader is then the one reported.
 */
async function loadMainRuntime(): Promise<CvRuntime> {
  try {
    const binary = await getOpenCvBinary();
    if (binary !== null) return await instantiateOpenCv(binary);
  } catch {}
  const { loadOpenCV: loadStock } = await import("@opencvjs/node");
  return loadStock();
}

/**
 * Returns the shared OpenCV runtime, initializing it on first use.
 *
 * @returns {Promise<CvRuntime>} Resolves with the initialized OpenCV runtime.
 * @throws {Error} If the OpenCV runtime cannot be loaded or initialized.
 */
export function getOpenCv(): Promise<CvRuntime> {
  runtimePromise ??= loadMainRuntime();
  return runtimePromise;
}
