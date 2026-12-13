import { Check, Copy, Volume2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { SubtitleLookupResponse } from "../../shared/contracts";
import { splitTextWithHighlight } from "../lib/subtitle-tokenize";

export interface ActiveLookupState {
  text: string;
  cueId?: string;
  cueText: string;
  cueTranslation?: string;
  sourceLang: string;
  pinned: boolean;
  loading: boolean;
  result: SubtitleLookupResponse | null;
  error?: string;
}

function getSourceBadgeLabel(result: SubtitleLookupResponse | null): string | null {
  if (!result) return null;
  if (result.matchSource === "subtitle_context" || result.provider === "subtitle_align") {
    return "Từ phụ đề";
  }
  if (result.matchSource === "local_dictionary") {
    return "Từ điển cục bộ";
  }
  if (result.matchSource === "online_context") {
    return "Theo ngữ cảnh";
  }
  return null;
}

export function SubtitleLookupPopover({
  lookup,
  onClose,
  onPointerEnter,
  onPointerLeave,
}: {
  lookup: ActiveLookupState;
  onClose: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [lookup.text]);

  const speakWord = () => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(lookup.result?.sourcePhrase || lookup.text);
      const lang = lookup.result?.detectedSourceLang || lookup.sourceLang;
      if (lang && lang !== "auto") {
        utter.lang = lang === "zh" ? "zh-CN" : lang;
      }
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore speech synthesis failures on restricted mobile browsers
    }
  };

  const copyText = async () => {
    try {
      await navigator.clipboard.writeText(lookup.result?.sourcePhrase || lookup.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Ignore clipboard failures
    }
  };

  const badgeLabel = getSourceBadgeLabel(lookup.result);
  const sentenceSegments = lookup.cueTranslation
    ? splitTextWithHighlight(lookup.cueTranslation, lookup.result?.matchedTranslationSpan)
    : [];

  return (
    <div
      className={`od-lookup-card ${lookup.pinned ? "is-pinned" : "is-hover"}`}
      role="dialog"
      aria-label={`Tra từ ${lookup.text}`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="od-lookup-header">
        <div className="od-lookup-head-text">
          <strong className="od-lookup-word">{lookup.text}</strong>
          {lookup.result?.pronunciation && (
            <span className="od-lookup-pronunciation">{lookup.result.pronunciation}</span>
          )}
          {lookup.result?.partOfSpeech && (
            <span className="od-lookup-pos">{lookup.result.partOfSpeech}</span>
          )}
        </div>
        <div className="od-lookup-actions">
          <button
            type="button"
            className="od-lookup-icon-btn"
            aria-label="Đọc phát âm"
            title="Nghe phát âm"
            onClick={speakWord}
          >
            <Volume2 size={14} />
          </button>
          <button
            type="button"
            className="od-lookup-icon-btn"
            aria-label="Sao chép từ"
            title="Sao chép"
            onClick={() => void copyText()}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
          {lookup.pinned && (
            <button
              type="button"
              className="od-lookup-icon-btn"
              aria-label="Đóng tra từ"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {!lookup.loading && !lookup.error && (lookup.result?.sourcePhrase || badgeLabel) && (
        <div className="od-lookup-meta">
          {lookup.result?.sourcePhrase && (
            <span className="od-lookup-phrase">{lookup.result.sourcePhrase}</span>
          )}
          {badgeLabel && (
            <span
              className={`od-lookup-badge ${
                lookup.result?.matchSource === "subtitle_context"
                  ? "is-context"
                  : lookup.result?.matchSource === "local_dictionary"
                    ? "is-local"
                    : ""
              }`}
            >
              {badgeLabel}
            </span>
          )}
        </div>
      )}

      <div className="od-lookup-body">
        {lookup.loading ? (
          <p className="od-lookup-status">Đang tra nghĩa…</p>
        ) : lookup.error ? (
          <p className="od-lookup-status is-error">{lookup.error}</p>
        ) : (
          <>
            <p className="od-lookup-meaning">{lookup.result?.translation || "—"}</p>
            {lookup.result?.secondaryMeaning && (
              <p className="od-lookup-secondary">{lookup.result.secondaryMeaning}</p>
            )}
          </>
        )}
        {lookup.cueTranslation && lookup.cueText !== lookup.text && (
          <p className="od-lookup-sentence">
            {sentenceSegments.map((seg, idx) =>
              seg.highlighted ? (
                <mark key={idx} className="od-lookup-highlight">
                  {seg.text}
                </mark>
              ) : (
                <span key={idx}>{seg.text}</span>
              ),
            )}
          </p>
        )}
      </div>
    </div>
  );
}
