import {
  ChevronsLeft,
  ChevronsRight,
  Eye,
  EyeOff,
  MoveVertical,
  RotateCcw,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  resolveVideoTargetLanguage,
  type SubtitleCue,
  type SubtitleLookupResponse,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
  type SubtitleTimelineResponse,
} from "../../shared/contracts";
import { api } from "../lib/api";
import {
  findActiveCueIndex,
  findCueWordGloss,
  getSubtitleCueIndexAtTime,
  isTokenInSourcePhrase,
  shouldAutoPauseAfterCue,
  splitTextWithHighlight,
  tokenizeSubtitle,
} from "../lib/subtitle-tokenize";
import { type ActiveLookupState, SubtitleLookupPopover } from "./subtitle-lookup-popover";

const tokenLookupCache = new Map<string, SubtitleLookupResponse>();

export interface SubtitleOverlayProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  timeline: SubtitleTimelineResponse | null;
  loading: boolean;
  translating: boolean;
  error?: string;
  onRetry?: () => void;
  active: boolean;
  cleanView: boolean;
  landscapeFullscreen: boolean;
  settings: SubtitleSettings;
  onUpdateSettings: (patch: SubtitleSettingsPatch) => void;
  onActiveCueChange?: (cue: SubtitleCue | null, index: number) => void;
  onWarmWindow?: (currentTime: number, options?: { urgent?: boolean }) => void;
  onSubtitleInteraction?: (kind: "lookup" | "seek_back" | "seek_forward") => void;
}

export function SubtitleOverlay({
  videoRef,
  timeline,
  loading,
  translating,
  error,
  onRetry,
  active,
  cleanView,
  landscapeFullscreen,
  settings,
  onUpdateSettings,
  onActiveCueChange,
  onWarmWindow,
  onSubtitleInteraction,
}: SubtitleOverlayProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [activeCueIndex, setActiveCueIndex] = useState(-1);
  const [autoPausedCueId, setAutoPausedCueId] = useState<string | null>(null);
  const [spoilerRevealedCueId, setSpoilerRevealedCueId] = useState<string | null>(null);
  const [isDraggingPos, setIsDraggingPos] = useState(false);
  const [dragPosition, setDragPosition] = useState<number | null>(null);
  const [lookup, setLookup] = useState<ActiveLookupState | null>(null);

  const hoverPausedRef = useRef(false);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const lookupReqVersionRef = useRef(0);
  const lastTimeRef = useRef<number | undefined>(undefined);
  const lastCueRef = useRef<SubtitleCue | null>(null);
  const autoPausedIdRef = useRef<string | null>(null);
  autoPausedIdRef.current = autoPausedCueId;
  const activeCueIndexRef = useRef(-1);
  activeCueIndexRef.current = activeCueIndex;
  const lastWarmBucketRef = useRef(-1);

  const onActiveCueChangeRef = useRef(onActiveCueChange);
  onActiveCueChangeRef.current = onActiveCueChange;
  const onWarmWindowRef = useRef(onWarmWindow);
  onWarmWindowRef.current = onWarmWindow;

  const targetLang = resolveVideoTargetLanguage(settings);
  const cues = timeline?.cues ?? [];
  const activeCue = activeCueIndex >= 0 ? (cues[activeCueIndex] ?? null) : null;
  const effectivePosition = dragPosition ?? settings.videoSubtitlePosition;

  const clearHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  const resumeHoverPauseIfOwned = useCallback(() => {
    if (!hoverPausedRef.current) return;
    hoverPausedRef.current = false;
    if (settings.videoResumeAfterHover) {
      const el = videoRef.current;
      if (el && el.paused && !el.ended) {
        void el.play().catch(() => {});
      }
    }
  }, [settings.videoResumeAfterHover, videoRef]);

  const closeLookup = useCallback(() => {
    clearHoverCloseTimer();
    lookupReqVersionRef.current += 1;
    setLookup(null);
  }, [clearHoverCloseTimer]);

  // Reset transient state when video or timeline changes
  useEffect(() => {
    setActiveCueIndex(-1);
    setAutoPausedCueId(null);
    setSpoilerRevealedCueId(null);
    setLookup(null);
    hoverPausedRef.current = false;
    lastTimeRef.current = undefined;
    lastCueRef.current = null;
    lastWarmBucketRef.current = -1;
  }, [timeline?.videoKey, timeline?.trackIndex, timeline?.targetLanguage]);

  // Reset spoiler tap reveal whenever cue changes
  useEffect(() => {
    if (spoilerRevealedCueId && activeCue?.id !== spoilerRevealedCueId) {
      setSpoilerRevealedCueId(null);
    }
  }, [activeCue?.id, spoilerRevealedCueId]);

  // Clear auto-pause indicator when user turns off auto-pause
  useEffect(() => {
    if (!settings.videoPauseAfterSubtitle) {
      setAutoPausedCueId(null);
    }
  }, [settings.videoPauseAfterSubtitle]);

  // Dismiss pinned lookup on outside pointerdown or Escape
  useEffect(() => {
    if (!lookup?.pinned) return;
    const onOutside = (event: PointerEvent) => {
      if (overlayRef.current && !overlayRef.current.contains(event.target as Node | null)) {
        closeLookup();
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeLookup();
      }
    };
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [closeLookup, lookup?.pinned]);

  // Frame-accurate rAF cue synchronization + auto-pause-after-cue (mirrors OnlyDict SubtitleOverlay.ts)
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!active || !settings.enableVideoLearning || !videoEl || !timeline) {
      return;
    }

    let frameId: number | null = null;

    const tickOnce = () => {
      const shiftedTime = videoEl.currentTime + settings.videoSubtitleOffset;
      const idx = findActiveCueIndex(timeline.cues, shiftedTime);
      const cue = idx >= 0 ? (timeline.cues[idx] ?? null) : null;

      if (
        settings.videoPauseAfterSubtitle &&
        !autoPausedIdRef.current &&
        !videoEl.paused &&
        shouldAutoPauseAfterCue({
          cue: lastCueRef.current,
          currentTime: shiftedTime,
          previousTime: lastTimeRef.current,
        })
      ) {
        const endedCue = lastCueRef.current;
        if (endedCue) {
          const pauseSec = Math.max(0, endedCue.end - settings.videoSubtitleOffset);
          videoEl.currentTime = pauseSec;
          videoEl.pause();
          setAutoPausedCueId(endedCue.id);
        }
      }

      lastTimeRef.current = shiftedTime;
      if (cue) lastCueRef.current = cue;

      if (idx !== activeCueIndexRef.current) {
        activeCueIndexRef.current = idx;
        setActiveCueIndex(idx);
        onActiveCueChangeRef.current?.(cue, idx);
      }

      const warmBucket = Math.floor(Math.max(0, shiftedTime) / 8);
      if (warmBucket !== lastWarmBucketRef.current) {
        lastWarmBucketRef.current = warmBucket;
        onWarmWindowRef.current?.(shiftedTime);
      }
    };

    const scheduleFrame = () => {
      if (frameId !== null) return;
      const step = () => {
        frameId = null;
        tickOnce();
        if (!videoEl.paused) {
          frameId = window.requestAnimationFrame(step);
        }
      };
      frameId = window.requestAnimationFrame(step);
    };

    const onPlay = () => {
      setAutoPausedCueId(null);
      hoverPausedRef.current = false;
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      scheduleFrame();
    };
    const onSeeked = () => {
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      lastWarmBucketRef.current = -1;
      const shifted = videoEl.currentTime + settings.videoSubtitleOffset;
      onWarmWindowRef.current?.(shifted, { urgent: true });
      tickOnce();
      if (!videoEl.paused) scheduleFrame();
    };
    const onTimeUpdate = () => {
      if (frameId === null) tickOnce();
    };

    videoEl.addEventListener("play", onPlay);
    videoEl.addEventListener("playing", scheduleFrame);
    videoEl.addEventListener("seeked", onSeeked);
    videoEl.addEventListener("timeupdate", onTimeUpdate);

    tickOnce();
    if (!videoEl.paused) scheduleFrame();

    return () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("playing", scheduleFrame);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
    };
  }, [
    active,
    settings.enableVideoLearning,
    settings.videoPauseAfterSubtitle,
    settings.videoSubtitleOffset,
    timeline,
    videoRef,
  ]);

  const seekToCueIndex = useCallback(
    (index: number) => {
      const videoEl = videoRef.current;
      const target = cues[index];
      if (!videoEl || !target) return;
      setAutoPausedCueId(null);
      hoverPausedRef.current = false;
      lastTimeRef.current = undefined;
      lastCueRef.current = null;
      const prevSec = videoEl.currentTime;
      const targetSec = Math.max(0, target.start - settings.videoSubtitleOffset);
      videoEl.currentTime = targetSec;
      onSubtitleInteraction?.(targetSec <= prevSec + 0.25 ? "seek_back" : "seek_forward");
      void videoEl.play().catch(() => {});
    },
    [cues, onSubtitleInteraction, settings.videoSubtitleOffset, videoRef],
  );

  const getControlCueIndex = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || cues.length === 0) return -1;
    return getSubtitleCueIndexAtTime(cues, videoEl.currentTime + settings.videoSubtitleOffset);
  }, [cues, settings.videoSubtitleOffset, videoRef]);

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    const btn = event.currentTarget;
    const container = overlayRef.current;
    if (!container) return;
    try {
      btn.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events
    }

    const rect = container.getBoundingClientRect();
    const usableHeight = Math.max(120, rect.height * 0.68);
    const startY = event.clientY;
    const startPos = effectivePosition;
    let latestPos = startPos;
    setIsDraggingPos(true);

    const onMove = (moveEv: PointerEvent) => {
      const dy = startY - moveEv.clientY; // Upward drag increases bottom position %
      latestPos = Math.round(Math.max(0, Math.min(100, startPos + (dy / usableHeight) * 100)));
      setDragPosition(latestPos);
    };

    const onEnd = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
      btn.removeEventListener("lostpointercapture", onEnd);
      if (btn.hasPointerCapture(event.pointerId)) {
        try {
          btn.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore
        }
      }
      setIsDraggingPos(false);
      setDragPosition(null);
      onUpdateSettings({ videoSubtitlePosition: latestPos });
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
    btn.addEventListener("lostpointercapture", onEnd);
  };

  const triggerTokenLookup = useCallback(
    (wordText: string, cue: SubtitleCue, pinned: boolean) => {
      if (!settings.videoShowMiniDictionary && !pinned) return;
      onSubtitleInteraction?.("lookup");
      clearHoverCloseTimer();
      const sourceLang = timeline?.sourceLanguage || "auto";

      // Direction B (0ms instant): Read pre-aligned contextual gloss straight from the subtitle cue
      const cueGloss = findCueWordGloss(cue, wordText);
      if (cueGloss) {
        lookupReqVersionRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned,
          loading: false,
          result: {
            text: wordText,
            translation: cueGloss.meaning,
            pronunciation: cueGloss.pronunciation ?? null,
            detectedSourceLang: sourceLang === "auto" ? null : sourceLang,
            provider: "subtitle_align",
            matchedTranslationSpan: cueGloss.match ?? null,
            sourcePhrase: cueGloss.phrase ?? null,
            matchSource: "subtitle_context",
          },
        });
        return;
      }

      const cacheKey = `${sourceLang}:${targetLang}:${wordText.toLowerCase()}:${cue.text}:${cue.translation ?? ""}`;
      const cached = tokenLookupCache.get(cacheKey);
      if (cached) {
        lookupReqVersionRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned,
          loading: false,
          result: cached,
        });
        return;
      }

      const reqVer = ++lookupReqVersionRef.current;
      setLookup({
        text: wordText,
        cueId: cue.id,
        cueText: cue.text,
        cueTranslation: cue.translation,
        sourceLang,
        pinned,
        loading: true,
        result: null,
      });

      api
        .lookupSubtitleToken({
          text: wordText,
          context: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          targetLang,
        })
        .then((res) => {
          tokenLookupCache.set(cacheKey, res);
          if (lookupReqVersionRef.current !== reqVer) return;
          setLookup((prev) =>
            prev
              ? { ...prev, loading: false, result: res, error: undefined }
              : null,
          );
        })
        .catch(() => {
          if (lookupReqVersionRef.current !== reqVer) return;
          setLookup((prev) =>
            prev ? { ...prev, loading: false, error: "Chưa tra được từ này." } : null,
          );
        });
    },
    [
      clearHoverCloseTimer,
      onSubtitleInteraction,
      settings.videoShowMiniDictionary,
      targetLang,
      timeline?.sourceLanguage,
    ],
  );

  // If background cue alignment finishes while a lookup spinner is showing, resolve immediately
  useEffect(() => {
    if (!lookup?.loading || !activeCue || lookup.cueId !== activeCue.id) return;
    const gloss = findCueWordGloss(activeCue, lookup.text);
    if (!gloss) return;
    lookupReqVersionRef.current += 1;
    const sourceLang = timeline?.sourceLanguage || "auto";
    setLookup((prev) =>
      prev && prev.loading && prev.cueId === activeCue.id
        ? {
            ...prev,
            loading: false,
            error: undefined,
            result: {
              text: prev.text,
              translation: gloss.meaning,
              pronunciation: gloss.pronunciation ?? null,
              detectedSourceLang: sourceLang === "auto" ? null : sourceLang,
              provider: "subtitle_align",
              matchedTranslationSpan: gloss.match ?? null,
              sourcePhrase: gloss.phrase ?? null,
              matchSource: "subtitle_context",
            },
          }
        : prev,
    );
  }, [activeCue, lookup?.cueId, lookup?.loading, lookup?.text, timeline?.sourceLanguage]);

  const scheduleHoverLookupClose = useCallback(() => {
    clearHoverCloseTimer();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setLookup((prev) => (prev && !prev.pinned ? null : prev));
    }, 140);
  }, [clearHoverCloseTimer]);

  const tokens = useMemo(() => {
    if (!activeCue) return [];
    return tokenizeSubtitle(activeCue, timeline?.sourceLanguage);
  }, [activeCue, timeline?.sourceLanguage]);

  if (!active || !settings.enableVideoLearning) return null;

  const cuePronunciation = activeCue?.sourceTransliteration?.trim() || "";
  const cueTranslation = activeCue?.translation?.trim() || "";
  const showPronunciation = settings.videoShowPronunciation && Boolean(cuePronunciation);
  const showOriginal = settings.videoShowOriginal && Boolean(activeCue?.text);
  const showTranslation = settings.videoShowTranslation && Boolean(cueTranslation);
  const hasVisibleLines = showPronunciation || showOriginal || showTranslation;

  const isSpoilerHidden =
    settings.videoSpoilSub && Boolean(activeCue) && spoilerRevealedCueId !== activeCue?.id;
  const lineBg = `rgba(0, 0, 0, ${settings.videoSubtitleBackgroundOpacity.toFixed(2)})`;

  const currentControlIdx = getControlCueIndex();
  const canPrev = currentControlIdx > 0;
  const canRepeat = currentControlIdx >= 0;
  const canNext = currentControlIdx >= 0 && currentControlIdx < cues.length - 1;
  const autoPauseState = autoPausedCueId
    ? "paused"
    : settings.videoPauseAfterSubtitle
      ? "enabled"
      : "disabled";

  const overlayStyle = {
    "--od-pos-pct": `${effectivePosition}%`,
    "--od-font-size": `${settings.videoSubtitleFontSize}px`,
    "--od-line-bg": lineBg,
  } as CSSProperties;

  return (
    <div
      ref={overlayRef}
      className={[
        "od-subtitle-overlay",
        cleanView ? "is-clean-view" : "",
        landscapeFullscreen ? "is-landscape-fs" : "",
        isDraggingPos ? "is-moving" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={overlayStyle}
      aria-live="off"
    >
      {/* Desktop Edge Controls (left/right rails — exact OnlyDict SubtitleOverlay.ts layout) */}
      {settings.videoShowSubtitleControls && cues.length > 0 && (
        <div
          className={`od-edge-controls ${isDraggingPos ? "is-moving" : ""}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="od-control-rail od-control-rail-left">
            <button
              type="button"
              className="od-control-btn"
              disabled={!canPrev}
              aria-label="Quay lại câu phụ đề trước"
              title="Câu trước"
              onClick={() => seekToCueIndex(Math.max(0, getControlCueIndex() - 1))}
            >
              <ChevronsLeft size={21} />
            </button>
            <button
              type="button"
              className="od-control-btn"
              disabled={!canRepeat}
              aria-label="Tua lại câu phụ đề hiện tại"
              title="Nghe lại câu này"
              onClick={() => seekToCueIndex(getControlCueIndex())}
            >
              <RotateCcw size={19} />
            </button>
            <button
              type="button"
              className="od-control-btn"
              disabled={!canNext}
              aria-label="Chuyển tới câu phụ đề sau"
              title="Câu tiếp"
              onClick={() => seekToCueIndex(Math.min(cues.length - 1, getControlCueIndex() + 1))}
            >
              <ChevronsRight size={21} />
            </button>
          </div>

          <div className="od-control-rail od-control-rail-right">
            <button
              type="button"
              className="od-control-btn od-move-btn"
              aria-label="Kéo lên hoặc xuống để di chuyển phụ đề"
              title="Kéo lên/xuống đổi vị trí phụ đề"
              onPointerDown={handleDragPointerDown}
            >
              <MoveVertical size={20} />
            </button>
            <button
              type="button"
              className="od-control-btn od-auto-pause-btn"
              data-state={autoPauseState}
              aria-pressed={settings.videoPauseAfterSubtitle}
              aria-label={
                settings.videoPauseAfterSubtitle
                  ? "Tắt tự động dừng sau mỗi câu phụ đề"
                  : "Bật tự động dừng sau mỗi câu phụ đề"
              }
              title={
                settings.videoPauseAfterSubtitle
                  ? "Đang bật: Tự dừng sau mỗi câu"
                  : "Tự dừng sau mỗi câu phụ đề"
              }
              onClick={() => {
                setAutoPausedCueId(null);
                onUpdateSettings({
                  videoPauseAfterSubtitle: !settings.videoPauseAfterSubtitle,
                });
              }}
            >
              <svg viewBox="0 0 40 24" aria-hidden="true">
                <rect
                  className="od-switch-track"
                  x="3"
                  y="3"
                  width="34"
                  height="18"
                  rx="9"
                />
                <circle
                  className="od-switch-thumb"
                  cx={settings.videoPauseAfterSubtitle ? 28 : 12}
                  cy="12"
                  r="7"
                />
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Cue Layer (Pronunciation -> Original -> Translation + Lookup Popover + Mobile Cue Bar) */}
      <div className="od-cue-layer">
        {lookup && (
          <SubtitleLookupPopover
            lookup={lookup}
            onClose={closeLookup}
            onPointerEnter={clearHoverCloseTimer}
            onPointerLeave={() => {
              if (!lookup.pinned) scheduleHoverLookupClose();
            }}
          />
        )}

        {loading && !timeline && (
          <div className="od-video-line od-video-status">Đang tải phụ đề…</div>
        )}

        {!loading && !timeline && error && onRetry && (
          <button
            type="button"
            className="od-video-line od-video-status od-video-retry-btn"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
          >
            <RotateCcw size={12} />
            <span>Tải phụ đề chậm · Chạm để thử lại</span>
          </button>
        )}

        {hasVisibleLines && activeCue && (
          <div
            className={[
              "od-cue-stack",
              settings.videoSpoilSub ? "od-spoiler-active" : "",
              isSpoilerHidden ? "is-spoiler-masked" : "is-spoiler-revealed",
            ]
              .filter(Boolean)
              .join(" ")}
            tabIndex={settings.videoSpoilSub ? 0 : undefined}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (isSpoilerHidden) {
                setSpoilerRevealedCueId(activeCue.id);
                return;
              }
              if (settings.videoPauseOnClick) {
                const el = videoRef.current;
                if (el && !el.paused) {
                  hoverPausedRef.current = false;
                  el.pause();
                }
              }
            }}
          >
            {showPronunciation && (
              <p className="od-video-line od-video-pronunciation">
                <span className="od-spoil-content">{cuePronunciation}</span>
              </p>
            )}

            {showOriginal && (
              <p
                className="od-video-line od-video-original"
                onPointerEnter={(event) => {
                  if (event.pointerType !== "mouse") return;
                  if (settings.videoPauseOnHover) {
                    const el = videoRef.current;
                    if (el && !el.paused && !el.ended) {
                      el.pause();
                      hoverPausedRef.current = true;
                    }
                  }
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType !== "mouse") return;
                  if (!lookup?.pinned) scheduleHoverLookupClose();
                  if (!lookup?.pinned) resumeHoverPauseIfOwned();
                }}
              >
                <span className="od-spoil-content">
                  {(() => {
                    const nodes: React.ReactNode[] = [];
                    let cursor = 0;
                    tokens.forEach((tok) => {
                      if (tok.startChar > cursor) {
                        nodes.push(activeCue.text.slice(cursor, tok.startChar));
                      }
                      const isLookupCue = lookup?.cueId === activeCue.id;
                      const isLookupActive =
                        isLookupCue &&
                        lookup?.text.toLowerCase() === tok.text.toLowerCase();
                      const isPhrasePeer =
                        isLookupCue &&
                        !isLookupActive &&
                        isTokenInSourcePhrase(tok.text, lookup?.result?.sourcePhrase);
                      nodes.push(
                        <button
                          key={tok.id}
                          type="button"
                          className={[
                            "od-video-token",
                            isLookupActive ? "is-lookup-active" : "",
                            isPhrasePeer ? "is-phrase-peer" : "",
                          ]
                            .filter(Boolean)
                            .join(" ")}
                          onPointerEnter={(ev) => {
                            if (ev.pointerType !== "mouse") return;
                            if (!settings.videoShowMiniDictionary || lookup?.pinned) return;
                            if (isSpoilerHidden) return;
                            triggerTokenLookup(tok.text, activeCue, false);
                          }}
                          onPointerLeave={(ev) => {
                            if (ev.pointerType !== "mouse") return;
                            if (!lookup?.pinned) scheduleHoverLookupClose();
                          }}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (isSpoilerHidden) {
                              setSpoilerRevealedCueId(activeCue.id);
                              return;
                            }
                            if (settings.videoPauseOnClick) {
                              const el = videoRef.current;
                              if (el && !el.paused) {
                                hoverPausedRef.current = false;
                                el.pause();
                              }
                            }
                            triggerTokenLookup(tok.text, activeCue, true);
                          }}
                        >
                          {tok.text}
                        </button>,
                      );
                      cursor = tok.endChar;
                    });
                    if (cursor < activeCue.text.length) {
                      nodes.push(activeCue.text.slice(cursor));
                    }
                    return nodes;
                  })()}
                </span>
              </p>
            )}

            {showTranslation && (
              <p className="od-video-line od-video-translation">
                <span className="od-spoil-content">
                  {splitTextWithHighlight(
                    cueTranslation,
                    lookup?.cueId === activeCue.id
                      ? lookup.result?.matchedTranslationSpan
                      : null,
                  ).map((seg, idx) =>
                    seg.highlighted ? (
                      <mark key={idx} className="od-translation-highlight">
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={idx}>{seg.text}</span>
                    ),
                  )}
                </span>
              </p>
            )}

            {!showTranslation && translating && settings.videoShowTranslation && (
              <p className="od-video-line od-video-status">Đang dịch phụ đề…</p>
            )}

            {isSpoilerHidden && (
              <span className="od-spoiler-touch-hint" aria-hidden="true">
                <Eye size={12} /> Chạm để hiện phụ đề
              </span>
            )}
          </div>
        )}

        {/* Mobile Compact Cue Control Bar (touch-first adaptation of OnlyDict edge controls) */}
        {settings.videoShowSubtitleControls && cues.length > 0 && (
          <div
            className="od-mobile-cue-bar"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="od-mobile-cue-btn"
              disabled={!canPrev}
              aria-label="Câu phụ đề trước"
              onClick={() => seekToCueIndex(Math.max(0, getControlCueIndex() - 1))}
            >
              <ChevronsLeft size={16} />
            </button>
            <button
              type="button"
              className="od-mobile-cue-btn"
              disabled={!canRepeat}
              aria-label="Nghe lại câu hiện tại"
              onClick={() => seekToCueIndex(getControlCueIndex())}
            >
              <RotateCcw size={15} />
            </button>
            <button
              type="button"
              className="od-mobile-cue-btn"
              disabled={!canNext}
              aria-label="Câu phụ đề tiếp theo"
              onClick={() => seekToCueIndex(Math.min(cues.length - 1, getControlCueIndex() + 1))}
            >
              <ChevronsRight size={16} />
            </button>
            <span className="od-mobile-cue-divider" aria-hidden="true" />
            <button
              type="button"
              className="od-mobile-cue-btn od-move-btn"
              aria-label="Kéo đổi vị trí phụ đề"
              onPointerDown={handleDragPointerDown}
            >
              <MoveVertical size={15} />
            </button>
            <button
              type="button"
              className={`od-mobile-cue-btn ${settings.videoSpoilSub ? "is-active" : ""}`}
              aria-pressed={settings.videoSpoilSub}
              aria-label={settings.videoSpoilSub ? "Tắt chế độ che phụ đề" : "Bật chế độ che phụ đề"}
              onClick={() =>
                onUpdateSettings({ videoSpoilSub: !settings.videoSpoilSub })
              }
            >
              {settings.videoSpoilSub ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
            <button
              type="button"
              className={`od-mobile-cue-pill ${autoPauseState !== "disabled" ? "is-active" : ""} ${autoPauseState === "paused" ? "is-paused" : ""}`}
              aria-pressed={settings.videoPauseAfterSubtitle}
              aria-label="Tự động dừng sau mỗi câu phụ đề"
              onClick={() => {
                setAutoPausedCueId(null);
                onUpdateSettings({
                  videoPauseAfterSubtitle: !settings.videoPauseAfterSubtitle,
                });
              }}
            >
              <span>Dừng câu</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
