import jsQR from "jsqr";
import { judge, numbersInPicture } from "@/lib/handwriting/digits";

/*
 * What this browser itself reads on a picture of the shared screen: a handwritten phone number and a QR code. It
 * runs in the background (pictureReader.worker.ts, started by pictureReader.ts).
 */

export interface PictureRead {
  /** A handwritten phone number's digits. */
  phone: string | null;
  /** A QR code: what it holds, and the rows it's on. */
  code: { text: string; top: number; bottom: number } | null;
}

export async function readPicture(px: ImageData, handwriting: boolean): Promise<PictureRead> {
  let phone: string | null = null;
  let code: PictureRead["code"] = null;
  if (handwriting) {
    try {
      phone = (await numbersInPicture(px)).find((n) => judge(n) === "phone")?.digits ?? null;
    } catch {
      // not read: the server still reads the printed text
    }
  }
  try {
    const found = jsQR(px.data, px.width, px.height);
    if (found?.data) {
      const { topLeftCorner: a, topRightCorner: b, bottomLeftCorner: c, bottomRightCorner: d } = found.location;
      const ys = [a.y, b.y, c.y, d.y];
      code = { text: found.data, top: Math.min(...ys), bottom: Math.max(...ys) };
    }
  } catch {
    // no readable code
  }
  return { phone, code };
}
