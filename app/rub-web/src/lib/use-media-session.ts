import { useEffect, useRef } from "react";
import type { WarehouseVideo } from "../../shared/contracts";
import { platformName } from "./format";

export interface UseMediaSessionOptions {
  active: boolean;
  video: WarehouseVideo;
  playing: boolean;
  onPlay?: () => void;
  onPause?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSeekBackward?: () => void;
  onSeekForward?: () => void;
}

/**
 * Integrates active playback with iOS Control Center / Dynamic Island / Lock Screen,
 * Android Media Notification, macOS Now Playing, Windows SMTC, and Bluetooth/AirPods buttons.
 */
export function useMediaSession({
  active,
  video,
  playing,
  onPlay,
  onPause,
  onPrev,
  onNext,
  onSeekBackward,
  onSeekForward,
}: UseMediaSessionOptions): void {
  const callbacksRef = useRef({
    onPlay,
    onPause,
    onPrev,
    onNext,
    onSeekBackward,
    onSeekForward,
  });
  callbacksRef.current = {
    onPlay,
    onPause,
    onPrev,
    onNext,
    onSeekBackward,
    onSeekForward,
  };

  useEffect(() => {
    if (!active || typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return undefined;
    }
    const ms = navigator.mediaSession;
    const poster = video.posterUrl ?? video.slides[0]?.imageUrl ?? null;
    if (typeof MediaMetadata !== "undefined") {
      try {
        ms.metadata = new MediaMetadata({
          title: video.title,
          artist: `@${video.creator}`,
          album: `Rub · ${platformName(video.platform)}`,
          artwork: poster ? [{ src: poster }] : [],
        });
      } catch {
        // Ignore unsupported MediaMetadata shapes
      }
    }

    const setHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Some browsers do not support every MediaSession action
      }
    };

    setHandler("play", () => callbacksRef.current.onPlay?.());
    setHandler("pause", () => callbacksRef.current.onPause?.());
    setHandler(
      "previoustrack",
      callbacksRef.current.onPrev ? () => callbacksRef.current.onPrev?.() : null,
    );
    setHandler(
      "nexttrack",
      callbacksRef.current.onNext ? () => callbacksRef.current.onNext?.() : null,
    );
    setHandler(
      "seekbackward",
      callbacksRef.current.onSeekBackward ? () => callbacksRef.current.onSeekBackward?.() : null,
    );
    setHandler(
      "seekforward",
      callbacksRef.current.onSeekForward ? () => callbacksRef.current.onSeekForward?.() : null,
    );

    return () => {
      setHandler("play", null);
      setHandler("pause", null);
      setHandler("previoustrack", null);
      setHandler("nexttrack", null);
      setHandler("seekbackward", null);
      setHandler("seekforward", null);
    };
  }, [active, video.creator, video.key, video.platform, video.posterUrl, video.slides, video.title]);

  useEffect(() => {
    if (!active || typeof navigator === "undefined" || !("mediaSession" in navigator)) {
      return;
    }
    try {
      navigator.mediaSession.playbackState = playing ? "playing" : "paused";
    } catch {
      // Ignore playbackState errors on older browsers
    }
  }, [active, playing]);
}
