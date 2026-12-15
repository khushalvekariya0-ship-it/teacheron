/*
 * The tutor's board from before class, carried into the live class. The practice board
 * (components/classroom/Whiteboard.tsx) has no edges and keeps its drawings in this browser; the live board is a
 * sheet of BOARD_W × BOARD_H whose points are fractions of it. The drawings are fitted onto one sheet.
 */

/** The live whiteboard's sheet, the same shape on every screen. Pen and text sizes are for this width. */
export const BOARD_W = 1280;
export const BOARD_H = 800;

/** The practice board's storage key in this browser. */
export const practiceKey = (roomId: string) => `tutorlink-board:${roomId}`;
const carriedKey = (roomId: string) => `tutorlink-board-carried:${roomId}`;

export interface CarriedStroke {
  tool: "pen" | "highlighter" | "line" | "rect" | "circle";
  color: string;
  size: number;
  pts: { x: number; y: number }[];
}

const COLORS: Record<string, string> = { ink: "#15140f", coral: "#d9502b", indigo: "#4b6b63", teal: "#2f7a6e", amber: "#c98a12", violet: "#6f5a83" };
const TOOLS: Record<string, CarriedStroke["tool"]> = { pen: "pen", highlighter: "highlighter", line: "line", rect: "rect", ellipse: "circle" };
const MARGIN = 40;
const MAX_PTS = 1200;

export function fitOntoSheet(strokes: { tool: string; color: string; size: number; points: number[] }[]): CarriedStroke[] {
  const good = strokes.filter((s) => s && TOOLS[s.tool] && Array.isArray(s.points) && s.points.length >= 2 && s.points.every((n) => Number.isFinite(n)));
  if (!good.length) return [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of good)
    for (let i = 0; i + 1 < s.points.length; i += 2) {
      x0 = Math.min(x0, s.points[i]);
      x1 = Math.max(x1, s.points[i]);
      y0 = Math.min(y0, s.points[i + 1]);
      y1 = Math.max(y1, s.points[i + 1]);
    }
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  // Never enlarged; made smaller only when it doesn't fit.
  const k = Math.min(1, (BOARD_W - 2 * MARGIN) / w, (BOARD_H - 2 * MARGIN) / h);
  const left = (BOARD_W - w * k) / 2;
  const top = (BOARD_H - h * k) / 2;
  return good.map((s) => {
    const step = Math.max(1, Math.ceil(s.points.length / 2 / MAX_PTS));
    const pts: { x: number; y: number }[] = [];
    const count = Math.floor(s.points.length / 2);
    for (let i = 0; i < count; i++) {
      if (i % step !== 0 && i !== count - 1) continue;
      pts.push({ x: (left + (s.points[2 * i] - x0) * k) / BOARD_W, y: (top + (s.points[2 * i + 1] - y0) * k) / BOARD_H });
    }
    if (pts.length === 1) pts.push({ ...pts[0] });
    return { tool: TOOLS[s.tool], color: COLORS[s.color] ?? COLORS.ink, size: Math.min(40, Math.max(1, s.size * k)), pts };
  });
}

/** What was drawn before class in this browser, once: after that the live board is the lesson's. */
export function takePracticeBoard(roomId: string): CarriedStroke[] {
  try {
    if (localStorage.getItem(carriedKey(roomId))) return [];
    const raw = localStorage.getItem(practiceKey(roomId));
    const strokes = raw ? ((JSON.parse(raw) as { strokes?: unknown }).strokes ?? []) : [];
    if (!Array.isArray(strokes) || !strokes.length) return [];
    localStorage.setItem(carriedKey(roomId), "1");
    return fitOntoSheet(strokes as Parameters<typeof fitOntoSheet>[0]).slice(0, 2000);
  } catch {
    return [];
  }
}
