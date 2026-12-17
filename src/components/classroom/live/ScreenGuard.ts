"use client";

import { ConnectionState, Track, type LocalTrackPublication, type Room } from "livekit-client";
import type { ContactKind } from "@/lib/domain/contact";
import { bandsToRead, changedRows, firstPiece, inkPerRow, keptTexts, type Band, type ScreenPart, type ScreenText } from "@/lib/screen/changes";
import type { SafetyResult } from "./LessonSafety";
import { guestPass } from "./guestPass";
import { startPictureReader } from "./pictureReader";

/*
 * Protected screen share: the screen is checked BEFORE anyone else sees it.
 *
 *   1. The screen is captured on this computer only; that capture is never sent.
 *   2. Each new picture is checked: printed text and QR codes on TutorLink's own server (Tesseract / jsQR,
 *      nothing stored, no outside service), handwritten numbers here in the browser.
 *   3. Clean → it's drawn on the canvas whose stream is what the others get.
 *   4. Contact details found → the lines that hold them are blacked out and the blacked-out picture is
 *      checked again; only if that comes back clean is it shown ("hidden").
 *   5. Can't be blacked out (handwriting, or it's spread over the picture), the check failed or is too late →
 *      the others see a "paused" card instead ("paused"). An unchecked picture is never drawn.
 *
 * The first picture is read whole. After that only the rows that changed are sent and read (src/lib/screen/changes.ts),
 * so others see a typed line or an opened menu in well under a second; the rules still judge the whole screen's text.
 * A page full of small text is read from the top in pieces, each shown once it's checked. What's shown is put together from checked rows only, never taken straight from the new picture.
 * Limits: a browser can't stop someone pointing a phone camera at their screen, and very small, unusual or
 * handwritten text can be missed by OCR.
 */

export type GuardState = "checking" | "live" | "hidden" | "paused";

export const GUARD_TEXT = {
  title: "TutorLink Privacy Protection Alert!",
  hidden: "Personal information has been detected. Your content has been automatically hidden to protect your privacy.",
  paused: "Screen sharing has been temporarily paused because personal information was detected.",
  unchecked: "Screen sharing is paused for a moment: your screen couldn't be checked. It comes back by itself.",
};

type Box = [number, number, number, number];
type Answer = { found: boolean; checked?: boolean; kinds?: ContactKind[]; boxes?: Box[]; maskable?: boolean; lines?: ScreenText[]; codes?: ScreenText[] } & Partial<SafetyResult>;

/** Largest picture the others get; pictures are checked at CHECK_WIDTH (the server reads them at twice that). */
const OUT_WIDTH = 1600;
const CHECK_WIDTH = 1280;
const CHECK_TIMEOUT_MS = 15_000;
/** At most this often a picture is checked (while something on the screen keeps moving). */
const CHECK_EVERY_MS = 300;
/** About as much text as is read at once (see firstPiece): a full page comes in pieces, from the top. */
const PIECE_INK = 45_000;
/** What the others see where a piece of the screen isn't checked yet. */
const NOT_YET = "#d9d3c7";
/** After this long showing the screen as it is, contact details shown again count as a new catch. */
const NEW_CATCH_AFTER_MS = 20_000;

/** Timers that keep running while this tab is in the background (a worker isn't slowed down like a page). */
function backgroundSleep(): { sleep: (ms: number) => Promise<void>; close: () => void } {
  try {
    const src = "onmessage=(e)=>setTimeout(()=>postMessage(e.data.id),e.data.ms)";
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    let seq = 0;
    const waiting = new Map<number, () => void>();
    worker.onmessage = (e: MessageEvent<number>) => {
      waiting.get(e.data)?.();
      waiting.delete(e.data);
    };
    return {
      sleep: (ms) => new Promise<void>((done) => {
        const id = ++seq;
        waiting.set(id, done);
        worker.postMessage({ id, ms });
      }),
      close: () => {
        worker.terminate();
        for (const done of waiting.values()) done();
        waiting.clear();
      },
    };
  } catch {
    return { sleep: (ms) => new Promise((done) => window.setTimeout(done, ms)), close: () => {} };
  }
}

function canvas(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

/** The card the others see while the share is paused or still being checked. */
function drawCard(ctx: CanvasRenderingContext2D, w: number, h: number, kind: "checking" | "paused" | "unchecked") {
  ctx.fillStyle = "#16130f";
  ctx.fillRect(0, 0, w, h);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const big = Math.max(18, Math.round(w / 40));
  ctx.fillStyle = kind === "checking" ? "#f5efe6" : "#f26b3a";
  ctx.font = `600 ${big}px system-ui, sans-serif`;
  ctx.fillText(kind === "checking" ? "Checking the screen before it's shown…" : "Screen sharing paused", w / 2, h / 2 - big);
  ctx.fillStyle = "#cfc6b8";
  ctx.font = `${Math.round(big * 0.6)}px system-ui, sans-serif`;
  ctx.fillText(kind === "paused" ? "Personal information was detected, so this screen is hidden." : kind === "unchecked" ? "The screen couldn't be checked yet. It comes back by itself." : "TutorLink checks shared screens for contact details first.", w / 2, h / 2 + big * 0.4);
  ctx.fillText("Protected by TutorLink", w / 2, h / 2 + big * 1.4);
}

/** A copy of a picture with these lines painted over in the colour beside them. */
function without(px: ImageData, lines: ScreenText[]): ImageData {
  const { width: w, height: h } = px;
  const out = new ImageData(new Uint8ClampedArray(px.data), w, h);
  const all = new Uint32Array(out.data.buffer);
  for (const { box } of lines) {
    const x0 = Math.max(0, Math.floor(box[0] * w) - 2), x1 = Math.min(w, Math.ceil((box[0] + box[2]) * w) + 2);
    const y0 = Math.max(0, Math.floor(box[1] * h) - 2), y1 = Math.min(h, Math.ceil((box[1] + box[3]) * h) + 2);
    const beside = all[y0 * w + x0];
    for (let y = y0; y < y1; y++) all.fill(beside, y * w + x0, y * w + x1);
  }
  return out;
}

const pixels = (c: HTMLCanvasElement) => c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;

/** What's known about the screen as it was last checked: the picture, its pixels, and the texts read on it. */
interface Checked {
  picture: HTMLCanvasElement;
  px: Uint8ClampedArray;
  lines: ScreenText[];
  codes: ScreenText[];
  /** Part of it is still to be read (those rows are left plain on the picture). */
  unread: boolean;
}

export interface ScreenGuard {
  stop: () => Promise<void>;
}

/**
 * Starts a protected screen share: asks which screen to share, then publishes only checked pictures.
 * Throws what getDisplayMedia throws (NotAllowedError when the picker is cancelled).
 */
export async function startScreenGuard(opts: {
  room: Room;
  bookingId: string;
  onState: (state: GuardState, kinds?: ContactKind[]) => void;
  /** The first catch while sharing (recorded on the server like any other: warnings, the ladder). */
  onCaught: (res: SafetyResult) => void;
  /** The share ended by itself (the browser's own "Stop sharing" bar). */
  onEnded: () => void;
  /** Screen sharing is blocked for this person until then (repeated catches): the share has stopped. */
  onBlocked: (until: string) => void;
}): Promise<ScreenGuard> {
  const { room, bookingId } = opts;
  // The server's text reader starts while the person is still choosing what to share.
  void fetch("/api/classroom/screen-ready", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bookingId, ...guestPass() }) }).catch(() => {});
  const raw = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 10, max: 15 }, width: { max: 1920 }, height: { max: 1080 }, cursor: "never" } as MediaTrackConstraints,
    audio: false,
  });
  const source = raw.getVideoTracks()[0];
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = raw;
  await video.play().catch(() => {});
  for (let i = 0; i < 50 && !video.videoWidth; i++) await new Promise((r) => window.setTimeout(r, 100));
  const vw = video.videoWidth || 1280, vh = video.videoHeight || 720;
  const scale = Math.min(1, OUT_WIDTH / vw);
  const W = Math.round(vw * scale), H = Math.round(vh * scale);

  // What the others get: only ever checked pictures (or the card).
  const out = canvas(W, H);
  const octx = out.getContext("2d")!;
  drawCard(octx, W, H, "checking");
  let shown: HTMLCanvasElement | null = null;
  // (A picture goes out each time the canvas is drawn on.)
  let outTrack: MediaStreamTrack;
  let pub: LocalTrackPublication | null = null;
  for (let tries = 1; ; tries++) {
    outTrack = out.captureStream().getVideoTracks()[0];
    outTrack.contentHint = "detail";
    try {
      pub = await room.localParticipant.publishTrack(outTrack, { source: Track.Source.ScreenShare, name: "screen", simulcast: false, videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 10 } });
      break;
    } catch (e) {
      outTrack.stop();
      // The connection dropped just then: LiveKit reconnects by itself, so wait for that and try again.
      for (let i = 0; i < 20 && (i < 3 || room.state !== ConnectionState.Connected); i++) await new Promise((r) => window.setTimeout(r, 500));
      if (tries >= 3 || room.state !== ConnectionState.Connected || source.readyState === "ended") {
        source.stop();
        throw e;
      }
    }
  }
  opts.onState("checking");

  const timers = backgroundSleep();
  const reader = startPictureReader();
  let stopped = false;
  // The canvas stream only sends a picture when the canvas is drawn on: the current picture is drawn again
  // every second so someone joining late gets it too.
  const keepAlive = window.setInterval(() => {
    if (shown) octx.drawImage(shown, 0, 0);
  }, 1000);

  const show = (picture: HTMLCanvasElement | "paused" | "unchecked") => {
    if (picture === "paused" || picture === "unchecked") {
      shown = null;
      drawCard(octx, W, H, picture);
      return;
    }
    shown = picture;
    octx.drawImage(picture, 0, 0);
  };

  /** One picture of the screen as it is now (never shown before it's checked). */
  const grab = (): HTMLCanvasElement | null => {
    if (!video.videoWidth || video.readyState < 2) return null;
    const c = canvas(W, H);
    c.getContext("2d", { willReadFrequently: true })!.drawImage(video, 0, 0, W, H);
    return c;
  };

  /** QR codes the server doesn't read even on the whole screen (reading them is switched off): not asked again. */
  const notRead = new Set<string>();
  /**
   * The server reads printed text and QR codes; this browser reads handwritten numbers. With `bands`, only those
   * rows are sent, together with what was read on the rest (`known`). `handwriting` is off for a picture that was
   * read already and only had lines blacked out.
   */
  const check = async (picture: HTMLCanvasElement, record: boolean, bands: Band[] | null = null, known: { lines: ScreenText[]; codes: ScreenText[] } = { lines: [], codes: [] }, handwriting = true): Promise<Answer | null> => {
    const k = Math.min(1, CHECK_WIDTH / W);
    const small = canvas(Math.round(W * k), Math.round(H * k));
    const sctx = small.getContext("2d", { willReadFrequently: true })!;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(picture, 0, 0, small.width, small.height);
    const px = sctx.getImageData(0, 0, small.width, small.height);

    let sent = small;
    let rest: { parts: ScreenPart[]; lines: ScreenText[]; codes: ScreenText[] } | undefined;
    if (bands?.length) {
      // The changed rows, one under the other with a little room between them.
      const room = 24;
      const rows = bands.map((b) => {
        const top = Math.floor(b.top * k);
        return { top, h: Math.min(small.height, Math.ceil(b.bottom * k)) - top };
      });
      sent = canvas(small.width, rows.reduce((n, b) => n + b.h + room, room));
      const ctx = sent.getContext("2d")!;
      const { kept, at } = keptTexts(known.lines, bands, H);
      const parts: ScreenPart[] = [];
      let y = 0;
      rows.forEach((b, i) => {
        // The room has the colour of the rows' own edge, so it doesn't look like a part of the page.
        const p = (b.top * small.width) * 4;
        ctx.fillStyle = `rgb(${px.data[p]}, ${px.data[p + 1]}, ${px.data[p + 2]})`;
        ctx.fillRect(0, y, sent.width, sent.height - y);
        y += room;
        ctx.drawImage(small, 0, b.top, small.width, b.h, 0, y, small.width, b.h);
        parts.push({ y: y / sent.height, h: b.h / sent.height, top: b.top / small.height, height: b.h / small.height, at: at[i] });
        y += b.h;
      });
      rest = { parts, lines: kept, codes: keptTexts(known.codes, bands, H).kept };
    }

    const post = async (body: Record<string, unknown>): Promise<Answer | null> => {
      const stop = new AbortController();
      const t = window.setTimeout(() => stop.abort(), CHECK_TIMEOUT_MS);
      try {
        const res = await fetch("/api/classroom/screen-frame", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: bookingId, ...guestPass(), image: sent.toDataURL("image/jpeg", 0.85), ...(rest ? { rest } : {}), ...body }),
          signal: stop.signal,
        });
        if (!res.ok) return null;
        const data = (await res.json()) as Answer & { ok?: boolean };
        return data.ok === false ? null : data;
      } catch {
        return null;
      } finally {
        window.clearTimeout(t);
      }
    };
    const [answer, { phone: seen, code }] = await Promise.all([post({ record }), reader.read(px, handwriting)]);
    let phone = seen;
    if (!answer) return null;
    if (answer.checked === false) return { found: false };
    // A QR code that's complete only now (what covered part of it went away) isn't whole in the rows sent: then
    // the whole screen is read.
    if (code && !bands && !answer.codes?.some((c) => c.text === code.text)) notRead.add(code.text);
    if (bands && code && !notRead.has(code.text) && !answer.codes?.some((c) => c.text === code.text) && !bands.some((b) => code.top >= b.top * k && code.bottom <= b.bottom * k)) {
      const whole = await check(picture, record && !answer.found, null, undefined, handwriting);
      return whole && answer.found ? { ...answer, ...whole, found: true, kinds: [...new Set([...(answer.kinds ?? []), ...(whole.kinds ?? [])])], strikes: whole.strikes ?? answer.strikes } : whole;
    }
    if (phone) {
      // Large printed letters can look like handwritten digits ("Quadratic worksheet"): what the server read there
      // as plain words is taken out, and the rest is read again.
      const words = (answer.lines ?? []).filter((l) => l.words);
      if (words.length) phone = (await reader.read(without(px, words), true)).phone;
    }
    if (phone) {
      // A handwritten number has no place to black out: the share pauses. The server records it (once).
      const recorded = record && !answer.found ? await post({ record: true, excerpt: phone }) : null;
      return { ...answer, ...(recorded ?? {}), found: true, kinds: [...new Set([...(answer.kinds ?? []), "phone" as const])], maskable: false };
    }
    return answer;
  };

  const masked = (picture: HTMLCanvasElement, boxes: Box[]) => {
    const c = canvas(W, H);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(picture, 0, 0);
    for (const [x, y, w, h] of boxes) {
      const bx = Math.floor(x * W), by = Math.floor(y * H), bw = Math.ceil(w * W), bh = Math.ceil(h * H);
      ctx.fillStyle = "#16130f";
      ctx.fillRect(bx, by, bw, bh);
      if (bh >= 12 && bw >= 90) {
        ctx.fillStyle = "#f5efe6";
        ctx.font = `600 ${Math.min(16, Math.round(bh * 0.6))}px system-ui, sans-serif`;
        ctx.textBaseline = "middle";
        ctx.fillText("Hidden by TutorLink", bx + 6, by + bh / 2, bw - 12);
      }
    }
    return c;
  };

  // (finish is defined below; the loop only calls it once it's running.)
  // eslint-disable-next-line prefer-const
  let finish: () => Promise<void>;
  /** The screen as it was last checked (null: the next picture is read whole). */
  let last: Checked | null = null;
  /** What the others get for it, kept for when a check that failed in between is over. */
  let view: { picture: HTMLCanvasElement | "paused"; state: GuardState; kinds?: ContactKind[] } | null = null;
  let failed = false;
  /** The blacked-out lines that were checked again and came back clean. */
  let hiddenOk: string | null = null;
  let catchOpen = false;
  let plainSince = 0;

  const put = (next: NonNullable<typeof view>) => {
    view = next;
    failed = false;
    show(next.picture);
    opts.onState(next.state, next.kinds);
  };

  /** The last checked picture with the rows in `bands` from the new one: every pixel on it has been checked. */
  const withBands = (from: Checked | null, picture: HTMLCanvasElement, bands: Band[], later: Band[]) => {
    const c = canvas(W, H);
    const ctx = c.getContext("2d", { willReadFrequently: true })!;
    if (from) ctx.drawImage(from.picture, 0, 0);
    // Not read yet: left plain, so it differs from the screen and is read next.
    ctx.fillStyle = NOT_YET;
    for (const b of later) ctx.fillRect(0, b.top, W, b.bottom - b.top);
    for (const b of bands) ctx.drawImage(picture, 0, b.top, W, b.bottom - b.top, 0, b.top, W, b.bottom - b.top);
    return c;
  };

  const loop = async () => {
    while (!stopped) {
      const grabbed = grab();
      if (!grabbed) {
        await timers.sleep(200);
        continue;
      }
      const before = last;
      const px = pixels(grabbed);
      let bands: Band[] | null = null;
      let from = 0;
      if (before) {
        const rows = changedRows(before.px, px, W, H);
        if (!rows.includes(1)) {
          if (failed && view) put(view); // back to a screen that was checked already
          await timers.sleep(150);
          continue;
        }
        // (More texts than the server takes back: read whole.)
        bands = before.lines.length > 900 ? null : bandsToRead(rows, [...before.lines, ...before.codes]);
        // Another page altogether: read whole. (Not while the rest of a page is still being read: that goes on.)
        if (bands && !before.unread && bands.reduce((n, b) => n + b.bottom - b.top, 0) > H * 0.7) bands = null;
        if (bands) from = rows.indexOf(1);
      }
      const startedAt = Date.now();
      const pace = () => timers.sleep(Math.max(0, CHECK_EVERY_MS - (Date.now() - startedAt)));
      const piece = firstPiece(bands ?? [{ top: 0, bottom: H }], inkPerRow(px, W, H), PIECE_INK, from);
      // What was known about rows that are read now or later is forgotten; the rest is kept.
      let known = before ?? undefined;
      if (piece.later.length) {
        bands = piece.now;
        known = before ? { ...before, lines: keptTexts(before.lines, piece.later, H).kept, codes: keptTexts(before.codes, piece.later, H).kept } : undefined;
      }
      const picture = bands ? withBands(before, grabbed, bands, piece.later) : grabbed;
      if (catchOpen && plainSince && Date.now() - plainSince > NEW_CATCH_AFTER_MS) catchOpen = false;
      const answer = await check(picture, !catchOpen, bands, known);
      if (stopped) break;
      if (!answer) {
        // Couldn't be checked (offline, slow server): nothing new goes out; try again shortly.
        failed = true;
        show("unchecked");
        opts.onState("paused");
        await timers.sleep(1000);
        continue;
      }
      const now: Checked = { picture, px: pixels(picture), lines: answer.lines ?? [], codes: answer.codes ?? [], unread: piece.later.length > 0 };
      last = now;
      if (answer.found && !catchOpen) {
        catchOpen = true;
        if (answer.strikes !== undefined) opts.onCaught({ found: true, kinds: answer.kinds, strikes: answer.strikes, removed: answer.removed, suspended: answer.suspended, level: answer.level, mutedUntil: answer.mutedUntil });
      }
      if (answer.blockedUntil) {
        // Shown again after warnings: sharing is blocked for a while. This picture isn't shown either.
        show("paused");
        const until = answer.blockedUntil;
        await finish();
        opts.onBlocked(until);
        break;
      }
      if (!answer.found && !answer.boxes?.length) {
        hiddenOk = null;
        if (!plainSince) plainSince = Date.now();
        put({ picture, state: "live" });
        await pace();
        continue;
      }
      plainSince = 0;
      if (answer.maskable !== false && answer.boxes?.length) {
        const hidden = masked(picture, answer.boxes);
        // The rows with blacked-out lines are read again, unless it's the same lines as before and nothing near them changed.
        const covered = new Uint8Array(H);
        for (const [, y, , h] of answer.boxes) covered.fill(1, Math.max(0, Math.floor(y * H)), Math.min(H, Math.ceil((y + h) * H)));
        const key = JSON.stringify(answer.boxes);
        const nearby = !bands || bands.some((b) => covered.subarray(b.top, b.bottom).includes(1));
        let clean = key === hiddenOk && !nearby;
        if (!clean) {
          const again = await check(hidden, false, bandsToRead(covered, [...now.lines, ...now.codes]), now, false);
          if (stopped) break;
          clean = !!again && !again.found;
        }
        hiddenOk = clean ? key : null;
        if (clean) {
          put({ picture: hidden, state: answer.found ? "hidden" : "live", kinds: answer.kinds });
          await pace();
          continue;
        }
      }
      put({ picture: "paused", state: "paused", kinds: answer.kinds });
      await pace();
    }
  };

  finish = async () => {
    if (stopped) return;
    stopped = true;
    timers.close();
    reader.close();
    window.clearInterval(keepAlive);
    source.removeEventListener("ended", ended);
    source.stop();
    video.srcObject = null;
    if (pub?.track) await room.localParticipant.unpublishTrack(pub.track, true).catch(() => {});
    outTrack.stop();
  };
  const ended = () => {
    void finish().then(() => opts.onEnded());
  };
  source.addEventListener("ended", ended);
  void loop();
  return { stop: finish };
}
