import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * The text readers (Tesseract, open source), run on this server with models shipped with the site: nothing is
 * downloaded at run time and no picture leaves the server. Each is started the first time it's needed and kept.
 *   • "files": English, Gujarati and Hindi, the most careful models (uploaded files, class pictures).
 *   • "screen": English, Tesseract's own fast model (shared screens: the others wait for the answer). What it can't
 *     read, like another script, comes back with a low confidence, and "files" reads that part.
 */

export type Reader = "files" | "screen";
export type OcrBox = { x0: number; y0: number; x1: number; y1: number };
export type OcrLine = { text?: string; confidence?: number; bbox: OcrBox; words?: { text?: string; confidence?: number; bbox: OcrBox }[] };
export type OcrPage = { text: string; blocks?: { paragraphs?: { lines?: OcrLine[] }[] }[] | null };
export type OcrWorker = { recognize(image: Buffer, options?: object, output?: { text?: boolean; blocks?: boolean }): Promise<{ data: OcrPage }>; terminate(): Promise<unknown> };

const workers: Partial<Record<Reader, Promise<OcrWorker>>> = {};

/** The careful models live in one package per language, the fast one (github.com/tesseract-ocr/tessdata_fast, Apache-2.0) in /models. */
const careful = (lang: string) => path.join(process.cwd(), "node_modules", "@tesseract.js-data", lang, "4.0.0_best_int");
const fast = () => path.join(process.cwd(), "models", "ocr-fast");

async function start(which: Reader): Promise<OcrWorker> {
  const { createWorker } = await import("tesseract.js");
  const create = async (langs: string, langPath?: string) => (await createWorker(langs, 1, { ...(langPath ? { langPath } : {}), cacheMethod: "none", gzip: true })) as unknown as OcrWorker;
  // Without the fast model here, the careful reader does it all.
  if (which === "screen") return existsSync(path.join(fast(), "eng.traineddata.gz")) ? create("eng", fast()) : ocrWorker("files");
  // The reader loads its languages from one folder, so the models are copied together into a temporary one on
  // first use. Digits and words written in Gujarati / Hindi script ("૯૮૭૬૫ ૪૩૨૧૦") are read with their own models.
  const dir = path.join(os.tmpdir(), "tutorlink-ocr");
  const langs: string[] = [];
  for (const lang of ["eng", "guj", "hin"]) {
    const from = path.join(careful(lang), `${lang}.traineddata.gz`);
    if (!existsSync(from)) continue;
    try {
      mkdirSync(dir, { recursive: true });
      const to = path.join(dir, `${lang}.traineddata.gz`);
      if (!existsSync(to)) copyFileSync(from, to);
      langs.push(lang);
    } catch {
      // no writable temporary folder: read English the old way below
    }
  }
  if (!langs.includes("eng")) return create("eng", existsSync(careful("eng")) ? careful("eng") : undefined);
  return create(langs.join("+"), dir);
}

/** A reader, started the first time it's asked for (and again after a failed start). */
export function ocrWorker(which: Reader = "files"): Promise<OcrWorker> {
  return (workers[which] ??= start(which).catch((e) => {
    delete workers[which];
    throw e;
  }));
}

/** Starts both readers, so the first picture of a shared screen doesn't wait for them. */
export async function warmScreenReaders(): Promise<void> {
  await Promise.all([ocrWorker("screen"), ocrWorker("files")]);
}
