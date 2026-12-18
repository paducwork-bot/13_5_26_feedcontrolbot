import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_PLAYBACK_PREFERENCES,
  type PlaybackPreferences,
  type PlaybackPreferencesPatch,
  playbackPreferencesSchema,
} from "../../shared/contracts";
import { api } from "./api";
import { peekBootstrapData } from "./video-accelerator";

const STORAGE_PREFIX = "rub_playback_prefs_v1";

function storageKeyFor(userId?: string | null): string {
  return `${STORAGE_PREFIX}:${userId || "owner"}`;
}

export function loadLocalPlaybackPreferences(userId?: string | null): PlaybackPreferences {
  try {
    const raw = window.localStorage.getItem(storageKeyFor(userId));
    if (!raw) return { ...DEFAULT_PLAYBACK_PREFERENCES };
    const parsed = playbackPreferencesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { ...DEFAULT_PLAYBACK_PREFERENCES };
  } catch {
    return { ...DEFAULT_PLAYBACK_PREFERENCES };
  }
}

export function saveLocalPlaybackPreferences(
  prefs: PlaybackPreferences,
  userId?: string | null,
): void {
  try {
    window.localStorage.setItem(storageKeyFor(userId), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function resolveInitialPlaybackPreferences(userId?: string | null): PlaybackPreferences {
  const boot = peekBootstrapData();
  if (boot?.playbackPreferences && (!userId || boot.auth.user?.userId === userId)) {
    return boot.playbackPreferences;
  }
  return loadLocalPlaybackPreferences(userId);
}

export function usePlaybackPreferences(userId?: string | null) {
  const [preferences, setPreferences] = useState<PlaybackPreferences>(() =>
    resolveInitialPlaybackPreferences(userId),
  );
  const pendingPatchRef = useRef<PlaybackPreferencesPatch>({});
  const flushTimerRef = useRef<number | null>(null);
  const editSeqRef = useRef(0);
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const flushToServer = useCallback((keepalive = false) => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const patch = pendingPatchRef.current;
    pendingPatchRef.current = {};
    if (Object.keys(patch).length === 0) return;
    void api.updatePlaybackPreferences(patch, { keepalive }).catch(() => {
      // Keep localStorage copy intact even if server sync fails transiently
    });
  }, []);

  useEffect(() => {
    flushToServer(true);
    setPreferences(loadLocalPlaybackPreferences(userId));
    const boot = peekBootstrapData();
    if (
      boot?.playbackPreferences &&
      (!userId || boot.auth.user?.userId === userId)
    ) {
      setPreferences(boot.playbackPreferences);
      saveLocalPlaybackPreferences(boot.playbackPreferences, userId);
      return;
    }
    const fetchSeq = editSeqRef.current;
    const controller = new AbortController();
    api
      .playbackPreferences(controller.signal)
      .then((remote) => {
        if (controller.signal.aborted) return;
        if (editSeqRef.current !== fetchSeq || Object.keys(pendingPatchRef.current).length > 0) {
          return;
        }
        setPreferences(remote);
        saveLocalPlaybackPreferences(remote, userId);
      })
      .catch(() => {
        // Offline / unauthenticated fallback stays on localStorage copy
      });
    return () => controller.abort();
  }, [flushToServer, userId]);

  useEffect(() => {
    const onPageHide = () => flushToServer(true);
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushToServer(true);
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flushToServer(true);
    };
  }, [flushToServer]);

  const updatePreferences = useCallback(
    (patch: PlaybackPreferencesPatch) => {
      editSeqRef.current += 1;
      setPreferences((prev) => {
        const merged = playbackPreferencesSchema.parse({ ...prev, ...patch });
        saveLocalPlaybackPreferences(merged, userIdRef.current);
        return merged;
      });
      pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
      flushTimerRef.current = window.setTimeout(() => flushToServer(false), 180);
    },
    [flushToServer],
  );

  const setMuted = useCallback(
    (muted: boolean) => updatePreferences({ muted }),
    [updatePreferences],
  );
  const setVolume = useCallback(
    (volume: number) =>
      updatePreferences({ volume: Math.max(0, Math.min(1, Number(volume.toFixed(2)))) }),
    [updatePreferences],
  );
  const setPlaybackRate = useCallback(
    (playbackRate: number) => updatePreferences({ playbackRate }),
    [updatePreferences],
  );
  const setAutoNext = useCallback(
    (autoNext: boolean) => updatePreferences({ autoNext }),
    [updatePreferences],
  );
  const setCleanView = useCallback(
    (cleanView: boolean) => updatePreferences({ cleanView }),
    [updatePreferences],
  );

  return {
    preferences,
    updatePreferences,
    setMuted,
    setVolume,
    setPlaybackRate,
    setAutoNext,
    setCleanView,
  };
}
