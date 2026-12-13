import { Check, Copy, Play, RotateCcw, Settings, X } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getBaseLanguageCode,
  getTransliterationDisplayName,
  getVideoSubtitleLanguageLabel,
  resolveVideoTargetLanguage,
  type SubtitleCue,
  type SubtitleLookupResponse,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
  type SubtitleTimelineResponse,
} from "../../shared/contracts";
import { api } from "../lib/api";
import { formatPlaybackTime } from "../lib/format";
import {
  findCueWordGloss,
  splitTextWithHighlight,
  tokenizeSubtitle,
} from "../lib/subtitle-tokenize";
import { type ActiveLookupState, SubtitleLookupPopover } from "./subtitle-lookup-popover";

const MANUAL_SCROLL_LOCK_MS = 4000;
const PROGRAMMATIC_SCROLL_IGNORE_MS = 900;
const VIEWPORT_WARM_DEBOUNCE_MS = 140;
const listLookupCache = new Map<string, SubtitleLookupResponse>();

interface SubtitleListRowProps {
  cue: SubtitleCue;
  sourceLanguage?: string;
  isActive: boolean;
  isMasked: boolean;
  isCopied: boolean;
  showPronunciation: boolean;
  showTranslation: boolean;
  showPendingTranslation: boolean;
  highlightSpan: string | null;
  onRowRef: (cueId: string, el: HTMLDivElement | null) => void;
  onRevealCue: (cueId: string) => void;
  onSeekToCue: (cue: SubtitleCue) => void;
  onTokenClick: (wordText: string, cue: SubtitleCue) => void;
  onCopy: (cue: SubtitleCue) => void;
}

const SubtitleListRow = memo(function SubtitleListRow({
  cue,
  sourceLanguage,
  isActive,
  isMasked,
  isCopied,
  showPronunciation,
  showTranslation,
  showPendingTranslation,
  highlightSpan,
  onRowRef,
  onRevealCue,
  onSeekToCue,
  onTokenClick,
  onCopy,
}: SubtitleListRowProps) {
  const tokens = useMemo(
    () => tokenizeSubtitle(cue, sourceLanguage),
    [cue, sourceLanguage],
  );

  return (
    <div
      ref={(el) => onRowRef(cue.id, el)}
      className={[
        "od-list-row",
        isActive ? "is-active" : "",
        isMasked ? "is-spoiler-masked" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      role="button"
      tabIndex={0}
      aria-label={`Chuyển đến ${formatPlaybackTime(cue.start)}: ${cue.text}`}
      onClick={() => {
        if (isMasked) {
          onRevealCue(cue.id);
          return;
        }
        onSeekToCue(cue);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onSeekToCue(cue);
      }}
    >
      <span className="od-list-indicator" aria-hidden="true">
        <Play size={11} fill="currentColor" />
      </span>

      <div className="od-list-text">
        <div className="od-list-time-row">
          <span className="od-list-timestamp">{formatPlaybackTime(cue.start)}</span>
        </div>

        {showPronunciation && cue.sourceTransliteration && (
          <span className="od-list-pronunciation od-spoil-content">
            {cue.sourceTransliteration}
          </span>
        )}

        <span className="od-list-original od-spoil-content">
          {(() => {
            const nodes: React.ReactNode[] = [];
            let cursor = 0;
            tokens.forEach((tok) => {
              if (tok.startChar > cursor) {
                nodes.push(cue.text.slice(cursor, tok.startChar));
              }
              nodes.push(
                <button
                  key={tok.id}
                  type="button"
                  className="od-list-token"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (isMasked) {
                      onRevealCue(cue.id);
                      return;
                    }
                    onTokenClick(tok.text, cue);
                  }}
                >
                  {tok.text}
                </button>,
              );
              cursor = tok.endChar;
            });
            if (cursor < cue.text.length) {
              nodes.push(cue.text.slice(cursor));
            }
            return nodes;
          })()}
        </span>

        {showTranslation && cue.translation ? (
          <span className="od-list-translation od-spoil-content">
            {splitTextWithHighlight(cue.translation, highlightSpan).map((seg, idx) =>
              seg.highlighted ? (
                <mark key={idx} className="od-lookup-highlight">
                  {seg.text}
                </mark>
              ) : (
                <span key={idx}>{seg.text}</span>
              ),
            )}
          </span>
        ) : showPendingTranslation ? (
          <span className="od-list-translation-pending od-spoil-content" aria-hidden="true">
            Đang dịch…
          </span>
        ) : null}
      </div>

      <div className="od-list-row-actions">
        <button
          type="button"
          className={`od-list-copy-btn ${isCopied ? "is-done" : ""}`}
          aria-label="Sao chép câu phụ đề"
          title="Sao chép"
          onClick={(ev) => {
            ev.stopPropagation();
            onCopy(cue);
          }}
        >
          {isCopied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
    </div>
  );
});

export interface SubtitleListPanelProps {
  open: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
  timeline: SubtitleTimelineResponse | null;
  loading: boolean;
  loadingMore?: boolean;
  translating: boolean;
  totalCues?: number;
  translatedCount?: number;
  error?: string;
  onRetry?: () => void;
  onWarmCueRange?: (startPos: number, endPos: number) => void;
  activeCueId: string | null;
  settings: SubtitleSettings;
  onUpdateSettings: (patch: SubtitleSettingsPatch) => void;
  onSeekToCue: (cue: SubtitleCue) => void;
  onPauseVideo?: () => void;
  onSubtitleInteraction?: (kind: "lookup" | "copy") => void;
}

export function SubtitleListPanel({
  open,
  onClose,
  onOpenSettings,
  timeline,
  loading,
  loadingMore = false,
  translating,
  totalCues,
  translatedCount,
  error,
  onRetry,
  onWarmCueRange,
  activeCueId,
  settings,
  onUpdateSettings,
  onSeekToCue,
  onPauseVideo,
  onSubtitleInteraction,
}: SubtitleListPanelProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const userScrollLockedUntilRef = useRef(0);
  const programmaticScrollIgnoredUntilRef = useRef(0);
  const warmScrollTimerRef = useRef<number | null>(null);
  const lastWarmedRangeRef = useRef<string>("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lookup, setLookup] = useState<ActiveLookupState | null>(null);
  const lookupReqRef = useRef(0);

  const cues = timeline?.cues ?? [];
  const resolvedTotalCues = Math.max(totalCues ?? 0, cues.length);
  const targetLang = resolveVideoTargetLanguage(settings);
  const readingLabel = getTransliterationDisplayName(timeline?.transliterationKind);
  const isSameLanguage =
    getBaseLanguageCode(targetLang) !== "auto" &&
    getBaseLanguageCode(targetLang) === getBaseLanguageCode(timeline?.sourceLanguage);
  const showPendingRows =
    settings.videoSubtitleListShowTranslation && !isSameLanguage && (translating || loadingMore);
  const resolvedTranslatedCount =
    translatedCount ?? cues.reduce((acc, cue) => (cue.translation?.trim() ? acc + 1 : acc), 0);

  const reportVisibleRange = useCallback(() => {
    if (!open || !onWarmCueRange || !bodyRef.current || cues.length === 0) return;
    const container = bodyRef.current;
    const children = container.children;
    const count = Math.min(children.length, cues.length);
    if (count === 0) return;

    const bodyRect = container.getBoundingClientRect();
    const viewTop = bodyRect.top;
    const viewBottom = bodyRect.bottom;

    // Binary search for the first row intersecting the scroll viewport (O(log N) for 2000+ rows)
    let lo = 0;
    let hi = count - 1;
    let firstVisible = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const elRect = (children[mid] as HTMLElement).getBoundingClientRect();
      if (elRect.bottom >= viewTop) {
        firstVisible = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }

    let lastVisible = firstVisible;
    for (let i = firstVisible; i < count; i += 1) {
      const elRect = (children[i] as HTMLElement).getBoundingClientRect();
      lastVisible = i;
      if (elRect.top > viewBottom) break;
    }

    const sig = `${timeline?.videoKey ?? ""}:${firstVisible}:${lastVisible}:${cues.length}`;
    if (sig === lastWarmedRangeRef.current) return;
    lastWarmedRangeRef.current = sig;
    onWarmCueRange(firstVisible, lastVisible);
  }, [cues.length, onWarmCueRange, open, timeline?.videoKey]);

  const scheduleVisibleRangeReport = useCallback(() => {
    if (warmScrollTimerRef.current !== null) {
      window.clearTimeout(warmScrollTimerRef.current);
    }
    warmScrollTimerRef.current = window.setTimeout(() => {
      warmScrollTimerRef.current = null;
      reportVisibleRange();
    }, VIEWPORT_WARM_DEBOUNCE_MS);
  }, [reportVisibleRange]);

  useEffect(() => {
    if (!open) {
      lastWarmedRangeRef.current = "";
      if (warmScrollTimerRef.current !== null) {
        window.clearTimeout(warmScrollTimerRef.current);
        warmScrollTimerRef.current = null;
      }
      return;
    }
    const rafId = window.requestAnimationFrame(() => reportVisibleRange());
    return () => {
      window.cancelAnimationFrame(rafId);
      if (warmScrollTimerRef.current !== null) {
        window.clearTimeout(warmScrollTimerRef.current);
        warmScrollTimerRef.current = null;
      }
    };
  }, [cues.length, open, reportVisibleRange, timeline?.videoKey]);

  // Auto-center active cue unless user manually scrolled in the last 4s (exact OnlyDict behavior)
  useEffect(() => {
    if (!open || !activeCueId || !bodyRef.current) return;
    if (Date.now() < userScrollLockedUntilRef.current) return;
    const row = rowRefs.current.get(activeCueId);
    if (!row) return;
    const container = bodyRef.current;
    const bodyRect = container.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const targetTop =
      container.scrollTop +
      (rowRect.top - bodyRect.top) -
      container.clientHeight / 2 +
      rowRect.height / 2;
    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    programmaticScrollIgnoredUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_IGNORE_MS;
    container.scrollTo({
      top: Math.max(0, Math.min(maxTop, targetTop)),
      behavior: "smooth",
    });
  }, [activeCueId, open]);

  useEffect(() => {
    setLookup(null);
    setRevealedIds(new Set());
  }, [timeline?.videoKey, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (lookup) setLookup(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lookup, onClose, open]);

  const handleRowRef = useCallback((cueId: string, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(cueId, el);
    else rowRefs.current.delete(cueId);
  }, []);

  const handleRevealCue = useCallback((cueId: string) => {
    setRevealedIds((prev) => new Set(prev).add(cueId));
  }, []);

  const handleCopy = useCallback(
    (cue: SubtitleCue) => {
      const parts = [cue.text];
      if (cue.sourceTransliteration) parts.push(cue.sourceTransliteration);
      if (cue.translation) parts.push(cue.translation);
      void navigator.clipboard
        .writeText(parts.join("\n"))
        .then(() => {
          onSubtitleInteraction?.("copy");
          setCopiedId(cue.id);
          window.setTimeout(() => {
            setCopiedId((cur) => (cur === cue.id ? null : cur));
          }, 1400);
        })
        .catch(() => {
          // Ignore clipboard restrictions
        });
    },
    [onSubtitleInteraction],
  );

  const handleTokenClick = useCallback(
    (wordText: string, cue: SubtitleCue) => {
      onSubtitleInteraction?.("lookup");
      if (settings.videoPauseOnClick) onPauseVideo?.();
      const sourceLang = timeline?.sourceLanguage || "auto";

      // Direction B (0ms instant): Read pre-aligned contextual gloss directly from the cue
      const cueGloss = findCueWordGloss(cue, wordText);
      if (cueGloss) {
        lookupReqRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned: true,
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
      const cached = listLookupCache.get(cacheKey);
      if (cached) {
        lookupReqRef.current += 1;
        setLookup({
          text: wordText,
          cueId: cue.id,
          cueText: cue.text,
          cueTranslation: cue.translation,
          sourceLang,
          pinned: true,
          loading: false,
          result: cached,
        });
        return;
      }
      const reqVer = ++lookupReqRef.current;
      setLookup({
        text: wordText,
        cueId: cue.id,
        cueText: cue.text,
        cueTranslation: cue.translation,
        sourceLang,
        pinned: true,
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
          listLookupCache.set(cacheKey, res);
          if (lookupReqRef.current !== reqVer) return;
          setLookup((prev) => (prev ? { ...prev, loading: false, result: res } : null));
        })
        .catch(() => {
          if (lookupReqRef.current !== reqVer) return;
          setLookup((prev) =>
            prev ? { ...prev, loading: false, error: "Chưa tra được từ này." } : null,
          );
        });
    },
    [
      onPauseVideo,
      onSubtitleInteraction,
      settings.videoPauseOnClick,
      targetLang,
      timeline?.sourceLanguage,
    ],
  );

  if (!open) return null;

  const cueCountLabel =
    cues.length > 0
      ? loadingMore && resolvedTotalCues > cues.length
        ? `${cues.length}/${resolvedTotalCues} câu`
        : `${cues.length} câu`
      : "";

  const statusSuffix = loadingMore
    ? " · Đang tải…"
    : translating
      ? !isSameLanguage && resolvedTotalCues > 0 && resolvedTranslatedCount < resolvedTotalCues
        ? ` · Đang dịch ${resolvedTranslatedCount}/${resolvedTotalCues}…`
        : " · Đang dịch…"
      : "";

  return (
    <aside
      className="od-subtitle-list-panel"
      aria-label="Danh sách phụ đề"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="od-list-grabber" aria-hidden="true" />
      <header className="od-list-header">
        <div className="od-list-title-block">
          <h3>Phụ đề</h3>
          <span className="od-list-meta">
            {cueCountLabel}
            {timeline?.sourceLanguage
              ? ` · ${getVideoSubtitleLanguageLabel(timeline.sourceLanguage)}`
              : ""}
            {statusSuffix}
          </span>
        </div>

        <div className="od-list-header-actions">
          <button
            type="button"
            className="od-list-icon-btn"
            aria-label="Mở cài đặt phụ đề video"
            title="Cài đặt phụ đề"
            onClick={onOpenSettings}
          >
            <Settings size={16} />
          </button>
          <button
            type="button"
            className="od-list-icon-btn"
            aria-label="Thu gọn danh sách phụ đề"
            title="Đóng"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>
      </header>

      {/* Quick toggle bar for Sidebar/Sheet visibility (mirrors OnlyDict table switches) */}
      <div className="od-list-quickbar">
        {timeline?.needsTransliteration && (
          <button
            type="button"
            className={`od-list-pill ${settings.videoSubtitleListShowPronunciation ? "is-on" : ""}`}
            aria-pressed={settings.videoSubtitleListShowPronunciation}
            onClick={() =>
              onUpdateSettings({
                videoSubtitleListShowPronunciation: !settings.videoSubtitleListShowPronunciation,
              })
            }
          >
            {readingLabel}
          </button>
        )}
        <button
          type="button"
          className={`od-list-pill ${settings.videoSubtitleListShowTranslation ? "is-on" : ""}`}
          aria-pressed={settings.videoSubtitleListShowTranslation}
          onClick={() =>
            onUpdateSettings({
              videoSubtitleListShowTranslation: !settings.videoSubtitleListShowTranslation,
            })
          }
        >
          Dịch ({getVideoSubtitleLanguageLabel(targetLang)})
        </button>
        <button
          type="button"
          className={`od-list-pill ${settings.videoSpoilSub ? "is-on" : ""}`}
          aria-pressed={settings.videoSpoilSub}
          onClick={() => onUpdateSettings({ videoSpoilSub: !settings.videoSpoilSub })}
        >
          Che sub
        </button>
      </div>

      {lookup && (
        <div className="od-list-lookup-dock">
          <SubtitleLookupPopover lookup={lookup} onClose={() => setLookup(null)} />
        </div>
      )}

      <div
        ref={bodyRef}
        className="od-list-body"
        onScroll={() => {
          const now = Date.now();
          if (now >= programmaticScrollIgnoredUntilRef.current) {
            if (now >= userScrollLockedUntilRef.current) {
              userScrollLockedUntilRef.current = now + MANUAL_SCROLL_LOCK_MS;
            }
          }
          scheduleVisibleRangeReport();
        }}
      >
        {loading && cues.length === 0 ? (
          <p className="od-list-empty">Đang tải danh sách phụ đề…</p>
        ) : error && cues.length === 0 ? (
          <div className="od-list-error-box" role="alert">
            <p className="od-list-empty">{error}</p>
            {onRetry && (
              <button type="button" className="od-list-retry-btn" onClick={onRetry}>
                <RotateCcw size={13} />
                <span>Thử tải lại phụ đề</span>
              </button>
            )}
          </div>
        ) : cues.length === 0 ? (
          <p className="od-list-empty">Video này chưa có danh sách phụ đề đầy đủ.</p>
        ) : (
          cues.map((cue) => {
            const isActive = cue.id === activeCueId;
            const isMasked = settings.videoSpoilSub && !revealedIds.has(cue.id);
            const highlightSpan =
              lookup?.cueId === cue.id
                ? (lookup.result?.matchedTranslationSpan ?? null)
                : null;
            return (
              <SubtitleListRow
                key={cue.id}
                cue={cue}
                sourceLanguage={timeline?.sourceLanguage}
                isActive={isActive}
                isMasked={isMasked}
                isCopied={copiedId === cue.id}
                showPronunciation={settings.videoSubtitleListShowPronunciation}
                showTranslation={settings.videoSubtitleListShowTranslation}
                showPendingTranslation={showPendingRows && !cue.translation}
                highlightSpan={highlightSpan}
                onRowRef={handleRowRef}
                onRevealCue={handleRevealCue}
                onSeekToCue={onSeekToCue}
                onTokenClick={handleTokenClick}
                onCopy={handleCopy}
              />
            );
          })
        )}
      </div>
    </aside>
  );
}
