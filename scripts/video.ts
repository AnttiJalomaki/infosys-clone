import { createHash } from "node:crypto";
import type { Frame } from "playwright-core";
import { keyFor } from "../src/mirror/urls";

// A metadata-only player shows how far its current connection has buffered.
// Exercise the real player and rewind it before comparing its controls at rest.
export async function checkVideos(frame: Frame) {
  const players = await frame
    .locator('video[controls][preload="metadata"]:not([autoplay]):not([loop]):not([poster])')
    .all();
  if (players.length) await frame.page().bringToFront();
  const results = [];
  for (const player of players) {
    const result = await player.evaluate(async (element) => {
      const video = element as HTMLVideoElement;
      const url = video.currentSrc;
      if (video.error) return { url, error: video.error.code };
      function transition(event: string, start: () => void | Promise<void>, timeout: number) {
        return new Promise<void>((resolve, reject) => {
          const events = new AbortController();
          function finish(reason?: unknown) {
            clearTimeout(timer);
            events.abort();
            if (reason) reject(reason);
            else resolve();
          }
          const timer = setTimeout(
            () => finish(new Error("Timed out waiting for video " + event + " at " + url)),
            timeout,
          );
          video.addEventListener(event, () => finish(), { signal: events.signal });
          video.addEventListener("error", () => finish(new Error("Video failed at " + url)), {
            signal: events.signal,
          });
          Promise.resolve().then(start).catch(finish);
        });
      }
      if (!video.readyState) await transition("loadedmetadata", () => {}, 45_000);
      const { duration, videoWidth: width, videoHeight: height, muted, playbackRate } = video;
      if (
        !Number.isFinite(duration) || duration <= 0 ||
        !width || !height || !video.paused || video.currentTime !== 0
      )
        return { url: video.currentSrc, duration, width, height };
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d")!;
      function image() {
        context.drawImage(video, 0, 0);
        return canvas.toDataURL("image/png").split(",")[1];
      }
      async function seek(time: number) {
        await transition(
          "seeked",
          () => {
            video.currentTime = time;
          },
          45_000,
        );
        if (Math.abs(video.currentTime - time) > 0.1)
          throw new Error("Video seek did not reach " + time + " at " + url);
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        return image();
      }
      try {
        const beforePlayback = video.readyState >= video.HAVE_CURRENT_DATA ? image() : undefined;
        video.muted = true;
        video.playbackRate = 16;
        const playbackTime = Math.ceil((duration * 1000) / video.playbackRate);
        await transition("ended", () => video.play(), playbackTime + 90_000);
        video.playbackRate = playbackRate;
        // The last frame painted at accelerated playback can precede the
        // last encoded frame. Seek explicitly to each comparison position.
        const samples = {
          ...(beforePlayback && { beforePlayback }),
          middleFrame: await seek(duration / 2),
          lastFrame: await seek(duration),
          firstFrame: await seek(0),
        };
        return { url: video.currentSrc, duration, width, height, samples };
      } finally {
        video.pause();
        video.playbackRate = playbackRate;
        video.muted = muted;
      }
    });
    const { url, samples, ...details } = result;
    const hashes = Object.entries(samples ?? {}).map(([name, png]) => [
      name, createHash("sha256").update(Buffer.from(png, "base64")).digest("hex"),
    ]);
    results.push({
      key: url ? keyFor(new URL(url)) : "",
      ...details,
      ...Object.fromEntries(hashes),
    });
  }
  return results;
}
