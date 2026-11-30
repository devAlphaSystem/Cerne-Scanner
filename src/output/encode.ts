import { promisify } from "node:util";
import { deflate } from "node:zlib";

import type * as PdfLib from "pdf-lib";
import sharp, { type Sharp } from "sharp";

import { failureFromSignal } from "../deadline";
import type { WarpedImage } from "../processing/warp-perspective";
import type { EnhancementMode, OutputEncoding, OutputFormat, PaperSize } from "../types";
import { crc32, RasterWorkersUnavailableError, runRasterJob, type RasterJob, type RasterPool } from "./raster-pool";

/**
 * Represents encoded output bytes together with their media type.
 */
export interface EncodedOutput {
  /** Contains the encoded document or image bytes. */
  bytes: Buffer;
  /** Identifies the media type associated with the encoded bytes. */
  mimeType: string;
}

const SHARPEN = { sigma: 0.7, m1: 0.35, m2: 0.8, x1: 3, y2: 4, y3: 7 } as const;

/**
 * Caps the contrast-limiting window, whose cost grows with its area.
 *
 * An eight-by-eight grid is the classic CLAHE tiling, but on a large scan it
 * produces windows of several hundred pixels that dominate both time and memory
 * without changing the result: capping at this size moves output by at most one
 * level in two hundred and fifty-five. Smaller scans keep the proportional
 * window untouched, because it already falls below the cap.
 */
const MAX_CLAHE_WINDOW = 192;

/**
 * Sets the zlib level of PNG output. Level 5 deflates the filtered scanlines in about half the time of level 6
 * for files about two percent larger; the decoded pixels are the same at every level.
 */
const PNG_LEVEL = 5;

/** Sets the black-white binarization level applied before CLAHE, as `sharp` orders `threshold` before `clahe`. */
const BLACK_WHITE_THRESHOLD = 178;

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function sourcePipeline(image: WarpedImage): Sharp {
  return sharp(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength), { raw: { width: image.width, height: image.height, channels: 3 } });
}

/**
 * Renders the per-pixel part of the enhancement in libvips: the greyscale conversion, sharpening and
 * black-white binarization that the mode asks for; without enhancement the warped raster is used as it is.
 * CLAHE, which needs whole windows, runs afterwards in the raster workers.
 */
async function prepareRaster(image: WarpedImage, enhancement: EnhancementMode): Promise<{ pixels: Buffer; bands: number }> {
  if (enhancement === "none") return { pixels: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength), bands: 3 };
  const source = sourcePipeline(image);
  const prepared = enhancement === "black-white" ? source.greyscale().threshold(BLACK_WHITE_THRESHOLD) : enhancement === "grayscale" ? source.greyscale().sharpen(SHARPEN) : source.sharpen(SHARPEN);
  const { data, info } = await prepared.raw().toBuffer({ resolveWithObject: true });
  return { pixels: data, bands: info.channels };
}

function rasterJob(image: WarpedImage, enhancement: EnhancementMode, pixels: Buffer, bands: number, pngLevel: number | null): RasterJob {
  const clahe =
    enhancement === "none"
      ? null
      : {
          width: Math.min(MAX_CLAHE_WINDOW, Math.max(32, Math.round(image.width / 8))),
          height: Math.min(MAX_CLAHE_WINDOW, Math.max(32, Math.round(image.height / 8))),
          maxSlope: enhancement === "black-white" ? 2 : 1,
        };
  return { pixels, width: image.width, height: image.height, bands, clahe, pngLevel };
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)));
  return chunk;
}

/**
 * Assembles an 8-bit RGB PNG around IDAT chunks produced by the workers.
 *
 * The header and the `pHYs` chunk repeat what libvips writes for these rasters, which come from raw
 * pixels and therefore carry its default resolution of one pixel per millimetre.
 */
function assemblePng(width: number, height: number, idat: Uint8Array[]): Buffer {
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = 2;
  const density = new Uint8Array(9);
  const densityView = new DataView(density.buffer);
  densityView.setUint32(0, 1000);
  densityView.setUint32(4, 1000);
  density[8] = 1;
  return Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("pHYs", density), ...idat, pngChunk("IEND", new Uint8Array(0))]);
}

function encodePipeline(pipeline: Sharp, enhancement: EnhancementMode, format: Exclude<OutputFormat, "pdf">, quality: number): Promise<Buffer> {
  if (format === "jpeg") return pipeline.jpeg({ quality, chromaSubsampling: "4:4:4", progressive: true }).toBuffer();
  if (format === "webp") return pipeline.webp({ quality, smartSubsample: true }).toBuffer();
  return enhancement === "black-white" ? pipeline.png({ compressionLevel: 6, adaptiveFiltering: true, palette: true, dither: 0 }).toBuffer() : pipeline.png({ compressionLevel: 6, adaptiveFiltering: true }).toBuffer();
}

function rawPipeline(pixels: Buffer, width: number, height: number, bands: number): Sharp {
  const pipeline = sharp(pixels, { raw: { width, height, channels: bands as 1 | 3 } });
  return bands === 1 ? pipeline.greyscale() : pipeline;
}

async function encodeWithWorkers(workers: RasterPool, signal: AbortSignal | undefined, image: WarpedImage, enhancement: EnhancementMode, format: Exclude<OutputFormat, "pdf">, quality: number, job: RasterJob): Promise<Buffer> {
  if (format === "png" && enhancement !== "black-white") return runRasterJob(workers, job, signal, ({ idat }) => Promise.resolve(assemblePng(image.width, image.height, idat!)));
  return runRasterJob(workers, { ...job, pngLevel: null }, signal, ({ pixels }) => encodePipeline(rawPipeline(pixels!, image.width, image.height, job.bands), enhancement, format, quality));
}

/**
 * Applies the job's CLAHE in libvips, the implementation the raster workers reproduce, for a process where
 * worker threads cannot start. The prepared pixels are already binarized for black-white output, which keeps
 * the threshold-before-CLAHE order. The decoded pixels are the same; only the PNG compression differs.
 */
function encodeWithLibvips(image: WarpedImage, enhancement: EnhancementMode, format: Exclude<OutputFormat, "pdf">, quality: number, job: RasterJob): Promise<Buffer> {
  let pipeline = rawPipeline(Buffer.from(job.pixels.buffer, job.pixels.byteOffset, job.pixels.byteLength), image.width, image.height, job.bands);
  if (job.clahe !== null) pipeline = pipeline.clahe(job.clahe);
  return encodePipeline(pipeline, enhancement, format, quality);
}

async function encodeRaster(image: WarpedImage, enhancement: EnhancementMode, format: Exclude<OutputFormat, "pdf">, quality: number, workers: RasterPool | null, signal: AbortSignal | undefined): Promise<Buffer> {
  if (enhancement === "none" && format !== "png") {
    const source = sourcePipeline(image);
    return format === "jpeg" ? source.jpeg({ quality, chromaSubsampling: "4:4:4", progressive: true }).toBuffer() : source.webp({ quality, smartSubsample: true }).toBuffer();
  }
  const { pixels, bands } = await prepareRaster(image, enhancement);
  const stopped = failureFromSignal(signal);
  if (stopped !== null) throw stopped;
  const job = rasterJob(image, enhancement, pixels, bands, PNG_LEVEL);
  if (workers?.available === true) {
    try {
      return await encodeWithWorkers(workers, signal, image, enhancement, format, quality, job);
    } catch (error) {
      if (!(error instanceof RasterWorkersUnavailableError)) throw error;
    }
  }
  return encodeWithLibvips(image, enhancement, format, quality, job);
}

function pdfDimensions(width: number, height: number, paperSize: PaperSize): [number, number] {
  const landscape = width > height;
  if (paperSize === "a4") return landscape ? [841.89, 595.28] : [595.28, 841.89];
  if (paperSize === "letter") return landscape ? [792, 612] : [612, 792];
  const longEdge = 841.89;
  return landscape ? [longEdge, (longEdge * height) / width] : [(longEdge * width) / height, longEdge];
}

/**
 * Loads `pdf-lib` on the first PDF encode: evaluating it costs about 290 ms, which every other output format
 * would otherwise pay at import time.
 */
let pdfLibrary: Promise<typeof PdfLib> | undefined;

const deflateAsync = promisify(deflate);

/**
 * Builds a PNG embedder for an opaque 8-bit RGB raster whose stream is already deflated.
 *
 * `embedPng` decodes the PNG in JavaScript and deflates the expanded raster again with a JavaScript zlib, which
 * dominates the encode of a black-white page. This embedder writes the image dictionary `embedPng` writes for
 * an opaque 8-bit PNG around a stream deflated by Node's zlib, so the page decodes to the same pixels. `pdf-lib`
 * types the embedder constructor as private; the subclass relies on its 1.17 runtime contract, in which
 * `PDFImage` embeds any `PngEmbedder` through `embedIntoContext`.
 *
 * @param {typeof PdfLib} library - The loaded `pdf-lib` module.
 * @param {number} width - The raster width in pixels.
 * @param {number} height - The raster height in pixels.
 * @param {Uint8Array} deflated - The zlib stream of the interleaved RGB raster.
 * @returns {PdfLib.PngEmbedder} The embedder to hand to `PDFImage.of`.
 */
function deflatedRgbEmbedder(library: typeof PdfLib, width: number, height: number, deflated: Uint8Array): PdfLib.PngEmbedder {
  const Embedder = library.PngEmbedder as unknown as new (image: { bitsPerComponent: number; width: number; height: number }) => PdfLib.PngEmbedder;
  class DeflatedRgbEmbedder extends Embedder {
    public override embedIntoContext(context: PdfLib.PDFContext, ref?: PdfLib.PDFRef): Promise<PdfLib.PDFRef> {
      const xObject = context.stream(deflated, { Type: "XObject", Subtype: "Image", BitsPerComponent: 8, Width: width, Height: height, ColorSpace: "DeviceRGB", Filter: "FlateDecode" });
      if (ref === undefined) return Promise.resolve(context.register(xObject));
      context.assign(ref, xObject);
      return Promise.resolve(ref);
    }
  }
  return new DeflatedRgbEmbedder({ bitsPerComponent: 8, width, height });
}

/**
 * Embeds the black-white palette PNG as the RGB image `embedPng` derives from it.
 *
 * @param {typeof PdfLib} library - The loaded `pdf-lib` module.
 * @param {PdfLib.PDFDocument} document - The document that receives the image.
 * @param {Buffer} png - The opaque palette PNG.
 * @returns {Promise<PdfLib.PDFImage>} Resolves with the embedded image.
 * @throws {Error} If the PNG cannot be decoded or deflated.
 */
async function embedOpaquePng(library: typeof PdfLib, document: PdfLib.PDFDocument, png: Buffer): Promise<PdfLib.PDFImage> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const embedder = deflatedRgbEmbedder(library, info.width, info.height, await deflateAsync(data, { level: 6 }));
  const embedded = library.PDFImage.of(document.context.nextRef(), document, embedder);
  await embedded.embed();
  return embedded;
}

/**
 * Starts loading `pdf-lib` once per process. The promise is marked as observed at once, because the raster
 * encode that runs while it loads can throw first; the PDF encode still awaits it and reports its failure.
 */
function loadPdfLibrary(): Promise<typeof PdfLib> {
  if (pdfLibrary === undefined) {
    pdfLibrary = import("pdf-lib");
    pdfLibrary.catch(() => undefined);
  }
  return pdfLibrary;
}

async function encodePdf(image: WarpedImage, enhancement: EnhancementMode, quality: number, paperSize: PaperSize, workers: RasterPool | null, signal: AbortSignal | undefined): Promise<Buffer> {
  const usePng = enhancement === "black-white";
  const loading = loadPdfLibrary();
  const raster = await encodeRaster(image, enhancement, usePng ? "png" : "jpeg", quality, workers, signal);
  const library = await loading;
  const document = await library.PDFDocument.create();
  const embedded = usePng ? await embedOpaquePng(library, document, raster) : await document.embedJpg(raster);
  const [pageWidth, pageHeight] = pdfDimensions(image.width, image.height, paperSize);
  const page = document.addPage([pageWidth, pageHeight]);
  page.drawImage(embedded, { x: 0, y: 0, width: pageWidth, height: pageHeight });
  const bytes = await document.save({ useObjectStreams: true, addDefaultPage: false, objectsPerTick: 50 });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Encodes a perspective-corrected image in the requested raster or PDF format.
 *
 * @param {WarpedImage} image - The RGB image produced by perspective correction.
 * @param {EnhancementMode} enhancement - The tonal enhancement to apply before encoding.
 * @param {OutputFormat} format - The output container to produce.
 * @param {number} quality - The JPEG or WebP quality from 1 through 100, also used for lossy PDF rasters and ignored for lossless output.
 * @param {PaperSize} paperSize - The page dimensions to use when producing PDF output.
 * @param {RasterPool|null} workers - The raster pool the scan holds, or `null` to enhance in libvips.
 * @param {AbortSignal} [signal] - Withdraws raster strips that have not started when the scan stops.
 * @returns {Promise<EncodedOutput>} Resolves with the encoded bytes and their media type.
 * @throws {Error} If image enhancement, raster encoding, or PDF generation fails, or with the signal's reason.
 */
export async function encodeOutput(image: WarpedImage, enhancement: EnhancementMode, format: OutputFormat, quality: number, paperSize: PaperSize, workers: RasterPool | null, signal?: AbortSignal): Promise<EncodedOutput> {
  if (format === "pdf") return { bytes: await encodePdf(image, enhancement, quality, paperSize, workers, signal), mimeType: "application/pdf" };
  const mimeType = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
  return { bytes: await encodeRaster(image, enhancement, format, quality, workers, signal), mimeType };
}

/**
 * Represents encoded bytes in the binary or textual form requested by the caller.
 *
 * @param {Buffer} bytes - The encoded document or image bytes.
 * @param {string} mimeType - The media type to include in a data URL.
 * @param {OutputEncoding} encoding - The representation to return.
 * @returns {Buffer|string} The original buffer, a base64 string, or a data URL.
 */
export function representOutput(bytes: Buffer, mimeType: string, encoding: OutputEncoding): Buffer | string {
  if (encoding === "buffer") return bytes;
  const base64 = bytes.toString("base64");
  return encoding === "base64" ? base64 : `data:${mimeType};base64,${base64}`;
}
