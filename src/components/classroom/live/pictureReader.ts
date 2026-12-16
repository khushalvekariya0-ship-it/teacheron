import { readPicture, type PictureRead } from "./readPicture";

/*
 * Reads pictures of the shared screen (readPicture.ts) in the background, so the class page never stops for it; a
 * browser without workers reads on the page.
 */

export interface PictureReader {
  read: (px: ImageData, handwriting: boolean) => Promise<PictureRead>;
  close: () => void;
}

export function startPictureReader(): PictureReader {
  let worker: Worker | null = null;
  let seq = 0;
  const waiting = new Map<number, { px: ImageData; handwriting: boolean; done: (r: PictureRead) => void }>();
  const onThePage = () => {
    // The background reader couldn't start or stopped: what it was asked is read here, and everything after it.
    worker?.terminate();
    worker = null;
    for (const [id, w] of waiting) {
      waiting.delete(id);
      void readPicture(w.px, w.handwriting).then(w.done);
    }
  };
  try {
    worker = new Worker(new URL("./pictureReader.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<{ id: number; read: PictureRead }>) => {
      waiting.get(e.data.id)?.done(e.data.read);
      waiting.delete(e.data.id);
    };
    worker.onerror = onThePage;
  } catch {
    worker = null;
  }
  return {
    read: (px, handwriting) => {
      if (!worker) return readPicture(px, handwriting);
      return new Promise((done) => {
        const id = ++seq;
        waiting.set(id, { px, handwriting, done });
        worker!.postMessage({ id, px, handwriting });
      });
    },
    close: () => {
      worker?.terminate();
      worker = null;
      for (const w of waiting.values()) w.done({ phone: null, code: null });
      waiting.clear();
    },
  };
}
