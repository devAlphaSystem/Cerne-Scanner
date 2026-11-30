import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdout } from "node:process";

const scratch = mkdtempSync(join(tmpdir(), "cerne-wasm-"));

function assemble(path) {
  const output = join(scratch, "module.wasm");
  execSync(`wat2wasm "${path}" -o "${output}"`, { stdio: "inherit" });
  return readFileSync(output).toString("base64");
}

/** Writes one exported string constant laid out the way Prettier (print width 999) leaves it. */
function constant(name, description, base64) {
  const declaration = `export const ${name} = "${base64}";`;
  return `/** ${description}, base64-encoded. */\n${declaration.length <= 999 ? declaration : `export const ${name} =\n  "${base64}";`}\n`;
}

function header(sources) {
  return `// Generated from ${sources} by scripts/build-wasm.mjs. Do not edit by hand.\n\n`;
}

try {
  writeFileSync("src/output/clahe-wasm.ts", header("clahe.wat") + constant("CLAHE_WASM_BASE64", "The WebAssembly SIMD CLAHE kernel assembled from clahe.wat", assemble("src/output/clahe.wat")));
  writeFileSync("src/detection/kernels-wasm.ts", header("morphology.wat and smooth.wat") + constant("MORPHOLOGY_WASM_BASE64", "The WebAssembly SIMD rectangular dilation and erosion kernel assembled from morphology.wat", assemble("src/detection/morphology.wat")) + "\n" + constant("SMOOTH_WASM_BASE64", "The WebAssembly grey conversion and 5x5 Gaussian blur kernel assembled from smooth.wat", assemble("src/detection/smooth.wat")));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
stdout.write("wrote src/output/clahe-wasm.ts and src/detection/kernels-wasm.ts\n");
