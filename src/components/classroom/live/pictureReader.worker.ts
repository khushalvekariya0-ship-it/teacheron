import { readPicture } from "./readPicture";

/** The background side of pictureReader.ts: one picture in, what was read on it out. */
self.onmessage = (e: MessageEvent<{ id: number; px: ImageData; handwriting: boolean }>) => {
  const { id, px, handwriting } = e.data;
  void readPicture(px, handwriting).then((read) => self.postMessage({ id, read }));
};
