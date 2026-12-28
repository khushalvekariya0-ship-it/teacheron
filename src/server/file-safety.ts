import "server-only";
import { connect } from "node:net";
import { inflateSync } from "node:zlib";
import { env } from "./env";

/*
 * Every uploaded file is checked before it is stored (PUT /api/storage/upload), whoever it is for: ID documents and
 * job attachments too, which the contact-detail check (./scan.ts) never opens.
 *
 *   1. The first bytes must match the type the upload was allowed for, so a program renamed to .pdf is refused.
 *   2. Documents that can run something when opened are refused: PDFs with JavaScript, a "launch" action or files
 *      inside them, and Word files with macros, embedded objects or a template fetched from elsewhere.
 *   3. With CLAMAV_HOST set, a ClamAV server also looks for known viruses. If it doesn't answer, the file is refused
 *      rather than let through. Without it, 1 and 2 still run, but a known virus hidden in some other way isn't found.
 *
 * Returns the sentence to show the person, or null when the file is fine.
 */

const RENAMED = "That file's contents don't match its type. Save it again as a PDF, image or Word (.docx) file and upload that.";
const ACTIVE_PDF = "This PDF contains scripts or attached files, which aren't allowed. Print it to a new PDF and upload that.";
const ACTIVE_WORD = "This Word file contains macros or embedded files, which aren't allowed. Save it as a PDF and upload that.";
const VIRUS = "This file was refused because it looks harmful. Check your device for viruses.";
const NOT_CHECKED = "We couldn't check this file for viruses right now. Please try again in a few minutes.";

const text = (b: Buffer, from: number, to: number) => b.toString("latin1", from, to);
const startsWith = (b: Buffer, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);

const LOOKS_LIKE: Record<string, (b: Buffer) => boolean> = {
  "image/jpeg": (b) => startsWith(b, 0xff, 0xd8, 0xff),
  "image/png": (b) => startsWith(b, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
  "image/webp": (b) => text(b, 0, 4) === "RIFF" && text(b, 8, 12) === "WEBP",
  "image/heic": (b) => text(b, 4, 8) === "ftyp",
  "video/mp4": (b) => text(b, 4, 8) === "ftyp",
  // Older QuickTime files start with one of these instead of "ftyp".
  "video/quicktime": (b) => ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].includes(text(b, 4, 8)),
  "video/webm": (b) => startsWith(b, 0x1a, 0x45, 0xdf, 0xa3),
  "application/pdf": (b) => b.subarray(0, 1024).includes("%PDF-"),
  "application/msword": (b) => startsWith(b, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (b) => startsWith(b, 0x50, 0x4b, 0x03, 0x04),
  // Plain text has no zero bytes, except in UTF-16 (which says so at its start).
  "text/plain": (b) => startsWith(b, 0xff, 0xfe) || startsWith(b, 0xfe, 0xff) || !b.includes(0),
};

/* ─── PDF ───────────────────────────────────────────────────────────────────── */

/** Names in a PDF can be written with codes: /J#61vaScript is /JavaScript. */
const decodeNames = (s: string) => s.replace(/#([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const PDF_ACTIVE = /\/(?:JavaScript|JS|Launch|EmbeddedFiles?|RichMedia)(?![A-Za-z0-9_.-])/;
const MAX_UNPACKED = 40 * 1024 * 1024;

/**
 * Whether a PDF can run something. Only the PDF's own structure is read: page contents and pictures are skipped
 * (their compressed bytes can spell anything), while packed groups of objects are unpacked, since names hide there.
 */
export function pdfIsActive(b: Buffer): boolean | "unreadable" {
  const s = b.toString("latin1");
  let budget = MAX_UNPACKED;
  let at = 0;
  let outside = "";
  for (;;) {
    const m = s.indexOf("stream", at);
    if (m < 0) break;
    const dict = s.slice(at, m);
    outside += `${dict}\n`;
    const start = s[m + 6] === "\r" && s[m + 7] === "\n" ? m + 8 : s[m + 6] === "\n" || s[m + 6] === "\r" ? m + 7 : -1;
    if (start < 0) {
      at = m + 6;
      continue;
    }
    const end = s.indexOf("endstream", start);
    if (end < 0) {
      outside += s.slice(start);
      at = s.length;
      break;
    }
    const own = decodeNames(dict.slice(dict.lastIndexOf(" obj") + 1));
    if (/\/ObjStm(?![A-Za-z])/.test(own)) {
      if (/\/Filter/.test(own)) {
        try {
          const raw = inflateSync(b.subarray(start, end), { maxOutputLength: Math.max(1, budget) });
          budget -= raw.length;
          outside += `${raw.toString("latin1")}\n`;
        } catch {
          return "unreadable";
        }
      } else outside += `${s.slice(start, end)}\n`;
    }
    at = end + 9;
  }
  outside += s.slice(at);
  return PDF_ACTIVE.test(decodeNames(outside));
}

/* ─── Word ──────────────────────────────────────────────────────────────────── */

/** File names listed in a .docx (a zip): the central directory at its end. Null when it can't be read. */
function zipEntries(b: Buffer): { name: string; at: number; size: number; method: number }[] | null {
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > b.length) return null;
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLength = b.readUInt16LE(p + 28);
    out.push({ name: b.toString("utf8", p + 46, p + 46 + nameLength), method: b.readUInt16LE(p + 10), size: b.readUInt32LE(p + 20), at: b.readUInt32LE(p + 42) });
    p += 46 + nameLength + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  return out;
}

export function wordIsActive(b: Buffer): boolean | "unreadable" {
  const entries = zipEntries(b);
  if (!entries?.some((e) => e.name === "word/document.xml")) return "unreadable";
  return entries.some((e) => /vbaProject|vbaData|\.(bin|exe|dll|js|vbs|scr|bat|cmd|ps1)$|^word\/(embeddings|activeX)\//i.test(e.name) && !/^word\/printerSettings\//i.test(e.name));
}

/** Old .doc files keep macros in a part called "Macros" or "_VBA_PROJECT" (names are stored as UTF-16). */
const oldWordIsActive = (b: Buffer) => ["_VBA_PROJECT", "Macros"].some((name) => b.includes(Buffer.from(name, "utf16le")));

/* ─── ClamAV ────────────────────────────────────────────────────────────────── */

/** Asks a ClamAV server (clamd's INSTREAM command). */
export function clamScan(b: Buffer, host: string, port: number, timeoutMs = 25_000): Promise<"clean" | "virus" | "no_answer"> {
  return new Promise((resolve) => {
    let answer = "";
    const socket = connect({ host, port });
    const done = (r: "clean" | "virus" | "no_answer") => {
      socket.destroy();
      resolve(r);
    };
    socket.setTimeout(timeoutMs, () => done("no_answer"));
    socket.on("error", () => done("no_answer"));
    socket.on("connect", () => {
      const length = (n: number) => {
        const x = Buffer.alloc(4);
        x.writeUInt32BE(n);
        return x;
      };
      socket.write("zINSTREAM\0");
      for (let i = 0; i < b.length; i += 65_536) {
        const part = b.subarray(i, i + 65_536);
        socket.write(length(part.length));
        socket.write(part);
      }
      socket.write(length(0));
    });
    socket.on("data", (d) => (answer += d.toString("utf8")));
    socket.on("close", () => resolve(/\bFOUND\b/.test(answer) ? "virus" : /\bOK\b/.test(answer) ? "clean" : "no_answer"));
  });
}

/** The harmless file every virus scanner agrees to report, for testing that the check runs. */
const TEST_VIRUS = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("");

export async function fileProblem(bytes: Buffer, type: string): Promise<string | null> {
  if (!LOOKS_LIKE[type]?.(bytes)) return RENAMED;
  if (bytes.includes(TEST_VIRUS)) return VIRUS;
  if (type === "application/pdf") {
    const active = pdfIsActive(bytes);
    if (active === "unreadable") return "This PDF couldn't be checked. If it has a password, remove it, then save it again and upload that.";
    if (active) return ACTIVE_PDF;
  }
  if (type.endsWith("wordprocessingml.document")) {
    const active = wordIsActive(bytes);
    if (active === "unreadable") return RENAMED;
    if (active) return ACTIVE_WORD;
  }
  if (type === "application/msword" && oldWordIsActive(bytes)) return ACTIVE_WORD;
  if (env.clamavHost) {
    const r = await clamScan(bytes, env.clamavHost, env.clamavPort);
    if (r === "virus") return VIRUS;
    if (r === "no_answer") {
      console.error("[file-safety] ClamAV didn't answer");
      return NOT_CHECKED;
    }
  }
  return null;
}
