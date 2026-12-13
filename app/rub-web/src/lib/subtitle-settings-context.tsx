import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DEFAULT_SUBTITLE_SETTINGS,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
  subtitleSettingsSchema,
} from "../../shared/contracts";
import { api } from "./api";
import { peekBootstrapData } from "./video-accelerator";

const STORAGE_PREFIX = "rub_subtitle_settings_v1";

function storageKeyFor(userId?: string | null): string {
  return `${STORAGE_PREFIX}:${userId || "owner"}`;
}

function loadLocalSettings(userId?: string | null): SubtitleSettings {
  try {
    const raw = window.localStorage.getItem(storageKeyFor(userId));
    if (!raw) return { ...DEFAULT_SUBTITLE_SETTINGS };
    const parsed = subtitleSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { ...DEFAULT_SUBTITLE_SETTINGS };
  } catch {
    return { ...DEFAULT_SUBTITLE_SETTINGS };
  }
}

function saveLocalSettings(settings: SubtitleSettings, userId?: string | null): void {
  try {
    window.localStorage.setItem(storageKeyFor(userId), JSON.stringify(settings));
  } catch {
    // Ignore storage quota errors
  }
}

export interface SubtitleSettingsContextValue {
  settings: SubtitleSettings;
  updateSettings: (patch: SubtitleSettingsPatch) => void;
  resetSettings: () => void;
}

const SubtitleSettingsContext = createContext<SubtitleSettingsContextValue>({
  settings: DEFAULT_SUBTITLE_SETTINGS,
  updateSettings: () => {},
  resetSettings: () => {},
});

export function SubtitleSettingsProvider({
  userId,
  children,
}: {
  userId?: string | null;
  children: ReactNode;
}) {
  const [settings, setSettings] = useState<SubtitleSettings>(() => loadLocalSettings(userId));
  const pendingPatchRef = useRef<SubtitleSettingsPatch>({});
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
    void api.updateSubtitleSettings(patch, { keepalive }).catch(() => {
      // Optimistic local state stays intact even on transient network blip
    });
  }, []);

  useEffect(() => {
    // Flush any pending patch for the previous user before switching user context
    flushToServer(true);
    setSettings(loadLocalSettings(userId));
    const boot = peekBootstrapData();
    if (
      boot?.subtitleSettings &&
      (!userId || boot.auth.user?.userId === userId)
    ) {
      setSettings(boot.subtitleSettings);
      saveLocalSettings(boot.subtitleSettings, userId);
      return;
    }
    const fetchSeq = editSeqRef.current;
    const controller = new AbortController();
    api
      .subtitleSettings(controller.signal)
      .then((remote) => {
        if (controller.signal.aborted) return;
        // Never let an in-flight initial GET overwrite a newer local toggle
        if (editSeqRef.current !== fetchSeq || Object.keys(pendingPatchRef.current).length > 0) {
          return;
        }
        setSettings(remote);
        saveLocalSettings(remote, userId);
      })
      .catch(() => {
        // Offline or unauthenticated fallback stays on localStorage copy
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

  const updateSettings = useCallback(
    (patch: SubtitleSettingsPatch) => {
      editSeqRef.current += 1;
      setSettings((prev) => {
        const merged = subtitleSettingsSchema.parse({ ...prev, ...patch });
        saveLocalSettings(merged, userIdRef.current);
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

  const resetSettings = useCallback(() => {
    updateSettings({ ...DEFAULT_SUBTITLE_SETTINGS });
  }, [updateSettings]);

  const value = useMemo(
    () => ({ settings, updateSettings, resetSettings }),
    [resetSettings, settings, updateSettings],
  );

  return (
    <SubtitleSettingsContext.Provider value={value}>
      {children}
    </SubtitleSettingsContext.Provider>
  );
}

export function useSubtitleSettings(): SubtitleSettingsContextValue {
  return useContext(SubtitleSettingsContext);
}
