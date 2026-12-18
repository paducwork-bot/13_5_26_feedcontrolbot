// AAC can start slightly before the first video frame. Align an untouched
// HLS prebuffer before play so hls.js needn't skip the gap during the swipe.
export function alignHlsPreview(video: HTMLVideoElement): void {
  if (!video.paused || !video.muted || video.seeking || video.currentTime !== 0) return;
  const ranges = video.buffered;
  if (!ranges.length) return;
  const start = ranges.start(0);
  if (start > 0 && start <= 0.2 && ranges.end(0) > start + 0.001) {
    video.currentTime = start + 0.001;
  }
}

// The active player takes over the same element at the midpoint. On reversal
// restore the old position, including the position of a previously seen clip.
export function startSwipePreview(video: HTMLVideoElement, isActive: () => boolean) {
  const page = video.ownerDocument;
  if (
    isActive() ||
    page.hidden ||
    !video.paused ||
    !video.muted ||
    video.ended ||
    video.error ||
    video.readyState < 3
  )
    return;

  const position = video.currentTime;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(limit);
    page.removeEventListener("visibilitychange", stop);
    if (isActive()) return;
    video.pause();
    if (video.readyState >= 1 && !video.error && video.currentTime !== position) {
      video.currentTime = position;
    }
  };
  // A stationary finger must not consume the beginning of the next clip.
  const limit = setTimeout(stop, 300);
  page.addEventListener("visibilitychange", stop);
  void video.play().catch(stop);
  return stop;
}
