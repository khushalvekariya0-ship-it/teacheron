import "server-only";
import { openStored, TYPE_BY_EXT, type Bucket } from "./media";

/*
 * Sends a stored file (disk or MongoDB), with byte ranges (videos can be skipped through) and the right content type.
 * Files are never shown as web pages from this site's address: unknown types download, and
 * X-Content-Type-Options stops browsers from guessing.
 */
export async function sendFile(request: Request, bucket: Bucket, path: string, opts: { cache: string; download?: string }): Promise<Response> {
  const info = await openStored(bucket, path);
  if (!info) return new Response("Not found", { status: 404 });
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const type = TYPE_BY_EXT[ext] ?? "application/octet-stream";
  const inline = /^(image\/(jpeg|png|webp|gif)|video\/|application\/pdf$|text\/plain$)/.test(type);
  const headers = new Headers({
    "Content-Type": type === "text/plain" ? "text/plain; charset=utf-8" : type,
    "Accept-Ranges": "bytes",
    "Cache-Control": opts.cache,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Content-Disposition": `${inline && !opts.download ? "inline" : "attachment"}${opts.download ? `; filename*=UTF-8''${encodeURIComponent(opts.download)}` : ""}`,
    "Last-Modified": info.modified.toUTCString(),
  });
  const size = info.size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    start = Math.max(0, start);
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    if (request.method === "HEAD") return new Response(null, { status: 206, headers });
    return new Response(info.stream(start, end), { status: 206, headers });
  }
  headers.set("Content-Length", String(size));
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  return new Response(info.stream(), { status: 200, headers });
}
