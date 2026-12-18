import { useEffect } from "react";
import type { WarehouseVideo } from "../../shared/contracts";
import { armIosDownloads, drainIosMedia, hasIosCache, saveIosPosition } from "./ios-media";
import { mediaLink, subscribeMediaLink } from "./media-network";
import { buildProgressivePrefetchPlan, getActivePlaybackPosition } from "./video-accelerator";

export function useIosMedia(items: readonly WarehouseVideo[], index: number, enabled: boolean) {
  useEffect(() => {
    if (!hasIosCache() || !enabled) return;
    const video = items[index];
    if (!video) return;
    const position = () => getActivePlaybackPosition(video.key);
    const save = () => saveIosPosition(items, index, position());
    // Prepare before suspension. A visibilitychange callback alone can be too late
    // for a round trip through the WebView, service worker and native delegate.
    const prepare = () => {
      if (document.hidden) return;
      const link = mediaLink();
      const plan = link === "save"
        ? null
        : buildProgressivePrefetchPlan(items, index, {
            isHidden: true,
            limited: link === "limited",
            next1Ready: true,
            activeCurrentTimeSec: position(),
          });
      void armIosDownloads(plan);
    };
    const visibility = () => (document.hidden ? save() : prepare());
    // Wait for native cookie validation before pulling any staged bytes.
    window.addEventListener("rub:cache:ready", drainIosMedia);
    prepare();
    const unsubscribe = subscribeMediaLink(prepare);
    const refresh = window.setInterval(prepare, 5000);
    const checkpoint = window.setInterval(save, 2000);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", save);
    navigator.serviceWorker?.addEventListener("controllerchange", prepare);
    return () => {
      unsubscribe();
      clearInterval(refresh);
      clearInterval(checkpoint);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("rub:cache:ready", drainIosMedia);
      navigator.serviceWorker?.removeEventListener("controllerchange", prepare);
      // A hidden feed can rerank while iOS is taking ownership of the plan.
      if (!document.hidden) void armIosDownloads(null);
    };
  }, [enabled, index, items]);
}
