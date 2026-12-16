import sharp from "sharp";
import type { ScreenText } from "@/lib/screen/changes";
import { ocrWorker, type OcrLine, type Reader } from "./ocr";

/**
 * English words are read with a confidence of 75 and more; Gujarati or Hindi numbers read as English come back
 * under 60 (measured). Under DOUBT, a word is read again with all three languages, together with the words
 * beside it that aren't quite clear either.
 */
const DOUBT = 65;
const CLEAR = 88;

type Box = { x0: number; y0: number; x1: number; y1: number };
type Found = Box & { text: string; sure: boolean; words: boolean };

/**
 * The printed lines on a picture of a shared screen (or of the part of it that changed), and where each is.
 *
 * Made to be quick, because the others wait for it: English is read first (a third of the cost of all three
 * languages), and only the lines it wasn't sure of are read again with English, Gujarati and Hindi together.
 * Dark-on-light text is read as it is and light-on-dark turned round first; on a screen with both (a dark menu
 * bar on a white page) the part in the other colours is read the other way round too.
 */
export function readScreenLines(bytes: Buffer, signal?: AbortSignal): Promise<ScreenText[]> {
  // One picture at a time, and one whose sharer stopped waiting isn't read at all: otherwise a slow moment would
  // leave a growing queue of pictures nobody needs any more.
  const run = turn.then(() => readLines(bytes, signal));
  turn = run.catch(() => {});
  return run;
}
let turn: Promise<unknown> = Promise.resolve();

async function readLines(bytes: Buffer, signal?: AbortSignal): Promise<ScreenText[]> {
  const open = () => sharp(bytes, { limitInputPixels: 20_000_000, failOn: "error" });
  const meta = await open().metadata();
  const W = meta.width ?? 0, H = meta.height ?? 0;
  if (W < 24 || H < 8) return [];
  // Screen text is small: narrower pictures are read larger.
  const scale = W < 1400 ? 2 : 1;
  const w = Math.round(W * scale);
  const { data: grey, info } = await open().flatten({ background: "#ffffff" }).toColourspace("b-w").resize({ width: w }).normalise({ lower: 0, upper: 100 }).raw().toBuffer({ resolveWithObject: true });
  const h = info.height, ch = info.channels;
  const px = ch === 1 ? grey : Buffer.from(Uint8Array.from({ length: w * h }, (_, i) => grey[i * ch]));

  const read = async (which: Reader, picture: Buffer, top: number, height: number): Promise<OcrLine[]> => {
    const ocr = await ocrWorker(which);
    signal?.throwIfAborted();
    const { data } = await ocr.recognize(greymap(picture.subarray(top * w, (top + height) * w), w, height), {}, { text: true, blocks: true });
    return (data.blocks ?? []).flatMap((b) => (b.paragraphs ?? []).flatMap((p) => p.lines ?? []));
  };
  const placed = (l: OcrLine, top: number): Found => ({ text: gujaratiDigits((l.text ?? "").trim()), x0: l.bbox.x0, y0: l.bbox.y0 + top, x1: l.bbox.x1, y1: l.bbox.y1 + top, sure: surely(l, DOUBT), words: surely(l, CLEAR) && /^[\p{L}\s.,:;!?'’"()-]{6,}$/u.test((l.text ?? "").trim()) });
  const readPart = async (picture: Buffer, top: number, height: number): Promise<Found[]> => {
    const lines = await read("screen", picture, top, height);
    const doubtful = lines.flatMap(doubtfulParts);
    if (!doubtful.length) return lines.map((l) => placed(l, top));
    // Only the doubtful words, where they are, on white.
    const only = Buffer.alloc(w * h, 255);
    let y0 = h, y1 = 0;
    for (const l of doubtful) {
      const pad = Math.max(6, Math.round((l.y1 - l.y0) * 0.35));
      const a = Math.max(0, l.x0 - pad), b = Math.min(w, l.x1 + pad), c = Math.max(0, l.y0 + top - pad), d = Math.min(h, l.y1 + top + pad);
      copyOnWhite(picture, only, w, a, b, c, d);
      y0 = Math.min(y0, c);
      y1 = Math.max(y1, d);
    }
    const from = Math.max(0, y0 - 10);
    const again = await read("files", only, from, Math.min(h, y1 + 10) - from);
    // Both readings count: what one misses the other may have.
    return [...lines.map((l) => placed(l, top)), ...again.map((l) => placed(l, from))];
  };

  let darkPx = 0, seen = 0;
  for (let i = 0; i < px.length; i += 7, seen++) if (px[i] < 110) darkPx++;
  const mostlyDark = darkPx > seen / 2;
  const turned = Buffer.alloc(px.length);
  for (let i = 0; i < px.length; i++) turned[i] = 255 - px[i];
  const [main, other] = mostlyDark ? [turned, px] : [px, turned];
  const found = await readPart(main, 0, h);
  // The rows that hold an area in other colours, like a button or a menu bar: 64 × 32 pixels where little is as
  // light as the page (measured: under a fifth of it there; two fifths or more between the letters of plain text).
  const cell = 16, rows = Math.ceil(h / cell), cols = Math.floor(w / cell);
  const light = new Uint8Array(cols * rows); // how many of 64 pixels looked at, scaled to 100
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let l = 0, n = 0;
      for (let y = r * cell; y < Math.min(h, (r + 1) * cell); y += 2) for (let x = c * cell; x < (c + 1) * cell; x += 2, n++) if (main[y * w + x] > 175) l++;
      light[r * cols + c] = (100 * l) / n;
    }
  }
  let r0 = rows, r1 = 0, c0 = cols, c1 = 0;
  for (let r = 0; r < rows; r++) {
    const below = Math.min(rows - 1, r + 1);
    for (let c = 0; c + 4 <= cols; c++) {
      let sum = 0;
      for (let i = c; i < c + 4; i++) sum += light[r * cols + i] + light[below * cols + i];
      if (sum < 8 * 30 && written(main, w, h, c * cell, r * cell)) {
        r0 = Math.min(r0, r);
        r1 = Math.max(r1, below + 1);
        c0 = Math.min(c0, c);
        c1 = Math.max(c1, c + 4);
      }
    }
  }
  if (r1 > r0) {
    const top = Math.max(0, (r0 - 1) * cell), bottom = Math.min(h, (r1 + 1) * cell);
    // Beside that area there's only the page's own colour: what's written there was read already.
    const left = Math.max(0, (c0 - 4) * cell), right = Math.min(w, (c1 + 4) * cell);
    const page = 255 - shadeOf(main);
    const picture = Buffer.alloc(w * h, page);
    for (let y = top; y < bottom; y++) other.copy(picture, y * w + left, y * w + left, y * w + right);
    // Nor are lines on the page itself that were clear the first time: cut off at the edge, they'd only be misread.
    for (const l of found) {
      if (!l.sure || l.y1 <= top || l.y0 >= bottom || !onPage(main, w, l)) continue;
      for (let y = Math.max(top, l.y0 - 3); y < Math.min(bottom, l.y1 + 3); y++) picture.fill(page, y * w + Math.max(0, l.x0 - 3), y * w + Math.min(w, l.x1 + 3));
    }
    found.push(...(await readPart(picture, top, bottom - top)));
  }
  return found.filter((l) => l.text).map((l) => ({ text: l.text, ...(l.words ? { words: true } : {}), box: [l.x0 / w, l.y0 / h, (l.x1 - l.x0) / w, (l.y1 - l.y0) / h] }));
}

/** The parts of a line to read again: each run of words that aren't clear, when one of them is doubtful. */
function doubtfulParts(line: OcrLine): Box[] {
  const words = line.words ?? [];
  if (!words.length) return [line.bbox];
  const out: Box[] = [];
  let run: typeof words = [];
  const close = () => {
    if (run.some((x) => (x.confidence ?? 0) < DOUBT && (x.text ?? "").replace(/[_\s|=+.,:;-]/g, "").length > 0)) {
      out.push({ x0: Math.min(...run.map((x) => x.bbox.x0)), y0: line.bbox.y0, x1: Math.max(...run.map((x) => x.bbox.x1)), y1: line.bbox.y1 });
    }
    run = [];
  };
  words.forEach((x, i) => {
    // A clear word with digits next to a doubtful one belongs to it: half a number may be in each script.
    const beside = /\d/.test(x.text ?? "") && [words[i - 1], words[i + 1]].some((n) => n && (n.confidence ?? 0) < DOUBT);
    // A sum (386+549=__) is English as it is; read again, its signs tend to get lost and its numbers run together.
    const sum = /\d\s*[+×*÷=]\s*\d|\d\s*=/.test(x.text ?? "");
    if (!sum && ((x.confidence ?? 0) < CLEAR || beside)) run.push(x);
    else close();
  });
  close();
  return out;
}

/** Whether every word of a line was read with at least this confidence. */
const surely = (line: OcrLine, least: number) => !!line.words?.length && line.words.every((x) => (x.confidence ?? 0) >= least);

/** Whether a line stands on the page's own colour all along (between its letters, the page shows). */
function onPage(main: Buffer, w: number, l: Box): boolean {
  for (let x0 = l.x0; x0 < l.x1; x0 += 64) {
    let light = 0, n = 0;
    for (let y = l.y0; y < l.y1; y += 2) for (let x = x0; x < Math.min(l.x1, x0 + 64); x += 2, n++) if (main[y * w + x] > 175) light++;
    if (light < n * 0.35) return false;
  }
  return true;
}

/** Whether something is written on 64 × 32 pixels: their shade changes more than once along the rows (a plain block of colour's doesn't). */
function written(px: Buffer, w: number, h: number, x0: number, y0: number): boolean {
  let jumps = 0;
  for (let y = y0; y < Math.min(h, y0 + 32); y += 2) {
    for (let x = x0 + 2; x < Math.min(w, x0 + 64); x += 2) if (Math.abs(px[y * w + x] - px[y * w + x - 2]) > 25) jumps++;
  }
  return jumps >= 24;
}

/** The most common shade of a picture: what's behind the text. */
function shadeOf(px: Buffer): number {
  const count = new Uint32Array(256);
  for (let i = 0; i < px.length; i += 5) count[px[i]]++;
  return count.indexOf(Math.max(...count));
}

/** Copies a part of a picture, stretched so what's behind the text (the most common shade) is white, like all round it. */
function copyOnWhite(from: Buffer, to: Buffer, w: number, x0: number, x1: number, y0: number, y1: number) {
  const count = new Uint32Array(256);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) count[from[y * w + x]]++;
  let behind = 255, darkest = 0;
  for (let v = 0; v < 256; v++) if (count[v] > count[behind]) behind = v;
  while (darkest < 255 && !count[darkest]) darkest++;
  const range = behind - darkest;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const v = from[y * w + x];
      to[y * w + x] = range < 24 ? v : v >= behind ? 255 : Math.round(((v - darkest) * 255) / range);
    }
  }
}

/** Gujarati ૨ and ૫ look the same as the letters ર and પ: among digits they're digits. */
const gujaratiDigits = (text: string) =>
  text.replace(/[૦-૯રપ0-9][૦-૯રપ0-9\s.-]{3,}/g, (run) => ((run.match(/[૦-૯0-9]/g)?.length ?? 0) >= 3 ? run.replace(/ર/g, "૨").replace(/પ/g, "૫") : run));

/** A grey picture as a .pgm: nothing to compress here or to unpack in the reader. */
const greymap = (px: Buffer, w: number, h: number) => Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`, "latin1"), px]);
