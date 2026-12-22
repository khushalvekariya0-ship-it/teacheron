"use client";

import * as React from "react";
import { useRoomContext } from "@livekit/components-react";
import { ConnectionState, RoomEvent, type Participant } from "livekit-client";
import {
  ArrowDownToLine, ArrowUpToLine, Check, ChevronDown, ChevronLeft, ChevronRight, Circle, Copy, Download, Eraser, Eye, FileDown, FileUp, Highlighter, ImageDown, ImagePlus, Minus,
  MousePointer2, MoveUpRight, Pencil, PenLine, Plus, Redo2, Save, Scissors, Share2, Square, Trash2, Triangle, Type, Undo2, X, ZoomIn, ZoomOut,
} from "lucide-react";
import { BOARD_H, BOARD_W, takePracticeBoard } from "@/lib/board-carry";
import { readMeta, TOPIC } from "@/lib/classroom";
import { scanContact } from "@/lib/domain/contact";
import { handwrittenContacts, handwrittenNumbers, judge, nearNew } from "@/lib/handwriting/digits";
import { cn } from "@/lib/utils";
import { BoardSnip } from "./BoardSnip";
import { sendSafety, type SafetyResult } from "./LessonSafety";
import { PDF_MAX_PAGES, readPdfPages } from "./pdfPages";

/*
 * The shared whiteboard. Strokes travel over LiveKit's data channel (no server of our own in the loop):
 * every finished stroke is broadcast and appended by everyone; a late joiner asks for the board and the
 * host answers with a snapshot (chunked when large). Only the host can clear, undo or reorder, and hands
 * out drawing rights per person. Receivers check everything: who sent it (host-ness comes from the
 * server-signed token metadata), that images are ones the server stored after reading them for contact
 * details, and that text has no contact details.
 *
 * Pages: every stroke belongs to a page (0 when it has none), and whoever can draw turns the pages for everyone
 * (a PDF worksheet becomes one page per PDF page). The host picks the paper: plain, squared or lined.
 *
 * The student draws once the host lets them (a booked student can from the start; a guest only when the host
 * says so). Then they have the same tools, pictures and PDFs included; they undo and clear only their own work.
 *
 * Every screen shows the same sheet (BOARD_W × BOARD_H, made smaller or larger to fit, never stretched), so a mark
 * lands on the same word of a worksheet on a phone and a laptop. A small screen can zoom in and move round the
 * sheet (scroll, or two fingers); that view is its own and changes nothing for the others.
 *
 * The host's page saves the board every few seconds (board-state), so it comes back after a refresh or when an
 * ended class is opened again, and keeps a picture of each page on the lesson page (keep-board).
 *
 * Layers: the paper and pictures are painted first, the ink on a layer of its own above them, so the eraser rubs
 * out ink only (never a worksheet or the paper's lines) and the highlighter lets the text under it show through.
 */

type Tool = "select" | "pen" | "pencil" | "highlighter" | "eraser" | "line" | "arrow" | "rect" | "circle" | "triangle" | "text";
type ShapeTool = "line" | "arrow" | "rect" | "circle" | "triangle";
const SHAPES: { t: ShapeTool; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { t: "line", label: "Line", icon: Minus },
  { t: "arrow", label: "Arrow", icon: MoveUpRight },
  { t: "rect", label: "Rectangle", icon: Square },
  { t: "circle", label: "Circle", icon: Circle },
  { t: "triangle", label: "Triangle", icon: Triangle },
];
const isShape = (t: Tool): t is ShapeTool => SHAPES.some((s) => s.t === t);
/** Everything drawn with the pointer (read for handwritten contact details before others see it). */
const DRAWN: Tool[] = ["pen", "pencil", "highlighter", "line", "arrow", "rect", "circle", "triangle"];
/** Written by hand, stroke by stroke (read for handwritten numbers, emails and usernames). */
const HANDWRITING: Tool[] = ["pen", "pencil", "highlighter", "line"];
interface Pt { x: number; y: number }
interface Stroke {
  id: string;
  tool: Tool | "image";
  color?: string;
  size?: number;
  /** Points as fractions of the board, so a drawing lands in the same place on every screen. */
  pts?: Pt[];
  text?: string;
  url?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** Aspect ratio of an image, so it keeps its shape when the board changes size. */
  sar?: number;
  /** The board page it's on (0, the first, when missing). */
  page?: number;
}
/** A drawing small enough to send in one message: a very long line keeps its shape with fewer, rounded points. */
function slim(s: Stroke): Stroke {
  if (!s.pts || s.pts.length < 400) return s;
  const round = (n: number) => Math.round(n * 10_000) / 10_000;
  const step = Math.ceil(s.pts.length / 1200);
  const last = s.pts.length - 1;
  const pts = s.pts.filter((_, i) => i % step === 0 || i === last).map((p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, typeof v === "number" ? round(v) : v])) as unknown as Pt);
  return { ...s, pts };
}
/** A picture as small as needed to send (the server takes about 4 MB): PNG when that fits, else JPEG. */
function sendable(c: HTMLCanvasElement): string {
  const png = c.toDataURL("image/png");
  if (png.length < 3_500_000) return png;
  const flat = document.createElement("canvas");
  flat.width = c.width;
  flat.height = c.height;
  const ctx = flat.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(c, 0, 0);
  for (const q of [0.9, 0.75, 0.6]) {
    const jpg = flat.toDataURL("image/jpeg", q);
    if (jpg.length < 3_500_000) return jpg;
  }
  return flat.toDataURL("image/jpeg", 0.4);
}
interface Person { id: string; name: string; role?: string }
type Paper = "plain" | "grid" | "lines";
const PAPERS: { key: Paper; label: string }[] = [
  { key: "plain", label: "Plain" },
  { key: "grid", label: "Squared" },
  { key: "lines", label: "Lined" },
];
/** Board pages at most (a long PDF is cut to PDF_MAX_PAGES). */
const MAX_PAGES = 60;

const COLORS = ["#15140f", "#e5582f", "#2563eb", "#16a34a", "#d97706", "#7c3aed", "#db2777", "#ffffff"];
/** Highlighter colours (see-through on the board). */
const HL_COLORS = ["#facc15", "#4ade80", "#f472b6", "#60a5fa", "#fb923c"];
const SIZES = [2, 4, 8, 14, 22];
const HIGHLIGHT_ALPHA = 0.4;
/** How much larger than the whole sheet a screen can show it. */
const ZOOMS = [1, 1.5, 2, 3];
/** The host's board is saved this often (when it changed), and its pages are kept on the lesson page this often. */
const SAVE_EVERY = 15_000;
const KEEP_EVERY = 5 * 60_000;
/** Line widths for a size: the highlighter is broad, the pencil fine. */
const highlighterWidth = (size: number) => size * 2.5 + 8;
const pencilWidth = (size: number) => Math.max(1, size * 0.6);
/** How many remove messages one packet carries (well under the data channel's size limit). */
const REMOVE_CHUNK = 300;

/** A small random generator from a stroke's id: a pencil line has the same grain on every screen. */
function grain(id: string) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}
const MIN_IMAGE_PX = 32;
// A data packet tops out around 60 KB, and a busy board is far bigger: snapshots go in pieces.
const SNAP_CHUNK = 18_000;
const HISTORY_LIMIT = 60;
const MAX_POINTS = 6000;
// Pictures the server stored for a class come as signed links to its own file route (src/server/media.ts,
// signedDownload): "/api/storage/file?token=<base64url JSON {p, exp}>.<signature>".
const STORAGE_LINK = "/api/storage/file?token=";

/**
 * The private-files path a stored class picture's link points at ("classroom/<booking>/…"), or null for any
 * other link. Only the server can check the signature; a forged link here just doesn't load.
 */
function classroomPathOf(url: string): string | null {
  if (!url.startsWith(STORAGE_LINK) || url.length > 2000) return null;
  try {
    const body = decodeURIComponent(url.slice(STORAGE_LINK.length).split("&")[0]).split(".")[0];
    const json = atob(body.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(body.length / 4) * 4, "="));
    const p = (JSON.parse(json) as { p?: unknown }).p;
    return typeof p === "string" && p.startsWith("classroom/") && !p.includes("..") ? p : null;
  } catch {
    return null;
  }
}

const HANDLES = [
  { k: "nw", fx: 0, fy: 0, cursor: "nwse-resize" },
  { k: "n", fx: 0.5, fy: 0, cursor: "ns-resize" },
  { k: "ne", fx: 1, fy: 0, cursor: "nesw-resize" },
  { k: "e", fx: 1, fy: 0.5, cursor: "ew-resize" },
  { k: "se", fx: 1, fy: 1, cursor: "nwse-resize" },
  { k: "s", fx: 0.5, fy: 1, cursor: "ns-resize" },
  { k: "sw", fx: 0, fy: 1, cursor: "nesw-resize" },
  { k: "w", fx: 0, fy: 0.5, cursor: "ew-resize" },
] as const;

const finite = (n: unknown, lo = -10, hi = 10): n is number => typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi;

/** Only well-formed strokes, images the server stored, and text without contact details are accepted. */
function cleanStroke(raw: unknown): Stroke | null {
  if (!raw || typeof raw !== "object") return null;
  const st = cleanStrokeBody(raw as Record<string, unknown>);
  if (!st) return null;
  const page = (raw as Record<string, unknown>).page;
  return typeof page === "number" && Number.isInteger(page) && page > 0 && page < MAX_PAGES ? { ...st, page } : st;
}

function cleanStrokeBody(s: Record<string, unknown>): Stroke | null {
  if (typeof s.id !== "string" || s.id.length > 160) return null;
  if (s.tool === "image") {
    if (typeof s.url !== "string" || !classroomPathOf(s.url)) return null;
    if (![s.x, s.y].every((v) => finite(v)) || ![s.w, s.h].every((v) => finite(v, 0, 10))) return null;
    return { id: s.id, tool: "image", url: s.url, x: s.x as number, y: s.y as number, w: s.w as number, h: s.h as number, sar: finite(s.sar, 0, 1000) ? s.sar : undefined };
  }
  const tools: Tool[] = [...DRAWN, "eraser", "text"];
  if (!tools.includes(s.tool as Tool)) return null;
  if (!Array.isArray(s.pts) || !s.pts.length || s.pts.length > MAX_POINTS) return null;
  const pts = (s.pts as unknown[]).map((p) => (p && typeof p === "object" && finite((p as Pt).x) && finite((p as Pt).y) ? { x: (p as Pt).x, y: (p as Pt).y } : null));
  if (pts.some((p) => !p)) return null;
  const color = typeof s.color === "string" && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : "#15140f";
  const size = finite(s.size, 1, 40) ? s.size : 4;
  if (s.tool === "text") {
    const text = typeof s.text === "string" ? s.text.slice(0, 300) : "";
    if (!text || scanContact(text, "chat").found) return null;
    return { id: s.id, tool: "text", color, size, pts: pts as Pt[], text };
  }
  return { id: s.id, tool: s.tool as Tool, color, size, pts: pts as Pt[] };
}

/** Where an image sits on the canvas, in pixels (keeps its shape inside the box it was given). */
function imageRect(st: Stroke, cw: number, ch: number) {
  const x = (st.x ?? 0) * cw;
  const y = (st.y ?? 0) * ch;
  const bw = (st.w ?? 1) * cw;
  const bh = (st.h ?? 1) * ch;
  if (!(st.sar && st.sar > 0)) return { x, y, w: bw, h: bh };
  const w = Math.min(bw, bh * st.sar);
  return { x, y, w, h: w / st.sar };
}

/** Stroke ids are "<identity>-<time>-<n>": a receiver can check ownership without trusting the sender. */
const strokeOwnedBy = (st: Stroke | undefined, identity: string | undefined) => !!st && !!identity && st.id.startsWith(`${identity}-`);
const senderIsHost = (p: Participant | undefined) => !!readMeta(p?.metadata)?.isHost;
const pageOf = (st: Stroke) => st.page ?? 0;

/** Whether a block that lasts until `until` (ms) is still on. */
const stillBlocked = (until: number) => until > Date.now();

/**
 * A mobile number typed a digit or two at a time into separate text boxes ("9", "0", "1" … dotted round the
 * board). `texts` are one person's text boxes on a page in the order they were added, the new one last. Short
 * boxes are read back from the newest and their digits joined; boxes without digits ("a", "-") don't break the
 * run, a longer line of writing does. Returns the boxes that make the number (indexes into `texts`) and its
 * digits, or null. Only a 10-digit mobile number ending with the new box counts, so maths stays free.
 */
function numberAcrossTexts(texts: string[]): { digits: string; parts: number[] } | null {
  let digits = "";
  const parts: number[] = [];
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = texts[i].trim();
    const d = t.replace(/\D/g, "");
    if (!d) continue;
    if (t.replace(/\s/g, "").length > 6) break;
    digits = d + digits;
    parts.unshift(i);
    // Ends with the new box's digits, since the run is read back from it.
    if (parts.length >= 2 && /[6-9]\d{9}$/.test(digits)) return { digits: digits.slice(-10), parts };
    if (digits.length >= 14) break;
  }
  return null;
}

/** The paper under the drawings (drawn on the canvas, so it's in shared copies and recordings too). */
function drawPaper(ctx: CanvasRenderingContext2D, paper: Paper) {
  if (paper === "plain") return;
  const { width: w, height: h } = ctx.canvas;
  const step = w / 40;
  ctx.save();
  ctx.strokeStyle = paper === "grid" ? "#dfe6ee" : "#d5dfea";
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (paper === "grid") {
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
    }
  }
  for (let y = step; y < h; y += step) {
    ctx.moveTo(0, y + 0.5);
    ctx.lineTo(w, y + 0.5);
  }
  ctx.stroke();
  ctx.restore();
}

async function postJson<T = Record<string, unknown>>(url: string, body: unknown): Promise<{ ok: boolean; error?: string } & Partial<T>> {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & Partial<T>;
    return { ...data, ok: res.ok && data.ok !== false, error: data.error ?? (res.ok ? undefined : "Something went wrong. Please try again.") };
  } catch {
    return { ok: false, error: "You seem to be offline. Please try again." } as { ok: boolean; error?: string } & Partial<T>;
  }
}

function ToolBtn({ t, label, icon: Icon, tool, setTool }: { t: Tool; label: string; icon: React.ComponentType<{ className?: string }>; tool: Tool; setTool: (t: Tool) => void }) {
  return (
    <button
      type="button"
      onClick={() => setTool(t)}
      title={label}
      aria-label={label}
      aria-pressed={tool === t}
      className={cn("grid size-8 place-items-center transition-colors", tool === t ? "bg-brand text-on-brand" : "text-ink hover:bg-sunken")}
    >
      <Icon className="size-4" />
    </button>
  );
}

export function MeetingWhiteboard({
  isHost,
  bookingId,
  title,
  participants,
  onCanDrawChange,
  onCaught,
  onHostDrew,
  checkDrawings = true,
  serverFirst = false,
  keepRef,
}: {
  isHost: boolean;
  bookingId: string;
  title: string;
  /** Everyone else in the room (identity + name). */
  participants: Person[];
  onCanDrawChange?: (canDraw: boolean) => void;
  /** The server found contact details in this person's drawing (the class warning is shown from it). */
  onCaught?: (res: SafetyResult) => void;
  /** The host put something on the board (or it already had something when this person joined). */
  onHostDrew?: () => void;
  /** Read this person's drawings for contact details (Admin → Chat safety → Settings: pictures). */
  checkDrawings?: boolean;
  /** Wait for the server's reading before others see a line (Admin → Chat safety → AI reading). Otherwise lines go out once
   *  the on-device check passes and the server's reading takes them back off everyone's board if it finds contact details. */
  serverFirst?: boolean;
  /** Gets the function that saves the board and keeps its pages on the lesson page (called when the host leaves). */
  keepRef?: React.RefObject<(() => Promise<void>) | null>;
}) {
  const room = useRoomContext();
  const canvasRef = React.useRef<HTMLCanvasElement>(null);
  const drawing = React.useRef(false);
  const strokesRef = React.useRef<Stroke[]>([]);
  const currentRef = React.useRef<Stroke | null>(null);

  const [tool, setTool] = React.useState<Tool>("pen");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selectedIdRef = React.useRef<string | null>(null);
  const [selBox, setSelBox] = React.useState<{ left: number; top: number; width: number; height: number; cw: number; ch: number } | null>(null);
  const [dragActive, setDragActive] = React.useState(false);
  const dragRef = React.useRef<{ mode: string; id: string; rect: { x: number; y: number; w: number; h: number }; saved: boolean; ar: number; startX: number; startY: number } | null>(null);
  const lastGeomSend = React.useRef(0);
  const undoStack = React.useRef<Stroke[][]>([]);
  const redoStack = React.useRef<Stroke[][]>([]);
  const snapSeq = React.useRef(0);
  const snapBufs = React.useRef(new Map<string, { seq: number; parts: number; got: string[] }>());
  // True until the board arrives or this client changes it: a host who refreshed holds an empty board,
  // and must not announce it as the lesson (that would wipe everyone's).
  const awaitingSyncRef = React.useRef(true);
  // The people in the class had the board (a saved copy isn't needed).
  const fromRoomRef = React.useRef(false);
  // The saved copy was looked at: from then on this host's board may be saved over it.
  const loadedRef = React.useRef(false);
  const [histDepth, setHistDepth] = React.useState({ undo: 0, redo: 0 });
  const [inkColor, setInkColor] = React.useState(COLORS[0]);
  const [hlColor, setHlColor] = React.useState(HL_COLORS[0]);
  const color = tool === "highlighter" ? hlColor : inkColor;
  const setColor = tool === "highlighter" ? setHlColor : setInkColor;
  const [size, setSize] = React.useState(4);
  const [lastShape, setLastShape] = React.useState<ShapeTool>("rect");
  const [shapesOpen, setShapesOpen] = React.useState(false);
  const [saveOpen, setSaveOpen] = React.useState(false);
  /** On a phone the colours, sizes and the rest open with one button, so the board keeps the screen. */
  const [moreTools, setMoreTools] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  // Strokes this person has sent to everyone (a stroke brought back by undo/redo that was never checked is checked first).
  const sentRef = React.useRef(new Set<string>());
  const [textInput, setTextInput] = React.useState("");
  const [textPos, setTextPos] = React.useState<Pt | null>(null);
  const [textError, setTextError] = React.useState<string | null>(null);
  const [shareOpen, setShareOpen] = React.useState(false);
  const [shareTitle, setShareTitle] = React.useState("");
  const [sharing, setSharing] = React.useState(false);
  const [shareMsg, setShareMsg] = React.useState("");
  const [editors, setEditors] = React.useState<string[]>([]);
  const editorsRef = React.useRef<string[]>([]);
  const strokeSeq = React.useRef(0);
  const imgCache = React.useRef(new Map<string, HTMLImageElement | null | false>());
  const [pasting, setPasting] = React.useState(false);
  const [pasteMsg, setPasteMsg] = React.useState("");
  const [snipping, setSnipping] = React.useState(false);
  const [snipPanel, setSnipPanel] = React.useState(false);
  const [autoClip, setAutoClip] = React.useState(false);
  const lastClipRef = React.useRef("");
  const [pushCode, setPushCode] = React.useState("");
  const [helperCmd, setHelperCmd] = React.useState("");
  const [pushBusy, setPushBusy] = React.useState(false);
  const [pushCount, setPushCount] = React.useState(0);
  const [copied, setCopied] = React.useState(false);
  const redrawRef = React.useRef<() => void>(() => {});
  // This person's drawings still being checked: on their own screen only (see "Check before showing").
  const heldRef = React.useRef(new Set<string>());
  const [holding, setHolding] = React.useState(false);
  // A long handwritten number that may be maths: held until the writer says what it is.
  const [maybe, setMaybe] = React.useState<{ ids: string[]; digits: string } | null>(null);
  const maybeRef = React.useRef<{ ids: string[]; digits: string } | null>(null);

  // Pages and paper: the host's choice, for everyone.
  const [page, setPageState] = React.useState(0);
  const [pages, setPagesState] = React.useState(1);
  const [paper, setPaperState] = React.useState<Paper>("plain");
  const pageRef = React.useRef(0);
  const pagesRef = React.useRef(1);
  const paperRef = React.useRef<Paper>("plain");
  const [paperOpen, setPaperOpen] = React.useState(false);
  const [pdfBusy, setPdfBusy] = React.useState(false);

  const myId = room.localParticipant.identity;
  // A guest isn't signed in: they draw (when allowed) but can't add pictures or save to the lesson page.
  const guest = myId.startsWith("guest-");
  // The host: a booked student (or parent) may draw from the start unless the host set them to view only; a guest
  // only once the host allows it. Everyone else: whoever the host's last message says.
  const [viewOnly, setViewOnly] = React.useState<string[]>([]);
  const granted = React.useMemo(() => {
    if (!isHost) return editors;
    const booked = participants.filter((p) => (p.role === "Student" || p.role === "Parent") && !p.id.startsWith("guest-") && !viewOnly.includes(p.id)).map((p) => p.id);
    return [...new Set([...editors, ...booked])];
  }, [isHost, editors, participants, viewOnly]);
  const canDraw = isHost || granted.includes(myId);
  React.useEffect(() => {
    editorsRef.current = granted;
  }, [granted]);
  React.useEffect(() => {
    onCanDrawChange?.(canDraw);
  }, [canDraw, onCanDrawChange]);
  const onCaughtRef = React.useRef(onCaught);
  React.useEffect(() => {
    onCaughtRef.current = onCaught;
  }, [onCaught]);
  const serverFirstRef = React.useRef(serverFirst);
  React.useEffect(() => {
    serverFirstRef.current = serverFirst;
  }, [serverFirst]);

  const nextStrokeId = () => `${room.localParticipant.identity || "me"}-${Date.now()}-${++strokeSeq.current}`;
  const flash = (msg: string, ms = 2500) => {
    setPasteMsg(msg);
    window.setTimeout(() => setPasteMsg(""), ms);
  };

  /* ── drawing ─────────────────────────────────────────────────────────── */

  const imgTries = React.useRef(new Map<string, number>());
  const drawStroke = React.useCallback((ctx: CanvasRenderingContext2D, s: Stroke) => {
    const cw = ctx.canvas.width;
    const ch = ctx.canvas.height;
    // Sizes are for a sheet BOARD_W wide: lines and letters keep their size next to the worksheet on every screen.
    const k = cw / BOARD_W;
    if (s.tool === "image" && s.url) {
      const cached = imgCache.current.get(s.url);
      if (cached === undefined) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        imgCache.current.set(s.url, null); // pending: a redraw storm can't queue a hundred loads
        img.onload = () => {
          imgCache.current.set(s.url!, img);
          redrawRef.current();
        };
        img.onerror = () => {
          // A picture that didn't load (a slow connection) is tried three more times.
          imgCache.current.set(s.url!, false);
          const tries = (imgTries.current.get(s.url!) ?? 0) + 1;
          imgTries.current.set(s.url!, tries);
          if (tries > 3) return;
          window.setTimeout(() => {
            imgCache.current.delete(s.url!);
            redrawRef.current();
          }, 2000 * tries);
        };
        img.src = s.url;
        return;
      }
      if (!cached) return;
      const r = imageRect(s, cw, ch);
      ctx.drawImage(cached, r.x, r.y, r.w, r.h);
      return;
    }
    const pts = (s.pts ?? []).map((p) => ({ x: p.x * cw, y: p.y * ch }));
    if (!pts.length) return;
    const size = s.size ?? 4;
    const path = (list: Pt[]) => {
      ctx.beginPath();
      list.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.stroke();
    };
    ctx.save();
    ctx.strokeStyle = s.color ?? "#15140f";
    ctx.fillStyle = s.color ?? "#15140f";
    ctx.lineWidth = size * k;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    if (s.tool === "eraser") {
      // On the ink layer: rubs out ink, and the paper and pictures under it show again.
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "#000000";
      path(pts);
    } else if (s.tool === "highlighter") {
      // See-through, so writing under it stays readable; darker where it crosses ink.
      ctx.globalCompositeOperation = "multiply";
      ctx.globalAlpha = HIGHLIGHT_ALPHA;
      ctx.lineWidth = highlighterWidth(size) * k;
      ctx.lineCap = "butt";
      path(pts);
    } else if (s.tool === "pencil") {
      // A fine line with a light, uneven second pass: graphite rather than ink.
      const w = pencilWidth(size) * k;
      const rnd = grain(s.id || "pencil");
      ctx.lineWidth = w;
      ctx.globalAlpha = 0.78;
      path(pts);
      ctx.globalAlpha = 0.32;
      ctx.lineWidth = w * 0.6;
      path(pts.map((p) => ({ x: p.x + (rnd() - 0.5) * w * 1.6, y: p.y + (rnd() - 0.5) * w * 1.6 })));
    } else if (s.tool === "text") {
      ctx.font = `${size * 4 * k}px ui-sans-serif, system-ui, sans-serif`;
      ctx.fillText(s.text ?? "", p0.x, p0.y);
    } else if ((s.tool === "line" || s.tool === "arrow") && pts.length >= 2) {
      path([p0, p1]);
      if (s.tool === "arrow") {
        const head = Math.max(10, size * 3.5) * k;
        const a = Math.atan2(p1.y - p0.y, p1.x - p0.x);
        path([
          { x: p1.x - head * Math.cos(a - 0.45), y: p1.y - head * Math.sin(a - 0.45) },
          p1,
          { x: p1.x - head * Math.cos(a + 0.45), y: p1.y - head * Math.sin(a + 0.45) },
        ]);
      }
    } else if (s.tool === "rect" && pts.length >= 2) {
      ctx.strokeRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
    } else if (s.tool === "circle" && pts.length >= 2) {
      ctx.beginPath();
      ctx.ellipse(p0.x + (p1.x - p0.x) / 2, p0.y + (p1.y - p0.y) / 2, Math.abs(p1.x - p0.x) / 2, Math.abs(p1.y - p0.y) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (s.tool === "triangle" && pts.length >= 2) {
      const top = Math.min(p0.y, p1.y);
      const base = Math.max(p0.y, p1.y);
      ctx.beginPath();
      ctx.moveTo((p0.x + p1.x) / 2, top);
      ctx.lineTo(Math.max(p0.x, p1.x), base);
      ctx.lineTo(Math.min(p0.x, p1.x), base);
      ctx.closePath();
      ctx.stroke();
    } else {
      path(pts);
    }
    ctx.restore();
  }, []);

  /**
   * Paints one page onto `ctx`: the paper, then the pictures (in their order), then the ink from its own layer
   * (`layer`, resized to match), so the eraser takes out ink only. `background` fills under it all (saved copies).
   */
  const paintPage = React.useCallback(
    (ctx: CanvasRenderingContext2D, layer: HTMLCanvasElement, list: Stroke[], pageNo: number, paperKind: Paper, extra?: Stroke | null, background?: string) => {
      const { width: w, height: h } = ctx.canvas;
      ctx.clearRect(0, 0, w, h);
      if (background) {
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, w, h);
      }
      drawPaper(ctx, paperKind);
      if (layer.width !== w || layer.height !== h) {
        layer.width = w;
        layer.height = h;
      }
      const ink = layer.getContext("2d");
      if (!ink) return;
      ink.clearRect(0, 0, w, h);
      for (const s of list) {
        if (pageOf(s) !== pageNo) continue;
        drawStroke(s.tool === "image" ? ctx : ink, s);
      }
      if (extra) drawStroke(ink, extra);
      ctx.drawImage(layer, 0, 0);
    },
    [drawStroke],
  );
  const inkLayerRef = React.useRef<HTMLCanvasElement | null>(null);

  const redraw = React.useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    inkLayerRef.current ??= document.createElement("canvas");
    paintPage(ctx, inkLayerRef.current, strokesRef.current, pageRef.current, paperRef.current, currentRef.current);
  }, [paintPage]);

  /** Shows a page / page count / paper here (no message: see sendMeta). */
  const applyMeta = React.useCallback(
    (meta: { page?: unknown; pages?: unknown; paper?: unknown }) => {
      const n = typeof meta.pages === "number" && Number.isInteger(meta.pages) ? Math.min(MAX_PAGES, Math.max(1, meta.pages)) : pagesRef.current;
      const at = typeof meta.page === "number" && Number.isInteger(meta.page) ? Math.min(n - 1, Math.max(0, meta.page)) : Math.min(pageRef.current, n - 1);
      const pap = meta.paper === "grid" || meta.paper === "lines" || meta.paper === "plain" ? meta.paper : paperRef.current;
      pagesRef.current = n;
      pageRef.current = at;
      paperRef.current = pap;
      setPagesState(n);
      setPageState(at);
      setPaperState(pap);
      currentRef.current = null;
      redraw();
    },
    [redraw],
  );
  const metaNow = () => ({ page: pageRef.current, pages: pagesRef.current, paper: paperRef.current });
  React.useEffect(() => {
    redrawRef.current = redraw;
  }, [redraw]);

  const refreshSel = React.useCallback((id?: string | null) => {
    const want = id === undefined ? selectedIdRef.current : id;
    const canvas = canvasRef.current;
    const st = want ? strokesRef.current.find((x) => x.id === want) : null;
    if (!st || !canvas || st.tool !== "image") {
      setSelBox(null);
      return;
    }
    const r = imageRect(st, canvas.width, canvas.height);
    setSelBox({ left: r.x, top: r.y, width: r.w, height: r.h, cw: canvas.width, ch: canvas.height });
  }, []);

  const selectImage = React.useCallback(
    (id: string | null) => {
      selectedIdRef.current = id;
      setSelectedId(id);
      refreshSel(id);
    },
    [refreshSel],
  );

  const pushHistory = React.useCallback(() => {
    awaitingSyncRef.current = false;
    undoStack.current.push(strokesRef.current.slice());
    if (undoStack.current.length > HISTORY_LIMIT) undoStack.current.shift();
    redoStack.current = [];
    setHistDepth({ undo: undoStack.current.length, redo: 0 });
  }, []);

  /** Someone else's change lands in the saved states too, so undo never deletes their work. */
  const rebaseHistory = React.useCallback((fn: (list: Stroke[]) => Stroke[]) => {
    undoStack.current = undoStack.current.map(fn);
    redoStack.current = redoStack.current.map(fn);
  }, []);

  const resetHistory = React.useCallback(() => {
    undoStack.current = [];
    redoStack.current = [];
    snapBufs.current = new Map();
    setHistDepth({ undo: 0, redo: 0 });
  }, []);

  /* ── sending ─────────────────────────────────────────────────────────── */

  // Everything this board sends goes out in order through this queue. If the connection drops for a moment
  // ("could not establish Publisher connection"), what couldn't be sent waits here and goes out once the
  // connection is back, instead of being lost. (Drawings in it were already checked before being sent.)
  const unsent = React.useRef<Uint8Array<ArrayBuffer>[]>([]);
  const flushing = React.useRef(false);
  const headTries = React.useRef(0);
  const flush = React.useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true;
    try {
      while (unsent.current.length && room.state === ConnectionState.Connected) {
        try {
          await room.localParticipant.publishData(unsent.current[0], { reliable: true });
          unsent.current.shift();
          headTries.current = 0;
        } catch (e) {
          // A message that can never go (too large), or one that kept failing for 5 minutes, is skipped so it
          // can't hold up everything after it; anything else is tried again in 2 s.
          const never = e instanceof TypeError || /too large/i.test(String((e as Error)?.message ?? e));
          if (never || ++headTries.current >= 150) {
            console.warn("[whiteboard] a message couldn't be sent and was skipped", e);
            unsent.current.shift();
            headTries.current = 0;
            continue;
          }
          console.warn("[whiteboard] send failed, trying again shortly", e);
          break;
        }
      }
    } finally {
      flushing.current = false;
    }
  }, [room]);
  React.useEffect(() => {
    const retry = window.setInterval(() => void flush(), 2000);
    const now = () => void flush();
    room.on(RoomEvent.Connected, now).on(RoomEvent.Reconnected, now);
    return () => {
      window.clearInterval(retry);
      room.off(RoomEvent.Connected, now).off(RoomEvent.Reconnected, now);
    };
  }, [room, flush]);

  const send = React.useCallback(
    (msg: Record<string, unknown>) => {
      // Before the room has connected a sync request is pointless: the board asks again once it has.
      if (msg.type === TOPIC.sync && room.state !== ConnectionState.Connected) return;
      try {
        const enc = new TextEncoder().encode(JSON.stringify(msg));
        if (enc.length >= 60_000) return void console.warn("[whiteboard] message too large to send:", enc.length);
        unsent.current.push(enc);
        if (unsent.current.length > 500) unsent.current.splice(0, unsent.current.length - 500);
        void flush();
      } catch (e) {
        console.warn("[whiteboard] send failed", e);
      }
    },
    [room, flush],
  );

  const broadcastStroke = React.useCallback(
    (stroke: Stroke) => {
      sentRef.current.add(stroke.id);
      send({ type: TOPIC.stroke, stroke: slim(stroke) });
    },
    [send],
  );
  /** Takes strokes off everyone's board (each receiver checks the sender may: the host, or the strokes' owner). */
  const sendRemoves = React.useCallback(
    (ids: string[]) => {
      for (let i = 0; i < ids.length; i += REMOVE_CHUNK) send({ type: TOPIC.remove, ids: ids.slice(i, i + REMOVE_CHUNK) });
    },
    [send],
  );

  const sendSnapshot = React.useCallback(() => {
    // Drawings still being checked stay on this screen only.
    const shown = strokesRef.current.filter((s) => !heldRef.current.has(s.id));
    const json = JSON.stringify(shown);
    const meta = { page: pageRef.current, pages: pagesRef.current, paper: paperRef.current };
    if (json.length <= SNAP_CHUNK) {
      send({ type: TOPIC.board, strokes: shown, meta });
      return;
    }
    const seq = ++snapSeq.current;
    const parts = Math.ceil(json.length / SNAP_CHUNK);
    for (let i = 0; i < parts; i++) send({ type: TOPIC.board, seq, part: i, parts, chunk: json.slice(i * SNAP_CHUNK, (i + 1) * SNAP_CHUNK), meta });
  }, [send]);

  const broadcastSnapshot = React.useCallback(() => {
    if (isHost) sendSnapshot();
  }, [isHost, sendSnapshot]);

  const onHostDrewRef = React.useRef(onHostDrew);
  React.useEffect(() => {
    onHostDrewRef.current = onHostDrew;
  }, [onHostDrew]);

  /* ── receiving ───────────────────────────────────────────────────────── */

  React.useEffect(() => {
    const mayDraw = (p: Participant | undefined, fromHost: boolean) => fromHost || (!!p?.identity && editorsRef.current.includes(p.identity));
    const handler = (payload: Uint8Array, participant?: Participant) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
      } catch {
        return;
      }
      const fromHost = senderIsHost(participant);
      switch (msg.type) {
        case TOPIC.grant:
          if (!fromHost) return;
          setEditors(Array.isArray(msg.ids) ? (msg.ids as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 50) : []);
          return;
        case TOPIC.board: {
          const recovering = isHost && awaitingSyncRef.current;
          if (!fromHost && !recovering) return;
          let list: unknown = null;
          if (Array.isArray(msg.strokes)) list = msg.strokes;
          else if (typeof msg.parts === "number" && msg.parts > 0 && msg.parts < 2000) {
            const who = participant?.identity ?? "";
            let buf = snapBufs.current.get(who);
            if (!buf || buf.seq !== msg.seq) {
              buf = { seq: Number(msg.seq), parts: msg.parts, got: [] };
              snapBufs.current.set(who, buf);
            }
            buf.got[Number(msg.part)] = String(msg.chunk ?? "");
            if (buf.got.filter((c) => typeof c === "string").length < buf.parts) return;
            snapBufs.current.delete(who);
            try {
              list = JSON.parse(buf.got.join(""));
            } catch {
              return;
            }
          }
          if (!Array.isArray(list)) return;
          const clean = list.map(cleanStroke).filter((s): s is Stroke => !!s);
          if (!fromHost && clean.length === 0) return;
          awaitingSyncRef.current = false;
          fromRoomRef.current = true;
          if (msg.meta && typeof msg.meta === "object") applyMeta(msg.meta as Record<string, unknown>);
          // This person's drawings still being checked aren't in anyone else's board yet: keep them.
          strokesRef.current = [...clean, ...strokesRef.current.filter((s) => heldRef.current.has(s.id) && !clean.some((c) => c.id === s.id))];
          resetHistory();
          redraw();
          if (fromHost && clean.length) onHostDrewRef.current?.();
          if (!strokesRef.current.some((x) => x.id === selectedIdRef.current)) selectImage(null);
          else refreshSel();
          // Handed back by a student after the host refreshed: make it official for everyone.
          if (!fromHost) broadcastSnapshot();
          return;
        }
        case TOPIC.clear:
          if (!fromHost) return;
          awaitingSyncRef.current = false;
          // One page (newer boards), or all of it.
          strokesRef.current = typeof msg.page === "number" ? strokesRef.current.filter((x) => pageOf(x) !== msg.page) : [];
          heldRef.current.clear();
          setHolding(false);
          maybeRef.current = null;
          setMaybe(null);
          resetHistory();
          selectImage(null);
          redraw();
          return;
        case TOPIC.update: {
          const up = msg.stroke as Record<string, unknown> | undefined;
          if (!up || typeof up.id !== "string") return;
          const idx = strokesRef.current.findIndex((x) => x.id === up.id);
          if (idx < 0 || !mayDraw(participant, fromHost)) return;
          if (!fromHost && !strokeOwnedBy(strokesRef.current[idx], participant?.identity)) return;
          if (![up.x, up.y].every((v) => finite(v)) || ![up.w, up.h].every((v) => finite(v, 0, 10))) return;
          const geom = { x: up.x as number, y: up.y as number, w: up.w as number, h: up.h as number, sar: finite(up.sar, 0, 1000) ? (up.sar as number) : undefined };
          strokesRef.current[idx] = { ...strokesRef.current[idx], ...geom };
          if (msg.final) rebaseHistory((list) => list.map((x) => (x.id === up.id ? { ...x, ...geom } : x)));
          redraw();
          if (up.id === selectedIdRef.current) refreshSel();
          return;
        }
        case TOPIC.remove: {
          // One stroke (`id`), or several at once (`ids`: undo, "Clear mine").
          const asked = Array.isArray(msg.ids) ? (msg.ids as unknown[]).filter((x): x is string => typeof x === "string").slice(0, REMOVE_CHUNK) : typeof msg.id === "string" ? [msg.id] : [];
          if (!asked.length || !mayDraw(participant, fromHost)) return;
          // Anyone but the host takes off only their own strokes.
          const drop = new Set(asked.filter((id) => {
            const victim = strokesRef.current.find((x) => x.id === id);
            return !!victim && (fromHost || strokeOwnedBy(victim, participant?.identity));
          }));
          if (!drop.size) return;
          strokesRef.current = strokesRef.current.filter((x) => !drop.has(x.id));
          rebaseHistory((list) => list.filter((x) => !drop.has(x.id)));
          if (selectedIdRef.current && drop.has(selectedIdRef.current)) selectImage(null);
          redraw();
          return;
        }
        case TOPIC.stroke: {
          const st = cleanStroke(msg.stroke);
          if (!st || !mayDraw(participant, fromHost)) return;
          // A student's picture must be one the server stored (after reading it) for this lesson, and theirs.
          if (st.tool === "image" && !fromHost && (!classroomPathOf(st.url ?? "")?.startsWith(`classroom/${bookingId}/`) || !strokeOwnedBy(st, participant?.identity))) return;
          if (strokesRef.current.some((x) => x.id === st.id)) return;
          strokesRef.current.push(st);
          rebaseHistory((list) => (list.some((x) => x.id === st.id) ? list : [...list, st]));
          redraw();
          if (fromHost) onHostDrewRef.current?.();
          return;
        }
        case TOPIC.page:
          // Whoever can draw turns the pages (and adds them: a student's PDF); the paper is the host's choice.
          if (!mayDraw(participant, fromHost)) return;
          applyMeta(fromHost ? msg : { page: msg.page, pages: msg.pages });
          if (selectedIdRef.current) selectImage(null);
          return;
        case TOPIC.sync:
          if (isHost) {
            if (strokesRef.current.length || !awaitingSyncRef.current) broadcastSnapshot();
            if (editorsRef.current.length) send({ type: TOPIC.grant, ids: editorsRef.current });
          } else if (fromHost && strokesRef.current.length) {
            sendSnapshot();
          }
          return;
        default:
      }
    };
    room.on(RoomEvent.DataReceived, handler);
    return () => {
      room.off(RoomEvent.DataReceived, handler);
    };
  }, [room, redraw, isHost, bookingId, broadcastSnapshot, sendSnapshot, send, rebaseHistory, resetHistory, refreshSel, selectImage, applyMeta]);

  // Ask for the current board once connected (the host too: after a refresh the room has it), and again after
  // a reconnect. The board is set up while the room is still connecting, and a request sent then is lost.
  React.useEffect(() => {
    let t: number | undefined;
    const ask = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => send({ type: TOPIC.sync }), 400);
    };
    if (room.state === ConnectionState.Connected) ask();
    room.on(RoomEvent.Connected, ask);
    room.on(RoomEvent.Reconnected, ask);
    return () => {
      window.clearTimeout(t);
      room.off(RoomEvent.Connected, ask);
      room.off(RoomEvent.Reconnected, ask);
    };
  }, [room, send]);

  // Check before showing: this person's new drawings stay on their own screen until they're read for contact
  // details: handwritten phone numbers in this browser (nothing leaves the computer), printed text, QR codes
  // and (when switched on) AI reading on the server. Clean drawings then go to everyone, in order, within
  // a second or so of the pen stopping (the server reads only the part near the new lines, while this browser
  // reads the handwriting); drawings with contact details never leave this screen. If the server can't answer
  // in time the lesson goes on (the drawing is shown). Typed text and pictures are checked when added.
  // Guests' drawings too (their checks carry their claim: guestPass.ts).
  const gate = !!checkDrawings;
  const checkTimer = React.useRef<number | undefined>(undefined);
  const checkingRef = React.useRef(false);
  const heldSince = React.useRef(0);
  const lastPenUp = React.useRef(0);
  // After repeated catches on the whiteboard, this person's drawings aren't shown until then (the server decides).
  const boardBlockedUntil = React.useRef(0);
  const runCheckRef = React.useRef<() => Promise<void>>(async () => {});
  const checkLater = React.useCallback((ms: number) => {
    window.clearTimeout(checkTimer.current);
    checkTimer.current = window.setTimeout(() => void runCheckRef.current(), ms);
  }, []);

  /**
   * A picture of some of this person's strokes for the server's check: solid black on white (a pencil's grain or a
   * highlighter's see-through ink would read faintly), cut to just round them. "" when there's nothing to show.
   */
  const boardPicture = React.useCallback(
    (list: Stroke[]): string => {
      const pts = list.flatMap((s) => s.pts ?? []);
      if (!pts.length) return "";
      const c = document.createElement("canvas");
      c.width = BOARD_W;
      c.height = BOARD_H;
      const ctx = c.getContext("2d");
      if (!ctx) return "";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, c.width, c.height);
      for (const s of list) drawStroke(ctx, { ...s, tool: s.tool === "pencil" || s.tool === "highlighter" ? "pen" : s.tool, color: "#000000", size: Math.max(3, s.size ?? 4) });
      // The strokes' area with a margin (the line's own width and some white round it); never tiny.
      const pad = 48;
      const xs = pts.map((p) => p.x * BOARD_W), ys = pts.map((p) => p.y * BOARD_H);
      let x0 = Math.max(0, Math.floor(Math.min(...xs) - pad)), y0 = Math.max(0, Math.floor(Math.min(...ys) - pad));
      let x1 = Math.min(BOARD_W, Math.ceil(Math.max(...xs) + pad)), y1 = Math.min(BOARD_H, Math.ceil(Math.max(...ys) + pad));
      if (x1 - x0 < 160) [x0, x1] = [Math.max(0, x0 - 80), Math.min(BOARD_W, x1 + 80)];
      if (y1 - y0 < 120) [y0, y1] = [Math.max(0, y0 - 60), Math.min(BOARD_H, y1 + 60)];
      const out = document.createElement("canvas");
      out.width = x1 - x0;
      out.height = y1 - y0;
      out.getContext("2d")?.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
      return out.toDataURL("image/png");
    },
    [drawStroke],
  );

  const runCheck = React.useCallback(async () => {
    window.clearTimeout(checkTimer.current);
    if (checkingRef.current || maybeRef.current) return;
    if (drawing.current) {
      checkLater(400);
      return;
    }
    for (const id of [...heldRef.current]) if (!strokesRef.current.some((s) => s.id === id)) heldRef.current.delete(id);
    const batch = new Set(heldRef.current);
    if (!batch.size) {
      setHolding(false);
      return;
    }
    checkingRef.current = true;
    let waitMore = 0;
    try {
      const mine = strokesRef.current.filter((s) => s.id.startsWith(`${myId}-`) && DRAWN.includes(s.tool as Tool));
      const ink = (list: Stroke[]) => list.filter((s) => HANDWRITING.includes(s.tool as Tool)).map((s) => ({ pts: s.pts ?? [] }));
      // Only the writing near the new strokes is read (a busy board stays quick to check).
      const near = nearNew(mine, (s) => batch.has(s.id), BOARD_W, BOARD_H);
      // The picture for the server: that same writing, cut out of the board (a small picture is read in a fraction
      // of the time) in solid black on white. It's sent straight away, while this browser reads the handwriting.
      const image = boardPicture(near.length ? near : mine.filter((s) => batch.has(s.id)));
      const serverCheck: Promise<SafetyResult | null> = image ? sendSafety(bookingId, { source: "board", image }, 5000) : Promise.resolve(null);
      // A handwritten phone number this drawing adds (one already on the board before doesn't count again).
      let local: string | null = null;
      let written: "email" | "social" | "link" | null = null;
      let unsure: string | null = null;
      let growing = false;
      try {
        const [after, before] = await Promise.all([
          handwrittenNumbers(ink(near), BOARD_W, BOARD_H, 5),
          handwrittenNumbers(ink(near.filter((s) => !batch.has(s.id))), BOARD_W, BOARD_H, 5),
        ]);
        const known = new Set(before.map((n) => n.digits));
        const fresh = after.filter((n) => !known.has(n.digits));
        local = fresh.find((n) => judge(n) === "phone")?.digits ?? null;
        unsure = local ? null : (fresh.find((n) => judge(n) === "maybe")?.digits ?? null);
        growing = !local && !unsure && fresh.length > 0;
        // Emails and usernames written by hand ("riley@gmail.com", "riley gmail", "whatsapp riley").
        if (!local) {
          const [cAfter, cBefore] = await Promise.all([
            handwrittenContacts(ink(near), BOARD_W, BOARD_H),
            handwrittenContacts(ink(near.filter((s) => !batch.has(s.id))), BOARD_W, BOARD_H),
          ]);
          const seen = new Set(cBefore.map((c) => c.text));
          const freshContacts = cAfter.filter((c) => !seen.has(c.text));
          const sure = freshContacts.find((c) => c.verdict === "contact");
          if (sure) {
            written = sure.kind;
            unsure = null;
            growing = false;
          } else {
            if (!unsure) unsure = freshContacts.find((c) => c.verdict === "maybe")?.text ?? null;
            // An app's or an email's name still being written ("snapch…", "riley@…"): wait for the pen to rest.
            if (!unsure && freshContacts.some((c) => c.verdict === "partial")) growing = true;
          }
        }
      } catch (e) {
        console.warn("[whiteboard] handwriting check", e);
      }
      // A new row of 5+ digits may be a phone number still being written: nothing is shown until the pen has
      // rested for 2.5 s (30 s at most: writing a number slowly with a mouse can take 15 s), so a number can't
      // leak out half-written.
      const rested = Date.now() - lastPenUp.current;
      if (growing && rested < 2500 && Date.now() - heldSince.current < 30_000) {
        waitMore = 2500 - rested;
        return;
      }
      heldSince.current = 0;
      // Ten or so digits that may be maths (counting, a list, a long answer): nobody else sees them until the
      // writer says what they are (unless the server read contact details on it: then it's removed below).
      if (unsure && !(await serverCheck)?.found) {
        maybeRef.current = { ids: [...batch], digits: unsure };
        setMaybe(maybeRef.current);
        return;
      }
      const removeBatch = (why: "caught" | "blocked" = "caught", shown = false) => {
        strokesRef.current = strokesRef.current.filter((s) => !batch.has(s.id));
        rebaseHistory((list) => list.filter((s) => !batch.has(s.id)));
        redraw();
        // Already on the others' boards: taken back off them too.
        if (shown) sendRemoves([...batch]);
        const until = new Date(boardBlockedUntil.current).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        const tail = shown ? "Your drawing was taken off everyone's board." : "Your drawing wasn't shown to anyone.";
        setPasteMsg(
          why === "blocked"
            ? `Drawing on the whiteboard is blocked for you until ${until}: personal information was written again. ${tail}`
            : `TutorLink Privacy Protection Alert! Personal information has been detected. Your content has been automatically hidden to protect your privacy. ${tail}`,
        );
        window.setTimeout(() => setPasteMsg(""), 8000);
      };
      const noteBlock = (res: SafetyResult | null) => {
        if (res?.blockedUntil) boardBlockedUntil.current = Date.parse(res.blockedUntil);
      };
      if (boardBlockedUntil.current > Date.now()) {
        // Blocked for now after repeated catches (the server decided): nothing drawn is shown.
        removeBatch("blocked");
      } else if (local || written) {
        // Read here as a phone number, an email or a username: removed at once; the server records it and
        // sends the class warning.
        removeBatch();
        const body = local ? { kinds: ["phone" as const], excerpt: local } : { kinds: [written!] };
        if (image)
          void sendSafety(bookingId, { source: "board", image, ...body }, 20_000).then((res) => {
            noteBlock(res);
            if (res?.found) onCaughtRef.current?.(res);
          });
      } else if (serverFirstRef.current) {
        // AI reading is on: the server's reading (printed text, QR codes, AI), sent above, comes first; if it can't
        // answer in 5 s the lesson goes on.
        const res = await serverCheck;
        noteBlock(res);
        if (res?.found) {
          removeBatch();
          onCaughtRef.current?.(res);
        } else if (res?.blockedUntil) {
          removeBatch("blocked");
        } else {
          for (const s of strokesRef.current) if (batch.has(s.id)) broadcastStroke(s);
        }
      } else {
        // Passed the check on this device: shown to everyone now, so the board keeps up with the pen. The server's
        // reading (printed text, QR codes), sent above, still finishes; if it finds contact details the drawing is
        // taken back off everyone's board and the catch counts as usual.
        for (const s of strokesRef.current) if (batch.has(s.id)) broadcastStroke(s);
        void serverCheck.then((res) => {
          noteBlock(res);
          if (res?.found) {
            removeBatch("caught", true);
            onCaughtRef.current?.(res);
          } else if (res?.blockedUntil) {
            removeBatch("blocked", true);
          }
        });
      }
      for (const id of batch) heldRef.current.delete(id);
    } finally {
      checkingRef.current = false;
      setHolding(heldRef.current.size > 0);
      if (heldRef.current.size && !maybeRef.current) checkLater(waitMore || 300);
    }
  }, [myId, bookingId, boardPicture, rebaseHistory, redraw, broadcastStroke, sendRemoves, checkLater]);

  /** "It's fine": the held drawing goes to everyone, and moderators get a note (what was read, masked). */
  const showMaybe = React.useCallback(() => {
    const m = maybeRef.current;
    if (!m) return;
    maybeRef.current = null;
    setMaybe(null);
    const ids = new Set(m.ids);
    for (const s of strokesRef.current) if (ids.has(s.id)) broadcastStroke(s);
    for (const id of ids) heldRef.current.delete(id);
    setHolding(heldRef.current.size > 0);
    void fetch("/api/classroom/board-maybe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: bookingId, digits: m.digits }) }).catch(() => {});
    if (heldRef.current.size) checkLater(300);
  }, [bookingId, broadcastStroke, checkLater]);

  /** "Remove it": the held drawing is deleted; nobody ever saw it. */
  const removeMaybe = React.useCallback(() => {
    const m = maybeRef.current;
    if (!m) return;
    maybeRef.current = null;
    setMaybe(null);
    const ids = new Set(m.ids);
    strokesRef.current = strokesRef.current.filter((s) => !ids.has(s.id));
    rebaseHistory((list) => list.filter((s) => !ids.has(s.id)));
    for (const id of ids) heldRef.current.delete(id);
    redraw();
    setHolding(heldRef.current.size > 0);
    if (heldRef.current.size) checkLater(300);
  }, [rebaseHistory, redraw, checkLater]);
  React.useEffect(() => {
    runCheckRef.current = runCheck;
  }, [runCheck]);

  /**
   * Keeps a new drawing on this screen until it's checked, 0.6 s after the pen stops, then the check itself. Nothing is sent
   * while the writer is still writing (half a number must never go out); only after 20 s of non-stop drawing.
   */
  const hold = React.useCallback(
    (id: string) => {
      heldRef.current.add(id);
      setHolding(true);
      lastPenUp.current = Date.now();
      heldSince.current ||= Date.now();
      checkLater(Date.now() - heldSince.current > 20_000 ? 0 : 600);
    },
    [checkLater],
  );
  React.useEffect(() => () => window.clearTimeout(checkTimer.current), []);

  // The host re-announces the board and its editors whenever someone arrives.
  React.useEffect(() => {
    if (!isHost) return;
    const onJoin = () => {
      if (strokesRef.current.length || !awaitingSyncRef.current) broadcastSnapshot();
      if (editorsRef.current.length) send({ type: TOPIC.grant, ids: editorsRef.current });
    };
    room.on(RoomEvent.ParticipantConnected, onJoin);
    return () => {
      room.off(RoomEvent.ParticipantConnected, onJoin);
    };
  }, [room, isHost, broadcastSnapshot, send]);

  // The host tells everyone who may draw whenever that changes (a booked student arriving can, straight away).
  const grantedKey = granted.join(",");
  const lastGrant = React.useRef("");
  React.useEffect(() => {
    if (!isHost || grantedKey === lastGrant.current) return;
    lastGrant.current = grantedKey;
    send({ type: TOPIC.grant, ids: grantedKey ? grantedKey.split(",") : [] });
  }, [isHost, grantedKey, send]);

  // The sheet is as large as its area allows, always in the same proportions (and larger when zoomed in).
  const areaRef = React.useRef<HTMLDivElement>(null);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const sheetRef = React.useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = React.useState(1);
  React.useEffect(() => {
    const canvas = canvasRef.current;
    const area = areaRef.current;
    const sheet = sheetRef.current;
    if (!canvas || !area || !sheet) return;
    const resize = () => {
      const { width, height } = area.getBoundingClientRect();
      const w = Math.max(1, Math.floor(Math.min(width, (height * BOARD_W) / BOARD_H) * zoom));
      const h = Math.max(1, Math.round((w * BOARD_H) / BOARD_W));
      if (canvas.width === w && canvas.height === h) return;
      canvas.width = w;
      canvas.height = h;
      sheet.style.width = `${w}px`;
      sheet.style.height = `${h}px`;
      redraw();
      refreshSel();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(area);
    return () => ro.disconnect();
  }, [redraw, refreshSel, zoom]);
  /** Zooms this screen's view, keeping the middle of what's shown in the middle. */
  const zoomTo = (next: number) => {
    const el = scrollRef.current;
    const cx = el ? (el.scrollLeft + el.clientWidth / 2) / Math.max(1, el.scrollWidth) : 0.5;
    const cy = el ? (el.scrollTop + el.clientHeight / 2) / Math.max(1, el.scrollHeight) : 0.5;
    setTextPos(null);
    setZoom(next);
    window.requestAnimationFrame(() =>
      window.requestAnimationFrame(() => {
        if (el) el.scrollTo(cx * el.scrollWidth - el.clientWidth / 2, cy * el.scrollHeight - el.clientHeight / 2);
      }),
    );
  };

  /* ── pointer helpers ─────────────────────────────────────────────────── */

  const clientPoint = (e: React.MouseEvent | React.TouchEvent | MouseEvent | TouchEvent) => {
    const src = "touches" in e ? e.touches[0] ?? (e as TouchEvent).changedTouches?.[0] : e;
    return { clientX: src?.clientX ?? 0, clientY: src?.clientY ?? 0 };
  };
  const getXY = (e: React.MouseEvent | React.TouchEvent) => {
    const r = canvasRef.current!.getBoundingClientRect();
    const { clientX, clientY } = clientPoint(e);
    return { x: clientX - r.left, y: clientY - r.top };
  };
  const toFrac = (p: Pt) => {
    const c = canvasRef.current!;
    return { x: p.x / c.width, y: p.y / c.height };
  };

  // The host may rearrange everything; anyone else only the pictures they added.
  const canEditStroke = React.useCallback((st: Stroke | undefined) => !!st && st.tool === "image" && (isHost || strokeOwnedBy(st, myId)), [isHost, myId]);

  const hitImage = React.useCallback(
    (px: number, py: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      for (let i = strokesRef.current.length - 1; i >= 0; i--) {
        const st = strokesRef.current[i];
        if (!canEditStroke(st) || pageOf(st) !== pageRef.current) continue;
        const r = imageRect(st, canvas.width, canvas.height);
        if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return st;
      }
      return null;
    },
    [canEditStroke],
  );

  /** Writes a new geometry, redraws and tells the room (throttled during a drag, always once at the end). */
  const commitGeom = React.useCallback(
    (id: string, px: number, py: number, pw: number, ph: number, final: boolean) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const idx = strokesRef.current.findIndex((x) => x.id === id);
      if (idx < 0) return;
      const geom = { x: px / canvas.width, y: py / canvas.height, w: pw / canvas.width, h: ph / canvas.height, sar: pw / (ph || 1) };
      // A new object each time: saved states hold references, and editing in place would rewrite history.
      strokesRef.current[idx] = { ...strokesRef.current[idx], ...geom };
      redraw();
      refreshSel(id);
      const now = Date.now();
      if (canDraw && (final || now - lastGeomSend.current > 110)) {
        lastGeomSend.current = now;
        send({ type: TOPIC.update, final, stroke: { id, ...geom } });
      }
    },
    [redraw, refreshSel, send, canDraw],
  );

  const beginDrag = React.useCallback(
    (e: React.MouseEvent | React.TouchEvent, mode: string, stroke?: Stroke | null) => {
      const canvas = canvasRef.current;
      const st = stroke ?? strokesRef.current.find((x) => x.id === selectedIdRef.current);
      if (!canvas || !st || !canEditStroke(st)) return;
      const box = canvas.getBoundingClientRect();
      const { clientX, clientY } = clientPoint(e);
      const rect = imageRect(st, canvas.width, canvas.height);
      dragRef.current = { mode, id: st.id, rect, saved: false, ar: rect.w / (rect.h || 1), startX: clientX - box.left, startY: clientY - box.top };
      setDragActive(true);
    },
    [canEditStroke],
  );

  const applyDrag = React.useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      const d = dragRef.current;
      if (!canvas || !d || selectedIdRef.current !== d.id) return;
      if (!d.saved) {
        d.saved = true;
        pushHistory();
      }
      const box = canvas.getBoundingClientRect();
      const dx = clientX - box.left - d.startX;
      const dy = clientY - box.top - d.startY;
      let { x, y, w, h } = d.rect;
      if (d.mode === "move") {
        // A grabbable strip always stays on the board.
        const keep = Math.min(MIN_IMAGE_PX, w, h);
        x = Math.min(Math.max(x + dx, keep - w), canvas.width - keep);
        y = Math.min(Math.max(y + dy, keep - h), canvas.height - keep);
      } else {
        if (d.mode.includes("w")) w = d.rect.w - dx;
        if (d.mode.includes("e")) w = d.rect.w + dx;
        if (d.mode.includes("n")) h = d.rect.h - dy;
        if (d.mode.includes("s")) h = d.rect.h + dy;
        if (d.mode.length === 2) {
          // A corner keeps the picture's shape, driven by whichever axis moved further.
          const ar = d.ar > 0 ? d.ar : 1;
          if (Math.abs(w - d.rect.w) >= Math.abs(h - d.rect.h) * ar) h = w / ar;
          else w = h * ar;
          const minW = MIN_IMAGE_PX * Math.max(1, ar);
          if (w < minW) {
            w = minW;
            h = w / ar;
          }
        } else {
          w = Math.max(w, MIN_IMAGE_PX);
          h = Math.max(h, MIN_IMAGE_PX);
        }
        // Anchor the far side to the final size.
        x = d.mode.includes("w") ? d.rect.x + d.rect.w - w : d.rect.x;
        y = d.mode.includes("n") ? d.rect.y + d.rect.h - h : d.rect.y;
      }
      commitGeom(d.id, x, y, w, h, false);
    },
    [commitGeom, pushHistory],
  );

  const endDrag = React.useCallback(() => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragActive(false);
    if (!d) return;
    const st = strokesRef.current.find((x) => x.id === d.id);
    if (st && canDraw) send({ type: TOPIC.update, final: true, stroke: { id: st.id, x: st.x, y: st.y, w: st.w, h: st.h, sar: st.sar } });
  }, [send, canDraw]);

  // On the window, so a drag that runs off the board (or over a handle) keeps working.
  React.useEffect(() => {
    if (!dragActive) return;
    const move = (e: MouseEvent | TouchEvent) => {
      if (!("touches" in e) && e.buttons === 0) {
        endDrag();
        return;
      }
      if (e.cancelable) e.preventDefault();
      const { clientX, clientY } = clientPoint(e);
      applyDrag(clientX, clientY);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", endDrag);
    window.addEventListener("touchmove", move, { passive: false });
    window.addEventListener("touchend", endDrag);
    window.addEventListener("touchcancel", endDrag);
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", endDrag);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", endDrag);
      window.removeEventListener("touchcancel", endDrag);
      window.removeEventListener("blur", endDrag);
    };
  }, [dragActive, applyDrag, endDrag]);

  const pickTool = (t: Tool) => {
    setTool(t);
    if (t !== "select") selectImage(null);
  };

  // Two fingers move a zoomed-in sheet instead of drawing on it.
  const panRef = React.useRef<{ x: number; y: number } | null>(null);
  const middle = (t: React.TouchList) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });

  const onDown = (e: React.MouseEvent | React.TouchEvent) => {
    if ("touches" in e && e.touches.length > 1) {
      panRef.current = middle(e.touches);
      if (drawing.current) {
        // The first finger had started a line: it isn't one.
        drawing.current = false;
        currentRef.current = null;
        redraw();
      }
      return;
    }
    if (!canDraw) {
      // Nothing to draw with: one finger moves the sheet.
      if ("touches" in e && e.touches.length) panRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      return;
    }
    setShapesOpen(false);
    setSaveOpen(false);
    const pt = getXY(e);
    if (tool === "select") {
      const hit = hitImage(pt.x, pt.y);
      if (!hit) {
        selectImage(null);
        return;
      }
      selectImage(hit.id);
      beginDrag(e, "move", hit);
      return;
    }
    if (tool === "text") {
      setTextPos(pt);
      setTextError(null);
      return;
    }
    drawing.current = true;
    // The id is set now so a pencil line has the same grain while it's drawn as after.
    currentRef.current = { id: nextStrokeId(), tool, color, size, pts: [toFrac(pt)] };
  };

  const onMove = (e: React.MouseEvent | React.TouchEvent) => {
    if (panRef.current && "touches" in e) {
      const at = e.touches.length > 1 ? middle(e.touches) : canDraw || !e.touches.length ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY };
      if (at) {
        scrollRef.current?.scrollBy(panRef.current.x - at.x, panRef.current.y - at.y);
        panRef.current = at;
      }
      return;
    }
    if (!canDraw || !drawing.current || !currentRef.current) return;
    const pts = currentRef.current.pts!;
    if (pts.length >= MAX_POINTS) return;
    pts.push(toFrac(getXY(e)));
    redraw();
  };

  const onUp = (e?: React.MouseEvent | React.TouchEvent) => {
    if (panRef.current) {
      if (!e || !("touches" in e) || !e.touches.length) panRef.current = null;
      return;
    }
    if (!canDraw || !drawing.current) return;
    drawing.current = false;
    const cur = currentRef.current;
    currentRef.current = null;
    if (cur) {
      const pts = cur.pts ?? [];
      if (pts.length < 2) {
        // A click: a dot for the pen, pencil, highlighter and eraser, nothing for a shape.
        if (cur.tool === "pen" || cur.tool === "pencil" || cur.tool === "highlighter" || cur.tool === "eraser") pts.push({ ...pts[0] });
        else {
          redraw();
          return;
        }
      }
      pushHistory();
      const stroke: Stroke = { ...cur, pts, id: cur.id || nextStrokeId(), ...(pageRef.current ? { page: pageRef.current } : {}) };
      strokesRef.current.push(stroke);
      // An eraser stroke can't share anything; it waits only behind drawings being checked (to keep the order).
      if (gate && (stroke.tool !== "eraser" || heldRef.current.size)) hold(stroke.id);
      else broadcastStroke(stroke);
    }
    redraw();
  };

  const addText = () => {
    const text = textInput.trim();
    if (!text || !textPos) return;
    if (scanContact(text, "chat").found) {
      setTextError("Contact details can't be shared on TutorLink.");
      return;
    }
    if (stillBlocked(boardBlockedUntil.current)) {
      setTextError("Writing on the whiteboard is blocked for you for a few minutes: personal information was shared.");
      return;
    }
    // A phone number typed a digit or two per text box: the new box completes it. It isn't added, the earlier
    // boxes of the number come off everyone's board, and the catch is recorded like a handwritten number.
    const myTexts = strokesRef.current.filter((x) => x.tool === "text" && pageOf(x) === pageRef.current && strokeOwnedBy(x, myId));
    const split = numberAcrossTexts([...myTexts.map((x) => x.text ?? ""), text]);
    if (split) {
      const earlier = split.parts.filter((i) => i < myTexts.length).map((i) => myTexts[i]);
      const ids = new Set(earlier.map((x) => x.id));
      const c = document.createElement("canvas");
      c.width = BOARD_W;
      c.height = BOARD_H;
      const ctx = c.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = "#000000";
        ctx.font = "bold 48px sans-serif";
        ctx.fillText(split.digits, 80, 400);
      }
      if (ids.size) {
        pushHistory();
        strokesRef.current = strokesRef.current.filter((x) => !ids.has(x.id));
        forgetHeld(ids);
        sendRemoves([...ids]);
        redraw();
      }
      setTextInput("");
      setTextPos(null);
      setTextError(null);
      setPasteMsg("TutorLink Privacy Protection Alert! A phone number typed across separate text boxes was detected. Those boxes were removed from the board.");
      window.setTimeout(() => setPasteMsg(""), 8000);
      if (ctx)
        void sendSafety(bookingId, { source: "board", image: c.toDataURL("image/png"), kinds: ["phone"], excerpt: split.digits }, 20_000).then((res) => {
          if (res?.blockedUntil) boardBlockedUntil.current = Date.parse(res.blockedUntil);
          if (res?.found) onCaughtRef.current?.(res);
        });
      return;
    }
    pushHistory();
    const stroke: Stroke = { id: nextStrokeId(), tool: "text", color, size, pts: [toFrac(textPos)], text: text.slice(0, 300), ...(pageRef.current ? { page: pageRef.current } : {}) };
    strokesRef.current.push(stroke);
    setTextInput("");
    setTextPos(null);
    broadcastStroke(stroke);
    redraw();
  };

  /* ── host-only whole-board operations ────────────────────────────────── */

  const clearBoard = () => {
    if (!isHost) return;
    pushHistory();
    strokesRef.current = strokesRef.current.filter((x) => pageOf(x) !== pageRef.current);
    currentRef.current = null;
    heldRef.current.clear();
    setHolding(false);
    maybeRef.current = null;
    setMaybe(null);
    selectImage(null);
    send({ type: TOPIC.clear, page: pageRef.current });
    redraw();
  };

  /** Anyone else clears only what they drew or added on this page (the others' work stays). */
  const clearMine = () => {
    const mine = strokesRef.current.filter((s) => pageOf(s) === pageRef.current && strokeOwnedBy(s, myId));
    if (!mine.length) return flash("You haven't drawn anything on this page.", 2500);
    pushHistory();
    const ids = new Set(mine.map((s) => s.id));
    strokesRef.current = strokesRef.current.filter((s) => !ids.has(s.id));
    forgetHeld(ids);
    if (selectedIdRef.current && ids.has(selectedIdRef.current)) selectImage(null);
    sendRemoves([...ids]);
    redraw();
  };

  /** Strokes taken off this board before they were checked: nothing is left waiting for them. */
  const forgetHeld = (ids: Set<string>) => {
    for (const id of ids) heldRef.current.delete(id);
    const m = maybeRef.current;
    if (m && m.ids.some((id) => ids.has(id))) {
      const left = m.ids.filter((id) => !ids.has(id));
      maybeRef.current = left.length ? { ...m, ids: left } : null;
      setMaybe(maybeRef.current);
    }
    setHolding(heldRef.current.size > 0);
  };

  /* ── pages, paper and PDF worksheets ─────────────────────────────────── */

  /** Turns everyone's board to `meta` (and a late joiner gets it with the board). The paper is the host's choice. */
  const sendMeta = React.useCallback(
    (meta: { page?: number; pages?: number; paper?: Paper }) => {
      if (!canDraw) return;
      if (isHost) awaitingSyncRef.current = false;
      applyMeta({ ...metaNow(), ...meta, ...(isHost ? {} : { paper: paperRef.current }) });
      selectImage(null);
      send({ type: TOPIC.page, ...metaNow() });
    },
    [canDraw, isHost, applyMeta, selectImage, send],
  );
  const goPage = (n: number) => sendMeta({ page: Math.min(pagesRef.current - 1, Math.max(0, n)) });
  const addPage = () => {
    if (pagesRef.current >= MAX_PAGES) return flash(`A board has ${MAX_PAGES} pages at most.`, 4000);
    sendMeta({ pages: pagesRef.current + 1, page: pagesRef.current });
  };

  /**
   * A PDF worksheet: each page is drawn here, read for contact details on the server (like any board picture)
   * and put on a page of its own after the board's last page (or from the first, on an empty board).
   */
  const addPdf = async (file: File) => {
    if (!canDraw || guest || pdfBusy) return;
    if (file.size > 40 * 1024 * 1024) return flash("That PDF is over 40 MB. Try a smaller one.", 5000);
    const empty = pagesRef.current === 1 && !strokesRef.current.length;
    const first = empty ? 0 : pagesRef.current;
    const space = MAX_PAGES - first;
    if (space <= 0) return flash(`A board has ${MAX_PAGES} pages at most.`, 4000);
    setPdfBusy(true);
    pushHistory();
    let placed = 0;
    let at = first;
    const skipped: number[] = [];
    try {
      const total = await readPdfPages(
        file,
        async (pg, total) => {
          flash(`Checking page ${pg.number} of ${Math.min(total, PDF_MAX_PAGES, space)}…`, 60_000);
          const res = await postJson<{ url: string }>("/api/classroom/board-image", { id: bookingId, image: pg.dataUrl });
          if (!res.ok || !res.url) {
            skipped.push(pg.number);
            return;
          }
          const canvas = canvasRef.current;
          const cw = canvas?.width || 1;
          const chh = canvas?.height || 1;
          const fit = Math.min((cw * 0.96) / pg.width, (chh * 0.96) / pg.height);
          const w = (pg.width * fit) / cw;
          const h = (pg.height * fit) / chh;
          const stroke: Stroke = { id: nextStrokeId(), tool: "image", url: res.url, x: (1 - w) / 2, y: (1 - h) / 2, w, h, sar: pg.width / pg.height, ...(at ? { page: at } : {}) };
          strokesRef.current.push(stroke);
          broadcastStroke(stroke);
          placed++;
          at++;
          if (placed === 1) sendMeta({ pages: Math.max(pagesRef.current, at), page: first });
          else sendMeta({ pages: Math.max(pagesRef.current, at) });
        },
        Math.min(PDF_MAX_PAGES, space),
      );
      const cut = total > Math.min(PDF_MAX_PAGES, space) ? ` Only the first ${Math.min(PDF_MAX_PAGES, space)} pages were added.` : "";
      const left = skipped.length ? ` Page${skipped.length > 1 ? "s" : ""} ${skipped.join(", ")} ${skipped.length > 1 ? "were" : "was"} left out: contact details or a page that couldn't be read.` : "";
      flash(placed ? `PDF added: ${placed} page${placed > 1 ? "s" : ""}.${cut}${left}` : `Nothing was added.${left}`, left || cut ? 9000 : 3000);
    } catch (e) {
      flash((e as Error).message, 6000);
    } finally {
      setPdfBusy(false);
      redraw();
    }
  };

  const stepHistory = React.useCallback(
    (back: boolean) => {
      if (!canDraw) return;
      const from = back ? undoStack.current : redoStack.current;
      const to = back ? redoStack.current : undoStack.current;
      if (!from.length) return;
      if (dragRef.current) {
        dragRef.current = null;
        setDragActive(false);
      }
      to.push(strokesRef.current.slice());
      const target = from.pop()!;
      setHistDepth({ undo: undoStack.current.length, redo: redoStack.current.length });
      if (isHost) {
        // The host's board is the lesson's: everyone gets it whole.
        strokesRef.current = target;
        broadcastSnapshot();
      } else {
        // Someone else's work is the same in both states (see rebaseHistory): only this person's own strokes
        // come and go, and everyone's board does the same.
        const now = new Map(strokesRef.current.map((s) => [s.id, s]));
        const want = new Map(target.map((s) => [s.id, s]));
        const gone = new Set(strokesRef.current.filter((s) => !want.has(s.id) && strokeOwnedBy(s, myId)).map((s) => s.id));
        const back_ = target.filter((s) => !now.has(s.id) && strokeOwnedBy(s, myId));
        const moved = target.filter((s) => {
          const was = now.get(s.id);
          return s.tool === "image" && !!was && strokeOwnedBy(s, myId) && (was.x !== s.x || was.y !== s.y || was.w !== s.w || was.h !== s.h);
        });
        strokesRef.current = [...strokesRef.current.filter((s) => !gone.has(s.id)).map((s) => moved.find((m) => m.id === s.id) ?? s), ...back_];
        if (gone.size) {
          forgetHeld(gone);
          sendRemoves([...gone]);
        }
        for (const s of moved) send({ type: TOPIC.update, final: true, stroke: { id: s.id, x: s.x, y: s.y, w: s.w, h: s.h, sar: s.sar } });
        for (const s of back_) {
          // Brought back: shown to everyone again, or first checked if it never was.
          if (gate && DRAWN.includes(s.tool as Tool) && !sentRef.current.has(s.id)) hold(s.id);
          else broadcastStroke(s);
        }
      }
      if (!strokesRef.current.some((x) => x.id === selectedIdRef.current)) selectImage(null);
      else refreshSel();
      redraw();
    },
    [canDraw, isHost, myId, gate, broadcastSnapshot, broadcastStroke, sendRemoves, send, hold, redraw, refreshSel, selectImage],
  );
  const undo = React.useCallback(() => stepHistory(true), [stepHistory]);
  const redo = React.useCallback(() => stepHistory(false), [stepHistory]);

  const deleteSelected = React.useCallback(() => {
    const id = selectedIdRef.current;
    const st = id ? strokesRef.current.find((x) => x.id === id) : undefined;
    if (!id || !canEditStroke(st)) return;
    pushHistory();
    strokesRef.current = strokesRef.current.filter((x) => x.id !== id);
    selectImage(null);
    redraw();
    if (canDraw) send({ type: TOPIC.remove, id });
  }, [canEditStroke, pushHistory, selectImage, redraw, send, canDraw]);

  const reorderSelected = (toFront: boolean) => {
    if (!isHost) return;
    const id = selectedIdRef.current;
    const idx = strokesRef.current.findIndex((x) => x.id === id);
    if (idx < 0) return;
    pushHistory();
    const next = strokesRef.current.slice();
    const [st] = next.splice(idx, 1);
    if (toFront) next.push(st);
    else next.unshift(st);
    strokesRef.current = next;
    redraw();
    refreshSel(id);
    broadcastSnapshot();
  };

  /* ── images: paste, upload, snip ─────────────────────────────────────── */

  const placeImage = React.useCallback(
    async (url: string, knownW?: number, knownH?: number) => {
      let iw = knownW;
      let ih = knownH;
      if (!iw || !ih) {
        const dims = await new Promise<{ w: number; h: number } | null>((resolve) => {
          const img = new Image();
          img.crossOrigin = "anonymous";
          img.onload = () => resolve({ w: img.width, h: img.height });
          img.onerror = () => resolve(null);
          img.src = url;
        });
        if (!dims) return;
        iw = dims.w;
        ih = dims.h;
      }
      const canvas = canvasRef.current;
      const cw = canvas?.width || 1;
      const chh = canvas?.height || 1;
      const fit = Math.min((cw * 0.8) / iw, (chh * 0.8) / ih, 1);
      const w = (iw * fit) / cw;
      const h = (ih * fit) / chh;
      const stroke: Stroke = { id: nextStrokeId(), tool: "image", url, x: (1 - w) / 2, y: (1 - h) / 2, w, h, sar: iw / ih, ...(pageRef.current ? { page: pageRef.current } : {}) };
      pushHistory();
      strokesRef.current.push(stroke);
      redraw();
      broadcastStroke(stroke);
      // Handed straight over ready to be moved: positioning a snip is almost always next.
      setTool("select");
      selectImage(stroke.id);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [redraw, broadcastStroke, pushHistory, selectImage],
  );

  /** Shrinks the picture, has the server read and store it, then broadcasts only its address. */
  const addImage = React.useCallback(
    async (file: Blob) => {
      if (!canDraw || guest) return;
      setPasting(true);
      setPasteMsg("");
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result));
          fr.onerror = () => reject(new Error("Couldn't read that image."));
          fr.readAsDataURL(file);
        });
        const shrunk = await new Promise<{ url: string; w: number; h: number }>((resolve) => {
          const img = new Image();
          img.onload = () => {
            const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
            if (scale === 1 && dataUrl.length < 3_500_000 && /^data:image\/(png|jpeg|webp);/.test(dataUrl)) return resolve({ url: dataUrl, w: img.width, h: img.height });
            const c = document.createElement("canvas");
            c.width = Math.round(img.width * scale);
            c.height = Math.round(img.height * scale);
            c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
            resolve({ url: sendable(c), w: c.width, h: c.height });
          };
          img.onerror = () => resolve({ url: dataUrl, w: 0, h: 0 });
          img.src = dataUrl;
        });
        flash("Checking the image…", 60_000);
        const res = await postJson<{ url: string }>("/api/classroom/board-image", { id: bookingId, image: shrunk.url });
        if (!res.ok || !res.url) throw new Error(res.error ?? "Couldn't add that image.");
        await placeImage(res.url, shrunk.w, shrunk.h);
        flash("Image added", 1500);
      } catch (e) {
        flash((e as Error).message, 6000);
      } finally {
        setPasting(false);
      }
    },
    [canDraw, guest, bookingId, placeImage],
  );

  // Whatever image is on the clipboard now, with a fingerprint so a snip is never added twice.
  const readClipImage = React.useCallback(async (): Promise<{ blob: Blob; hash: string } | null> => {
    if (!navigator.clipboard?.read) throw new Error("unsupported");
    for (const it of await navigator.clipboard.read()) {
      const type = it.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const blob = await it.getType(type);
      const d = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      return { blob, hash: Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("") };
    }
    return null;
  }, []);

  // Turning it on happens inside the click: the permission prompt needs that gesture.
  const enableAutoClip = async () => {
    try {
      const current = await readClipImage();
      lastClipRef.current = current?.hash ?? "";
      setAutoClip(true);
      flash("Watching for snips", 2000);
    } catch (e) {
      flash((e as Error)?.message === "unsupported" ? "This browser can't read the clipboard. Use Ctrl+V instead." : "Clipboard access was blocked. Allow it from the icon in the address bar.", 5000);
    }
  };

  // The clipboard is readable only while this tab has focus, which is exactly when a fresh snip is waiting.
  React.useEffect(() => {
    if (!autoClip || !isHost) return;
    let alive = true;
    const check = async () => {
      if (!alive || document.visibilityState !== "visible" || !document.hasFocus()) return;
      try {
        const found = await readClipImage();
        if (!alive || !found || found.hash === lastClipRef.current) return;
        lastClipRef.current = found.hash;
        void addImage(found.blob);
      } catch (e) {
        if ((e as Error)?.name === "NotAllowedError" && document.hasFocus()) {
          setAutoClip(false);
          flash("Clipboard access was withdrawn.", 4000);
        }
      }
    };
    const t = window.setInterval(check, 1200);
    window.addEventListener("focus", check);
    void check();
    return () => {
      alive = false;
      window.clearInterval(t);
      window.removeEventListener("focus", check);
    };
  }, [autoClip, isHost, readClipImage, addImage]);

  const linkHelper = async () => {
    setPushBusy(true);
    const res = await postJson<{ code: string; command: string }>("/api/classroom/push-code", { id: bookingId });
    setPushBusy(false);
    if (!res.ok || !res.code) return flash(res.error ?? "Couldn't set up the helper.", 5000);
    setPushCode(res.code);
    setHelperCmd(res.command ?? "");
  };

  // Collect what the helper sent (only once one is linked).
  React.useEffect(() => {
    if (!pushCode || !isHost) return;
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch(`/api/classroom/push?code=${encodeURIComponent(pushCode)}`);
        if (!res.ok || !alive) return;
        const data = (await res.json()) as { pushes?: { id: string; url: string }[] };
        for (const p of data.pushes ?? []) {
          if (!alive) return;
          await placeImage(p.url);
          setPushCount((n) => n + 1);
        }
      } catch {
        // A dropped poll is collected on the next one.
      }
    };
    const t = window.setInterval(tick, 1800);
    void tick();
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [pushCode, isHost, placeImage]);

  // The board stays mounted while hidden, so shortcuts check it's on screen first.
  const boardVisible = () => !!canvasRef.current && canvasRef.current.offsetParent !== null;

  React.useEffect(() => {
    if (!canDraw) return;
    const onKey = (e: KeyboardEvent) => {
      if (!boardVisible()) return;
      const el = e.target as HTMLElement | null;
      if (el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.isContentEditable) return;
      const key = (e.key || "").toLowerCase();
      if (e.ctrlKey || e.metaKey) {
        if (key === "z") {
          e.preventDefault();
          if (e.shiftKey) redo();
          else undo();
        } else if (key === "y") {
          e.preventDefault();
          redo();
        }
        return;
      }
      if (e.key === "Escape") selectImage(null);
      else if ((e.key === "Delete" || e.key === "Backspace") && selectedIdRef.current) {
        e.preventDefault();
        deleteSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canDraw, undo, redo, selectImage, deleteSelected]);

  // Ctrl+V anywhere while the board is open.
  React.useEffect(() => {
    if (!canDraw || guest) return;
    const onPaste = (e: ClipboardEvent) => {
      if (!boardVisible()) return;
      for (const it of Array.from(e.clipboardData?.items ?? [])) {
        if (it.type?.startsWith("image/")) {
          const file = it.getAsFile();
          if (file) {
            e.preventDefault();
            void addImage(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [canDraw, guest, addImage]);

  // The host's switch per person (the others learn it from the grant message the change sends).
  const setRights = (id: string, may: boolean) => {
    setEditors((list) => (may ? [...new Set([...list, id])] : list.filter((x) => x !== id)));
    setViewOnly((list) => (may ? list.filter((x) => x !== id) : [...new Set([...list, id])]));
    setShareMsg(may ? "They can draw now." : "Set back to view only.");
  };

  // Someone who left can't draw (and isn't counted).
  const present = React.useMemo(() => new Set(participants.map((p) => p.id)), [participants]);
  const liveEditors = granted.filter((id) => present.has(id));

  /* ── saving the board ────────────────────────────────────────────────── */

  /** The page now on screen, on white: what everyone sees (drawings still being checked included, on this device). */
  const flatten = () => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const flat = document.createElement("canvas");
    flat.width = canvas.width;
    flat.height = canvas.height;
    const fx = flat.getContext("2d")!;
    fx.fillStyle = "#ffffff";
    fx.fillRect(0, 0, flat.width, flat.height);
    fx.drawImage(canvas, 0, 0);
    return flat;
  };

  /** Pictures on a page that hasn't been shown yet are loaded before it's painted for saving. */
  const loadPictures = (list: Stroke[]) =>
    Promise.all(
      list
        .filter((s) => s.tool === "image" && s.url && !imgCache.current.get(s.url))
        .map(
          (s) =>
            new Promise<void>((resolve) => {
              const img = new Image();
              img.crossOrigin = "anonymous";
              img.onload = () => {
                imgCache.current.set(s.url!, img);
                resolve();
              };
              img.onerror = () => resolve();
              img.src = s.url!;
            }),
        ),
    );

  const fileName = (ext: string, extra = "") => `${(title || "Whiteboard").replace(/[\\/:*?"<>|·]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 70) || "Whiteboard"}${extra}.${ext}`;
  const download = (href: string, name: string) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  /** This page as a picture, saved on this device. */
  const downloadPage = () => {
    setSaveOpen(false);
    const flat = flatten();
    if (!flat) return;
    flat.toBlob((blob) => {
      if (!blob) return flash("Couldn't save the picture.", 4000);
      const url = URL.createObjectURL(blob);
      download(url, fileName("png", pagesRef.current > 1 ? ` (page ${pageRef.current + 1})` : ""));
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      flash("Saved to your downloads", 2500);
    }, "image/png");
  };

  /** Every page, in order, as one PDF saved on this device. */
  const downloadPdf = async () => {
    setSaveOpen(false);
    const canvas = canvasRef.current;
    if (!canvas || saving) return;
    setSaving(true);
    try {
      const w = canvas.width;
      const h = canvas.height;
      const list = strokesRef.current.slice();
      await loadPictures(list);
      const { jsPDF } = await import("jspdf");
      const orientation = w >= h ? "landscape" : "portrait";
      const pdf = new jsPDF({ orientation, unit: "pt", format: [w, h] });
      const sheet = document.createElement("canvas");
      sheet.width = w;
      sheet.height = h;
      const layer = document.createElement("canvas");
      const sx = sheet.getContext("2d")!;
      for (let n = 0; n < pagesRef.current; n++) {
        if (n > 0) pdf.addPage([w, h], orientation);
        paintPage(sx, layer, list, n, paperRef.current, null, "#ffffff");
        pdf.addImage(sheet.toDataURL("image/jpeg", 0.92), "JPEG", 0, 0, w, h);
      }
      pdf.save(fileName("pdf"));
      flash(`Saved to your downloads (${pagesRef.current} page${pagesRef.current > 1 ? "s" : ""})`, 3000);
    } catch (e) {
      flash(`Couldn't make the PDF: ${(e as Error).message}`, 5000);
    } finally {
      setSaving(false);
    }
  };

  /* ── keeping the board ───────────────────────────────────────────────── */

  // Page pictures already on the lesson page, as they were when kept.
  const keptPages = React.useRef(new Map<number, string>());
  const savedState = React.useRef("");
  const savingState = React.useRef(false);

  /** Saves the board as it is (drawings still being checked are left out), when it changed since the last time. */
  const saveState = async () => {
    if (!isHost || !loadedRef.current || savingState.current) return;
    const strokes = strokesRef.current.filter((s) => !heldRef.current.has(s.id)).map(slim);
    const body = JSON.stringify({ id: bookingId, strokes, meta: metaNow() });
    if (body === savedState.current || (!strokes.length && !savedState.current)) return;
    savingState.current = true;
    try {
      const res = await fetch("/api/classroom/board-state", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: body.length < 60_000 });
      // Too large to save: it isn't sent again and again, only once it changes.
      if (res.ok || res.status === 413 || res.status === 400) savedState.current = body;
    } catch {
      // offline: tried again in a moment
    } finally {
      savingState.current = false;
    }
  };

  /** A picture of each page that changed goes to the lesson page (the newest copy of a page replaces the one before). */
  const keepPages = async () => {
    if (!isHost || guest) return;
    const list = strokesRef.current.filter((s) => !heldRef.current.has(s.id));
    const sheet = document.createElement("canvas");
    sheet.width = BOARD_W;
    sheet.height = BOARD_H;
    const layer = document.createElement("canvas");
    const sx = sheet.getContext("2d");
    if (!sx) return;
    for (let n = 0; n < pagesRef.current; n++) {
      const mine = list.filter((s) => pageOf(s) === n);
      if (!mine.some((s) => s.tool !== "eraser")) continue;
      const as = JSON.stringify([paperRef.current, mine]);
      if (keptPages.current.get(n) === as) continue;
      await loadPictures(mine);
      paintPage(sx, layer, mine, n, paperRef.current, null, "#ffffff");
      const res = await postJson("/api/classroom/keep-board", { id: bookingId, page: n, pages: pagesRef.current, image: sendable(sheet) });
      if (res.ok) keptPages.current.set(n, as);
    }
  };

  const latest = React.useRef({ saveState, keepPages });
  React.useEffect(() => {
    latest.current = { saveState, keepPages };
  });
  React.useEffect(() => {
    if (!isHost) return;
    const save = window.setInterval(() => void latest.current.saveState(), SAVE_EVERY);
    const keep = window.setInterval(() => void latest.current.keepPages(), KEEP_EVERY);
    const now = () => void latest.current.saveState();
    const hidden = () => document.visibilityState === "hidden" && now();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", now);
    return () => {
      window.clearInterval(save);
      window.clearInterval(keep);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", now);
    };
  }, [isHost]);
  React.useEffect(() => {
    if (!keepRef || !isHost) return;
    keepRef.current = async () => {
      await latest.current.saveState();
      await latest.current.keepPages();
    };
    return () => {
      keepRef.current = null;
    };
  }, [keepRef, isHost]);

  /**
   * The host's board when the class opens: what the people in it already have (asked for above), else the saved
   * copy, else what the tutor drew before class in this browser.
   */
  const restore = async (): Promise<boolean> => {
    const res = await fetch(`/api/classroom/board-state?id=${encodeURIComponent(bookingId)}`).catch(() => null);
    const data = (await res?.json().catch(() => null)) as { ok?: boolean; board?: { strokes?: unknown; meta?: Record<string, unknown> } | null } | null;
    if (!res?.ok || !data?.ok) return false;
    if (fromRoomRef.current) {
      loadedRef.current = true;
      return true;
    }
    const drawnSince = strokesRef.current;
    if (data.board) {
      // Something is stored: from now on an emptied board is saved too.
      savedState.current = "stored";
      const have = new Set(drawnSince.map((s) => s.id));
      const saved = (Array.isArray(data.board.strokes) ? data.board.strokes : []).map(cleanStroke).filter((s): s is Stroke => !!s && !have.has(s.id));
      if (saved.length) {
        strokesRef.current = [...saved, ...drawnSince];
        rebaseHistory((list) => [...saved, ...list]);
      }
      if (data.board.meta && !drawnSince.length) applyMeta(data.board.meta);
      if (saved.length || pagesRef.current > 1 || paperRef.current !== "plain") {
        awaitingSyncRef.current = false;
        broadcastSnapshot();
      }
      redraw();
    } else if (!drawnSince.length) {
      const before = takePracticeBoard(bookingId);
      if (before.length) {
        pushHistory();
        const strokes = before.map((s): Stroke => ({ id: nextStrokeId(), ...s }));
        strokesRef.current.push(...strokes);
        // Read for contact details first, like anything drawn here.
        if (gate) for (const s of strokes) hold(s.id);
        else broadcastSnapshot();
        redraw();
        flash("Your board from before class is here ✓", 4000);
      }
    }
    loadedRef.current = true;
    return true;
  };
  const restoreRef = React.useRef(restore);
  React.useEffect(() => {
    restoreRef.current = restore;
  });
  React.useEffect(() => {
    if (!isHost) return;
    let t: number | undefined;
    let tries = 0;
    const start = (wait: number) => {
      window.clearTimeout(t);
      t = window.setTimeout(async () => {
        if (loadedRef.current || (await restoreRef.current()) || ++tries > 20) return;
        start(5000);
      }, wait);
    };
    // Anyone already in the class is given a moment to hand the board back: theirs is the newest.
    const connected = () => !loadedRef.current && start(room.remoteParticipants.size ? 3500 : 300);
    if (room.state === ConnectionState.Connected) connected();
    room.on(RoomEvent.Connected, connected);
    return () => {
      window.clearTimeout(t);
      room.off(RoomEvent.Connected, connected);
    };
  }, [room, isHost]);

  /** A copy of this page on the lesson page (read for contact details on the server first). */
  const saveCopy = async (copyTitle: string, recipients: string[]) => {
    const flat = flatten();
    if (!flat) throw new Error("There's no board to save.");
    const res = await postJson("/api/classroom/share-board", { id: bookingId, title: copyTitle.trim() || title, image: sendable(flat), recipients });
    if (!res.ok) throw new Error(res.error ?? "Couldn't save the board.");
  };

  const saveToLesson = async () => {
    setSaveOpen(false);
    if (saving) return;
    setSaving(true);
    flash("Saving a copy to the lesson page…", 60_000);
    try {
      await saveCopy(title, isHost ? liveEditors : []);
      flash("Saved to the lesson page ✓", 3000);
    } catch (e) {
      flash((e as Error).message, 6000);
    } finally {
      setSaving(false);
    }
  };

  /** Hands drawing to whoever is chosen (everyone there, when nobody is), and saves a copy for the student. */
  const shareBoard = async () => {
    if (!canvasRef.current) return;
    setSharing(true);
    setShareMsg("");
    if (!liveEditors.length) for (const p of participants) setRights(p.id, true);
    try {
      await saveCopy(shareTitle, liveEditors.length ? liveEditors : participants.map((p) => p.id));
      setShareMsg("Saved to the lesson page ✓");
      window.setTimeout(() => {
        setShareOpen(false);
        setShareMsg("");
      }, 1800);
    } catch (e) {
      setShareMsg(`They can draw on it now, but saving a copy failed: ${(e as Error).message}`);
    } finally {
      setSharing(false);
    }
  };

  // A drawing removed for contact details (or drawing blocked for now): shown in full over the board.
  const privacyAlert = /^TutorLink Privacy Protection Alert!|^Drawing on the whiteboard is blocked/.test(pasteMsg);

  const menuItem = "flex w-full items-start gap-2.5 px-3 py-2 text-left text-[13px] hover:bg-sunken";
  /** Save: this page as a picture or every page as a PDF (on this device), or a copy on the lesson page. */
  const saveMenu = (where: "toolbar" | "viewer") => (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          setSaveOpen((v) => !v);
          setShapesOpen(false);
        }}
        disabled={saving}
        aria-expanded={saveOpen}
        data-board-save=""
        title="Save the board"
        className={cn("flex h-8 items-center gap-1 border border-line px-2 text-[13px] text-ink disabled:opacity-60", where === "viewer" && "bg-surface shadow-lg", saveOpen ? "bg-sunken" : "hover:bg-sunken")}
      >
        <Save className="size-4" aria-hidden /> {saving ? "Saving…" : "Save"}
        <ChevronDown className="size-3" aria-hidden />
      </button>
      {saveOpen && (
        <div className={cn("absolute top-9 z-30 w-72 border border-line bg-surface py-1 text-ink shadow-xl", where === "viewer" ? "right-0" : "left-0 sm:left-auto sm:right-0")} role="menu" data-board-save-menu="">
          <button type="button" role="menuitem" onClick={downloadPage} className={menuItem} data-save="png">
            <ImageDown className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />
            <span>
              <span className="block font-medium">This page as a picture</span>
              <span className="block text-[11.5px] text-muted">PNG, saved on this device</span>
            </span>
          </button>
          <button type="button" role="menuitem" onClick={() => void downloadPdf()} className={menuItem} data-save="pdf">
            <FileDown className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />
            <span>
              <span className="block font-medium">{pages > 1 ? `All ${pages} pages as a PDF` : "The board as a PDF"}</span>
              <span className="block text-[11.5px] text-muted">Saved on this device</span>
            </span>
          </button>
          {!guest && (
            <button type="button" role="menuitem" onClick={() => void saveToLesson()} className={menuItem} data-save="lesson">
              <Download className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />
              <span>
                <span className="block font-medium">Save a copy to the lesson page</span>
                <span className="block text-[11.5px] text-muted">This page, for both of you to open after class</span>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="relative flex size-full flex-col bg-white">
      {/* ── Snip panel ── */}
      {isHost && snipPanel && (
        <div className="absolute left-3 top-14 z-30 w-[23rem] max-w-[calc(100%-1.5rem)] border border-line bg-surface p-3 text-ink shadow-2xl">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-semibold">Snip from anywhere</span>
            <button type="button" onClick={() => setSnipPanel(false)} className="text-xs text-muted hover:text-ink">
              Close
            </button>
          </div>
          <div className="mb-2.5 border border-line p-2.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold">Auto-paste snips</p>
                <p className="mt-0.5 text-[11.5px] leading-snug text-muted">
                  Press <b>Win+Shift+S</b> (Mac: <b>Ctrl+Cmd+Shift+4</b>) and drag. Come back to this tab and it&apos;s on the board.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={autoClip}
                aria-label="Watch the clipboard for snips"
                onClick={() => (autoClip ? setAutoClip(false) : void enableAutoClip())}
                className={cn("relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors", autoClip ? "bg-live" : "bg-line-strong")}
              >
                <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-all", autoClip ? "left-[18px]" : "left-0.5")} />
              </button>
            </div>
          </div>
          <div className="mb-2.5 border border-line p-2.5">
            <p className="text-xs font-semibold">Desktop helper (Windows)</p>
            <p className="mt-0.5 text-[11.5px] leading-snug text-muted">Snips land on the board without switching back to this tab. Nothing is installed.</p>
            {!pushCode ? (
              <button type="button" onClick={() => void linkHelper()} disabled={pushBusy} className="mt-2 w-full bg-brand px-3 py-1.5 text-xs font-semibold text-on-brand hover:bg-brand-hover disabled:opacity-60">
                {pushBusy ? "Setting up…" : "Set it up"}
              </button>
            ) : (
              <div className="mt-2">
                <p className="mb-1 text-[11.5px] text-muted">
                  Run this once in <b>Windows PowerShell</b>:
                </p>
                <div className="flex items-center gap-1">
                  <code className="min-w-0 flex-1 truncate bg-night px-2 py-1.5 font-mono text-[10.5px] text-live" title={helperCmd}>
                    {helperCmd}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(helperCmd);
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1500);
                    }}
                    className="grid size-7 shrink-0 place-items-center bg-sunken text-ink hover:bg-line"
                    aria-label="Copy the command"
                  >
                    {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </button>
                </div>
                <p className="mt-1.5 text-[11.5px] font-semibold text-live">
                  ● Listening{pushCount > 0 ? `: ${pushCount} snip${pushCount > 1 ? "s" : ""} received` : ""}
                </p>
                <p className="mt-1 text-[10.5px] leading-snug text-warning">While the helper runs, every image you copy goes to the board. Press P in its window to pause it.</p>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setSnipPanel(false);
              setSnipping(true);
            }}
            className="w-full border border-line-strong px-3 py-1.5 text-xs font-semibold hover:bg-sunken"
          >
            Capture a screen instead
          </button>
          <p className="mt-1.5 text-center text-[10.5px] leading-snug text-muted">A web page can&apos;t read another window by itself, so that one asks which screen to share.</p>
        </div>
      )}

      {snipping && <BoardSnip onInsert={(blob) => addImage(blob)} onClose={() => setSnipping(false)} />}

      {/* ── Share panel (host) ── */}
      {isHost && shareOpen && (
        <div className="absolute right-3 top-14 z-30 w-72 border border-line bg-surface p-3 text-ink shadow-2xl">
          <input
            value={shareTitle}
            onChange={(e) => setShareTitle(e.target.value)}
            placeholder={title}
            maxLength={120}
            aria-label="Board title"
            className="mb-2 w-full border border-line-strong bg-canvas px-2 py-1.5 text-sm text-ink focus:border-brand focus:outline-none"
          />
          <div className="mb-2 max-h-48 space-y-1 overflow-y-auto border border-line bg-canvas p-1.5">
            {participants.length === 0 && <p className="px-1 py-2 text-xs text-muted">No one else is in the room yet.</p>}
            {participants.map((p) => {
              const may = granted.includes(p.id);
              return (
                <div key={p.id} className="flex items-center gap-2 px-1 py-1.5 text-sm">
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className={cn("text-[10.5px] font-semibold", may ? "text-live" : "text-muted")}>{may ? "Can draw" : "View only"}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={may}
                    aria-label={`${p.name} can draw`}
                    onClick={() => setRights(p.id, !may)}
                    className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", may ? "bg-live" : "bg-line-strong")}
                  >
                    <span className={cn("absolute top-0.5 size-4 rounded-full bg-white shadow transition-all", may ? "left-[18px]" : "left-0.5")} />
                  </button>
                </div>
              );
            })}
          </div>
          {shareMsg && <p className="mb-2 text-xs font-semibold text-live">{shareMsg}</p>}
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => void shareBoard()} disabled={sharing} className="flex-1 bg-brand px-3 py-2 text-sm font-semibold text-on-brand hover:bg-brand-hover disabled:opacity-60">
              {sharing ? "Saving…" : "Save a copy for the lesson"}
            </button>
            <button type="button" onClick={() => setShareOpen(false)} className="border border-line-strong px-3 py-2 text-sm font-semibold hover:bg-sunken">
              Close
            </button>
          </div>
        </div>
      )}

      {/* ── Toolbar ── */}
      {canDraw && (
        <div className="z-10 flex flex-wrap items-center gap-1.5 border-b border-line bg-surface px-2 py-1.5 text-ink short:py-0.5">
          <div className="flex border border-line" data-board-tools="">
            <ToolBtn t="select" label="Select: move and resize a picture" icon={MousePointer2} tool={tool} setTool={pickTool} />
            <ToolBtn t="pen" label="Pen: for writing" icon={PenLine} tool={tool} setTool={pickTool} />
            <ToolBtn t="pencil" label="Pencil: for drawing" icon={Pencil} tool={tool} setTool={pickTool} />
            <ToolBtn t="highlighter" label="Highlighter: mark the important lines" icon={Highlighter} tool={tool} setTool={pickTool} />
            <ToolBtn t="eraser" label="Eraser" icon={Eraser} tool={tool} setTool={pickTool} />
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShapesOpen((v) => !v);
                  setSaveOpen(false);
                }}
                title="Shapes: line, arrow, rectangle, circle, triangle"
                aria-label="Shapes"
                aria-expanded={shapesOpen}
                aria-pressed={isShape(tool)}
                className={cn("flex h-8 items-center gap-0.5 px-1.5 transition-colors", isShape(tool) ? "bg-brand text-on-brand" : "text-ink hover:bg-sunken")}
              >
                {React.createElement(SHAPES.find((s) => s.t === (isShape(tool) ? tool : lastShape))!.icon, { className: "size-4" })}
                <ChevronDown className="size-3" aria-hidden />
              </button>
              {shapesOpen && (
                <div className="absolute left-0 top-9 z-30 w-40 border border-line bg-surface py-1 shadow-xl" role="menu" data-board-shapes="">
                  {SHAPES.map((s) => (
                    <button
                      key={s.t}
                      type="button"
                      role="menuitemradio"
                      aria-checked={tool === s.t}
                      onClick={() => {
                        setLastShape(s.t);
                        setShapesOpen(false);
                        pickTool(s.t);
                      }}
                      className={cn("flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] hover:bg-sunken", tool === s.t && "text-brand")}
                    >
                      <s.icon className="size-4" />
                      {s.label}
                      {tool === s.t && <Check className="ml-auto size-3.5" aria-hidden />}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <ToolBtn t="text" label="Text" icon={Type} tool={tool} setTool={pickTool} />
          </div>
          <div className="ml-auto hidden items-center gap-1 phone:flex">
            <button type="button" onClick={undo} disabled={!histDepth.undo} className="grid size-8 place-items-center hover:bg-sunken disabled:opacity-40" aria-label="Undo">
              <Undo2 className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                setMoreTools((v) => !v);
                setSaveOpen(false);
              }}
              className={cn("flex h-8 items-center gap-1 border border-line px-1.5", moreTools && "bg-sunken")}
              aria-label="Colours, sizes and more tools"
              aria-expanded={moreTools}
              data-board-more=""
            >
              <span className="size-4 rounded-full border border-line" style={{ background: color }} aria-hidden />
              <ChevronDown className={cn("size-3 transition-transform", moreTools && "rotate-180")} aria-hidden />
            </button>
          </div>
          {!guest && (
            <div className={cn("contents", !moreTools && "phone:hidden")}>
              <label className={cn("flex h-8 cursor-pointer items-center gap-1 border border-line px-2 text-[13px] hover:bg-sunken", pasting && "opacity-60")} title="Paste a screenshot (Ctrl+V) or choose an image">
                <ImagePlus className="size-4" aria-hidden /> {pasting ? "Adding…" : "Image"}
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  disabled={pasting}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void addImage(f);
                    e.target.value = "";
                  }}
                />
              </label>
              <label className={cn("flex h-8 cursor-pointer items-center gap-1 border border-line px-2 text-[13px] hover:bg-sunken", pdfBusy && "opacity-60")} title={`Open a PDF worksheet: each page becomes a board page (up to ${PDF_MAX_PAGES})`}>
                <FileUp className="size-4" aria-hidden /> {pdfBusy ? "Adding…" : "PDF"}
                <input
                  type="file"
                  accept="application/pdf,.pdf"
                  className="hidden"
                  disabled={pdfBusy}
                  data-board-pdf=""
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void addPdf(f);
                    e.target.value = "";
                  }}
                />
              </label>
              {isHost && (
                <button type="button" onClick={() => setSnipPanel((v) => !v)} className={cn("flex h-8 items-center gap-1 border border-line px-2 text-[13px]", snipPanel ? "bg-brand text-on-brand" : "hover:bg-sunken")} title="Snip any part of your screen onto the board">
                  <Scissors className="size-4" aria-hidden /> Snip
                  {(autoClip || pushCode) && <span className="size-1.5 rounded-full bg-live" />}
                </button>
              )}
            </div>
          )}
          {pasteMsg && !privacyAlert && (
            <span className="max-w-[16rem] truncate text-xs text-live" role="status" title={pasteMsg}>
              {pasteMsg}
            </span>
          )}
          {maybe && (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs" role="alert" data-board-maybe>
              <span className="text-live">This looks like it could be contact details, so nobody else sees it yet.</span>
              <button type="button" onClick={showMaybe} className="font-semibold text-ink underline underline-offset-2">
                It&apos;s fine, show it
              </button>
              <button type="button" onClick={removeMaybe} className="font-semibold text-ink underline underline-offset-2">
                Remove it
              </button>
            </span>
          )}
          {holding && !pasteMsg && !maybe && (
            <span className="max-w-[16rem] truncate text-xs text-muted" role="status" data-board-checking>
              Checking your drawing before others see it…
            </span>
          )}
          <div className={cn("contents", !moreTools && "phone:hidden")}>
          <span className="mx-0.5 h-6 w-px bg-line phone:hidden" />
          <div className="flex gap-1 phone:gap-2" data-board-colors={tool === "highlighter" ? "highlighter" : "ink"}>
            {(tool === "highlighter" ? HL_COLORS : COLORS).map((c) => (
              <button key={c} type="button" onClick={() => (setColor(c), setMoreTools(false))} aria-label={`Colour ${c}`} className={cn("size-6 rounded-full border-2 transition-transform", color === c ? "scale-110 border-brand" : "border-line")} style={{ background: c }} />
            ))}
          </div>
          <span className="mx-0.5 h-6 w-px bg-line phone:hidden" />
          <div className="flex items-center gap-1">
            {SIZES.map((s) => (
              <button key={s} type="button" onClick={() => (setSize(s), setMoreTools(false))} aria-label={`Size ${s}`} className={cn("grid size-7 place-items-center", size === s ? "bg-brand" : "hover:bg-sunken")}>
                <span className={cn("rounded-full", size === s ? "bg-on-brand" : "bg-ink")} style={{ width: Math.min(s * 1.5, 18), height: Math.min(s * 1.5, 18) }} />
              </button>
            ))}
          </div>
          <span className="mx-0.5 h-6 w-px bg-line phone:hidden" />
          <button type="button" onClick={undo} disabled={!histDepth.undo} className="grid size-8 place-items-center hover:bg-sunken disabled:opacity-40 phone:hidden" title={isHost ? "Undo (Ctrl+Z)" : "Undo your last change (Ctrl+Z)"} aria-label="Undo">
            <Undo2 className="size-4" />
          </button>
          <button type="button" onClick={redo} disabled={!histDepth.redo} className="grid size-8 place-items-center hover:bg-sunken disabled:opacity-40" title="Redo (Ctrl+Shift+Z)" aria-label="Redo">
            <Redo2 className="size-4" />
          </button>
          {isHost ? (
            <button type="button" onClick={clearBoard} className="flex h-8 items-center gap-1 px-2 text-[13px] text-danger hover:bg-danger/10" title={pages > 1 ? "Clear this page for everyone" : "Clear the board for everyone"}>
              <Trash2 className="size-4" aria-hidden /> Clear
            </button>
          ) : (
            <button type="button" onClick={clearMine} className="flex h-8 items-center gap-1 px-2 text-[13px] text-danger hover:bg-danger/10" title="Clear what you drew on this page (the tutor's work stays)">
              <Trash2 className="size-4" aria-hidden /> Clear mine
            </button>
          )}
          {saveMenu("toolbar")}
          {isHost && (
            <button
              type="button"
              onClick={() => {
                setShareOpen((v) => !v);
                setShareMsg("");
              }}
              className="flex h-8 items-center gap-1 bg-brand px-2 text-[13px] font-semibold text-on-brand hover:bg-brand-hover"
              title="Choose who can draw, and save a copy to the lesson page"
            >
              <Share2 className="size-4" aria-hidden /> Share
            </button>
          )}
          </div>
        </div>
      )}

      {/* ── Canvas ── */}
      <div ref={areaRef} className="relative min-h-0 flex-1 overflow-hidden bg-line">
        <div ref={scrollRef} className={cn("absolute inset-0 flex", zoom > 1 ? "overflow-auto" : "overflow-hidden")}>
        <div ref={sheetRef} className="relative m-auto shrink-0 overflow-hidden bg-white" data-board-sheet="">
        <canvas
          ref={canvasRef}
          data-board-canvas=""
          aria-label="Whiteboard"
          className={cn("absolute inset-0", !canDraw || tool === "select" ? "cursor-default" : tool === "eraser" ? "cursor-cell" : "cursor-crosshair")}
          style={{ background: "#ffffff", touchAction: "none" }}
          onMouseDown={onDown}
          onMouseMove={onMove}
          onMouseUp={onUp}
          onMouseLeave={onUp}
          onTouchStart={onDown}
          onTouchMove={onMove}
          onTouchEnd={onUp}
          onTouchCancel={onUp}
        />

        {/* Handles live in the page, not on the canvas: the canvas is what gets saved and shared. */}
        {canDraw && tool === "select" && selBox && selectedId && (
          <>
            <div className="pointer-events-none absolute z-10 border-2 border-brand" style={{ left: selBox.left, top: selBox.top, width: selBox.width, height: selBox.height }} />
            <div
              className="absolute z-10"
              style={{ left: selBox.left, top: selBox.top, width: selBox.width, height: selBox.height, cursor: "move", touchAction: "none" }}
              onMouseDown={(e) => {
                e.preventDefault();
                beginDrag(e, "move");
              }}
              onTouchStart={(e) => beginDrag(e, "move")}
            />
            {HANDLES.map((hd) => (
              <div
                key={hd.k}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  beginDrag(e, hd.k);
                }}
                onTouchStart={(e) => {
                  e.stopPropagation();
                  beginDrag(e, hd.k);
                }}
                className="absolute z-20 rounded-full border-2 border-white bg-brand shadow"
                style={{ width: 13, height: 13, cursor: hd.cursor, touchAction: "none", left: selBox.left + hd.fx * selBox.width - 6.5, top: selBox.top + hd.fy * selBox.height - 6.5 }}
              />
            ))}
            <div
              className="absolute z-20 flex items-center gap-1 bg-night px-1.5 py-1 text-white shadow-xl"
              style={{
                left: Math.min(Math.max(4, selBox.left), Math.max(4, selBox.cw - (isHost ? 236 : 124))),
                top: selBox.top > 40 ? selBox.top - 36 : Math.min(selBox.top + selBox.height + 8, selBox.ch - 40),
              }}
            >
              {isHost && (
                <>
                  <button type="button" onClick={() => reorderSelected(true)} className="flex items-center gap-1 px-2 py-1 text-xs hover:bg-white/15">
                    <ArrowUpToLine className="size-3.5" aria-hidden /> Front
                  </button>
                  <button type="button" onClick={() => reorderSelected(false)} className="flex items-center gap-1 px-2 py-1 text-xs hover:bg-white/15">
                    <ArrowDownToLine className="size-3.5" aria-hidden /> Back
                  </button>
                  <span className="h-4 w-px bg-white/20" />
                </>
              )}
              <button type="button" onClick={deleteSelected} className="flex items-center gap-1 px-2 py-1 text-xs text-red-300 hover:bg-red-500/20">
                <Trash2 className="size-3.5" aria-hidden /> Remove
              </button>
              <button type="button" onClick={() => selectImage(null)} className="grid size-6 place-items-center hover:bg-white/15" aria-label="Deselect">
                <X className="size-3.5" />
              </button>
            </div>
          </>
        )}

        {canDraw && textPos && (
          <div className="absolute z-20 flex flex-col gap-1" style={{ left: Math.max(4, textPos.x), top: Math.max(4, textPos.y - 40), maxWidth: "100%" }}>
            <div className="flex gap-1.5 shadow-xl">
              <input
                autoFocus
                value={textInput}
                onChange={(e) => {
                  setTextInput(e.target.value);
                  setTextError(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && addText()}
                placeholder="Type text…"
                maxLength={300}
                aria-label="Text for the board"
                className="border border-brand bg-white px-2 py-1 text-sm text-black outline-none"
                style={{ color }}
              />
              <button type="button" onClick={addText} className="bg-brand px-3 py-1 text-sm font-semibold text-on-brand">
                Add
              </button>
              <button type="button" onClick={() => setTextPos(null)} className="grid w-8 place-items-center bg-white text-black" aria-label="Cancel">
                <X className="size-4" />
              </button>
            </div>
            {textError && <p className="bg-white px-2 py-1 text-xs font-medium text-danger" role="alert">{textError}</p>}
          </div>
        )}
        </div>
        </div>

        {/* The privacy alert in full, at the foot of the board (the toolbar line is too short for it, and the
            top is where people write). */}
        {privacyAlert && (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-3" role="alert" data-board-alert>
            <div className="max-w-xl bg-danger px-4 py-3 text-sm text-white shadow-2xl">
              <p className="font-bold">TutorLink Privacy Protection Alert!</p>
              <p className="mt-0.5">{pasteMsg.replace(/^TutorLink Privacy Protection Alert! /, "")}</p>
            </div>
          </div>
        )}

        {canDraw && tool === "select" && !selBox && (
          <div className="pointer-events-none absolute left-1/2 top-3 z-10 -translate-x-1/2 bg-night/85 px-3 py-1 text-xs text-white">Click a picture to move or resize it</div>
        )}

        {!canDraw && (
          <div className="absolute right-3 top-3 z-20 flex items-center gap-2">
            {pasteMsg && (
              <span className="max-w-[16rem] truncate bg-surface/95 px-2 py-1 text-xs text-live shadow" role="status" title={pasteMsg}>
                {pasteMsg}
              </span>
            )}
            <span className="pointer-events-none flex h-8 items-center gap-1 border border-warning/40 bg-warning-50 px-3 text-xs font-medium text-ink">
              <Eye className="size-3.5" aria-hidden /> View only
            </span>
            {saveMenu("viewer")}
          </div>
        )}
      </div>

      {/* Pages and zoom: a bar under the board on a phone, so they never cover it; on its corners elsewhere. */}
      <div className="flex shrink-0 items-center border-t border-line bg-surface md:contents short:contents">
        {/* Pages: whoever can draw turns them for everyone; the others see where they are. */}
        {(canDraw || pages > 1) && (
          <div className="z-10 flex items-center gap-1 px-1 py-1 text-xs text-ink md:absolute md:bottom-3 md:left-3 md:border md:border-line md:bg-surface/95 md:shadow-lg short:absolute short:bottom-1 short:left-1 short:bg-surface/95" data-board-pages="">
            {canDraw && (
              <button type="button" onClick={() => goPage(page - 1)} disabled={page === 0} className="grid size-7 place-items-center hover:bg-sunken disabled:opacity-35" aria-label="Previous page">
                <ChevronLeft className="size-4" />
              </button>
            )}
            <span className="px-1 font-medium tabular-nums" aria-live="polite">
              Page {page + 1} of {pages}
            </span>
            {canDraw && (
              <>
                <button type="button" onClick={() => goPage(page + 1)} disabled={page >= pages - 1} className="grid size-7 place-items-center hover:bg-sunken disabled:opacity-35" aria-label="Next page">
                  <ChevronRight className="size-4" />
                </button>
                <button type="button" onClick={addPage} className="grid size-7 place-items-center hover:bg-sunken" aria-label="New page" title="New page">
                  <Plus className="size-4" />
                </button>
              </>
            )}
            {isHost && (
              <>
                <span className="mx-0.5 h-5 w-px bg-line" />
                <div className="relative">
                  <button type="button" onClick={() => setPaperOpen((v) => !v)} className="h-7 px-2 hover:bg-sunken" aria-expanded={paperOpen} title="Paper: plain, squared or lined">
                    {PAPERS.find((x) => x.key === paper)?.label} ▾
                  </button>
                  {paperOpen && (
                    <div className="absolute bottom-9 left-0 w-28 border border-line bg-surface shadow-xl">
                      {PAPERS.map((x) => (
                        <button
                          key={x.key}
                          type="button"
                          onClick={() => {
                            setPaperOpen(false);
                            sendMeta({ paper: x.key });
                          }}
                          className={cn("flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-sunken", paper === x.key && "text-brand")}
                        >
                          {x.label}
                          {paper === x.key && <Check className="ml-auto size-3.5" aria-hidden />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* This screen's own view of the sheet. */}
        <div className="z-10 ml-auto flex items-center text-xs text-ink md:absolute md:bottom-3 md:right-3 md:border md:border-line md:bg-surface/95 md:shadow-lg short:absolute short:bottom-1 short:right-1" data-board-zoom="">
          <button type="button" onClick={() => zoomTo(ZOOMS[Math.max(0, ZOOMS.indexOf(zoom) - 1)])} disabled={zoom === ZOOMS[0]} className="grid size-8 place-items-center hover:bg-sunken disabled:opacity-35" aria-label="Zoom out">
            <ZoomOut className="size-4" />
          </button>
          <span className="w-10 text-center font-medium tabular-nums" aria-live="polite">{zoom * 100}%</span>
          <button
            type="button"
            onClick={() => zoomTo(ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom) + 1)])}
            disabled={zoom === ZOOMS[ZOOMS.length - 1]}
            className="grid size-8 place-items-center hover:bg-sunken disabled:opacity-35"
            aria-label="Zoom in"
            title="Zoom in (only on your screen). Move the board by scrolling, or with two fingers."
          >
            <ZoomIn className="size-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
