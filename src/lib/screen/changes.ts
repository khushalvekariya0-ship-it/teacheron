/*
 * A shared screen mostly changes a little at a time (a line typed, a menu opened), so only the rows that changed
 * are read again; what was read on the rest is kept. Used by the sharer's page and by the server.
 *
 * Nothing slips through between the two: the page only ever shows pixels from rows that were read, and the rules
 * always judge the whole screen's text (what was kept and what was just read together), so a number written half
 * now and half later still counts.
 */

/** Where something is: x, y, width, height as fractions of the whole screen. */
export type ScreenBox = [number, number, number, number];
/**
 * A printed line, or the text of a QR code, and where it is. `words`: plain printed words without a digit, read
 * with certainty (so the shapes there aren't handwritten numbers).
 */
export type ScreenText = { text: string; box: ScreenBox; words?: boolean };

/** Rows of pixels, from `top` up to (not including) `bottom`. */
export type Band = { top: number; bottom: number };

/** A piece of the picture sent: its rows there (y, h), where they are on the screen (top, height), all as fractions. */
export type ScreenPart = {
  y: number;
  h: number;
  top: number;
  height: number;
  /** Where its lines go among the kept ones (so a number over two lines stays together). */
  at: number;
};

const MOST_BANDS = 4;

/** The rows where two pictures of the same size (RGBA) differ. Tiny differences in shade don't count: they're never shown either. */
export function changedRows(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const rows = new Uint8Array(height);
  const A = new Uint32Array(a.buffer, a.byteOffset, width * height), B = new Uint32Array(b.buffer, b.byteOffset, width * height);
  for (let y = 0; y < height; y++) {
    for (let i = y * width, end = i + width; i < end; i++) {
      if (A[i] === B[i]) continue;
      const p = i * 4;
      if (Math.abs(a[p] - b[p]) > 10 || Math.abs(a[p + 1] - b[p + 1]) > 10 || Math.abs(a[p + 2] - b[p + 2]) > 10) {
        rows[y] = 1;
        break;
      }
    }
  }
  return rows;
}

/**
 * The bands to read for the rows that changed: with a margin, and grown until every kept text they touch is inside
 * (a line is read whole or not at all).
 */
export function bandsToRead(rows: Uint8Array, texts: ScreenText[]): Band[] {
  const H = rows.length, margin = Math.max(8, Math.round(H * 0.012));
  let bands: Band[] = [];
  for (let y = 0; y < H; y++) {
    if (!rows[y]) continue;
    const last = bands[bands.length - 1];
    if (last && y - margin <= last.bottom) last.bottom = Math.min(H, y + 1 + margin);
    else bands.push({ top: Math.max(0, y - margin), bottom: Math.min(H, y + 1 + margin) });
  }
  const spans = texts.map(({ box }) => ({ top: Math.max(0, Math.floor(box[1] * H) - 3), bottom: Math.min(H, Math.ceil((box[1] + box[3]) * H) + 3) }));
  for (let grew = true; grew; ) {
    grew = false;
    for (const b of bands) {
      for (const s of spans) {
        if (s.bottom <= b.top || s.top >= b.bottom || (s.top >= b.top && s.bottom <= b.bottom)) continue;
        b.top = Math.min(b.top, s.top);
        b.bottom = Math.max(b.bottom, s.bottom);
        grew = true;
      }
    }
    bands.sort((p, q) => p.top - q.top);
    const joined: Band[] = [];
    for (const b of bands) {
      const last = joined[joined.length - 1];
      if (last && b.top <= last.bottom) last.bottom = Math.max(last.bottom, b.bottom);
      else joined.push(b);
    }
    if (joined.length !== bands.length) grew = true;
    bands = joined;
  }
  while (bands.length > MOST_BANDS) {
    // Join the two closest.
    let k = 1;
    for (let i = 2; i < bands.length; i++) if (bands[i].top - bands[i - 1].bottom < bands[k].top - bands[k - 1].bottom) k = i;
    bands.splice(k - 1, 2, { top: bands[k - 1].top, bottom: bands[k].bottom });
  }
  return bands;
}

/** How much there is to read on each row: how often the shade jumps along it. */
export function inkPerRow(px: Uint8ClampedArray, width: number, height: number): Uint16Array {
  const out = new Uint16Array(height);
  for (let y = 0; y < height; y++) {
    let n = 0, was = px[y * width * 4 + 1];
    for (let p = y * width * 4 + 5, end = (y + 1) * width * 4; p < end; p += 4) {
      const v = px[p];
      if (Math.abs(v - was) > 40) n++;
      was = v;
    }
    out[y] = n;
  }
  return out;
}

/**
 * A screen full of small text takes seconds to read, so it's read in pieces from the top, and each is shown as soon
 * as it's checked: the first piece with no more than about `budget` ink, and the rows left for later. Pieces are
 * only parted on an empty row (a few jumps at most: the sides of a frame), never through a line of text; without
 * such a row everything is read at once. `from`: the first row that changed. Only rows from there on count, so each
 * piece gets further than the one before.
 */
export function firstPiece(bands: Band[], ink: Uint16Array, budget: number, from = 0): { now: Band[]; later: Band[] } {
  const total = bands.reduce((n, b) => n + ink.subarray(Math.max(from, b.top), Math.max(from, b.bottom)).reduce((m, v) => m + v, 0), 0);
  if (total < budget * 1.6) return { now: bands, later: [] };
  let sum = 0, cut: { band: number; y: number } | null = null;
  for (let i = 0; i < bands.length; i++) {
    for (let y = Math.max(from, bands[i].top); y < bands[i].bottom; y++) {
      sum += ink[y];
      // The empty row itself and its neighbours: the gap between two lines.
      if (sum > budget * 0.3 && ink[y] <= 6 && (ink[y - 1] ?? 0) <= 6 && (ink[y + 1] ?? 0) <= 6) cut = { band: i, y };
      if (sum > budget && cut) {
        const b = bands[cut.band];
        return {
          now: [...bands.slice(0, cut.band), { top: b.top, bottom: cut.y }].filter((x) => x.bottom > x.top),
          later: [{ top: cut.y, bottom: b.bottom }, ...bands.slice(cut.band + 1)].filter((x) => x.bottom > x.top),
        };
      }
    }
  }
  return { now: bands, later: [] };
}

const touches = (t: ScreenText, bands: Band[], H: number) => bands.some((b) => (t.box[1] + t.box[3]) * H > b.top && t.box[1] * H < b.bottom);

/** The texts kept (outside the bands), and for each band where its new lines go among them. */
export function keptTexts(texts: ScreenText[], bands: Band[], H: number): { kept: ScreenText[]; at: number[] } {
  const kept = texts.filter((t) => !touches(t, bands, H));
  const at = bands.map((b) => {
    const replaced = texts.findIndex((t) => touches(t, [b], H));
    if (replaced >= 0) return texts.slice(0, replaced).filter((t) => kept.includes(t)).length;
    // Nothing was there: after the lowest line above it.
    let after = 0, lowest = -1;
    kept.forEach((t, i) => {
      if (t.box[1] * H < b.top && t.box[1] >= lowest) {
        lowest = t.box[1];
        after = i + 1;
      }
    });
    return after;
  });
  return { kept, at };
}

/** Where a text read on the picture sent is on the screen, and which piece it's in. */
export function placeText(t: ScreenText, parts: ScreenPart[]): { part: number; text: ScreenText } {
  const middle = t.box[1] + t.box[3] / 2;
  let part = 0, best = Infinity;
  parts.forEach((p, i) => {
    const away = middle < p.y ? p.y - middle : middle > p.y + p.h ? middle - p.y - p.h : 0;
    if (away < best) {
      best = away;
      part = i;
    }
  });
  const p = parts[part], k = p.height / p.h;
  const top = Math.max(p.top, p.top + (t.box[1] - p.y) * k), bottom = Math.min(p.top + p.height, p.top + (t.box[1] + t.box[3] - p.y) * k);
  return { part, text: { ...t, box: [t.box[0], top, t.box[2], Math.max(0, bottom - top)] } };
}

/** The kept texts with the new ones put where they belong: the whole screen's text, in reading order. */
export function mergeTexts(kept: ScreenText[], found: ScreenText[], parts: ScreenPart[]): ScreenText[] {
  const placed = found.map((t) => placeText(t, parts));
  const out: ScreenText[] = [];
  for (let i = 0; i <= kept.length; i++) {
    parts.forEach((p, n) => {
      if (Math.min(p.at, kept.length) === i) for (const x of placed) if (x.part === n) out.push(x.text);
    });
    if (i < kept.length) out.push(kept[i]);
  }
  return out;
}
