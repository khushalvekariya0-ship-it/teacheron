import { parseIntroVideo } from "@/lib/video";

/**
 * A URL a <video> element can play for a stored intro-video value (uploads and direct file links). Kept apart
 * from ./IntroVideoPlayer.tsx, whose upload field tutor cards and intros don't need.
 */
export function usePlayableVideoUrl(value: string | undefined): { url: string | null; loading: boolean } {
  const src = parseIntroVideo(value);
  return { url: src?.kind === "file" ? src.url : null, loading: false };
}
