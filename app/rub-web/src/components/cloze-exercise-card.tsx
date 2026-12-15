import {
  ArrowDown,
  BookOpen,
  CheckCircle2,
  Eye,
  EyeOff,
  FastForward,
  Headphones,
  Layers,
  RotateCcw,
  Sparkles,
  Volume2,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ClozeExerciseCard as ClozeCardData, ExerciseAttemptResponse } from "../../shared/contracts";
import { ApiError, api } from "../lib/api";
import { clampExerciseResponseMs, createExerciseSubmissionId } from "../lib/exercise-pruner";

interface ClozeExerciseCardProps {
  exercise: ClozeCardData;
  active: boolean;
  isCurrentSlide?: boolean;
  muted: boolean;
  volume: number;
  onAnswered?: (result: ExerciseAttemptResponse) => void;
  onSkipped?: (result: ExerciseAttemptResponse | null) => void;
  onContinue?: () => void;
}

function isTimeoutTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err && typeof err.name === "string" ? err.name : "";
  return name === "TimeoutError" || name === "AbortError";
}

function sourceBadgeLabel(source: ClozeCardData["targetSource"]): string {
  if (source === "onlydict_srs") return "Ôn SRS OnlyDict";
  if (source === "onlydict_lookup") return "Từ vừa tra";
  return "Luyện theo trình độ";
}

function kindBadgeMeta(kind: ClozeCardData["kind"]): { label: string; icon: "spark" | "audio" | "layers" } {
  if (kind === "pattern_cloze") return { label: "Cấu trúc ngữ pháp", icon: "spark" };
  if (kind === "listening_check") return { label: "Nghe & nhận diện", icon: "audio" };
  if (kind === "chunk_order") return { label: "Ghép cụm câu", icon: "layers" };
  return { label: "Điền từ nhanh", icon: "spark" };
}

function langDisplayName(lang: ClozeCardData["language"]): string {
  return lang === "zh" ? "Tiếng Trung" : "Tiếng Anh";
}

export function ClozeExerciseCard({
  exercise,
  active,
  isCurrentSlide,
  muted,
  volume,
  onAnswered,
  onSkipped,
  onContinue,
}: ClozeExerciseCardProps) {
  const effectiveIsCurrentSlide = isCurrentSlide ?? active;
  const isChunkOrder = exercise.kind === "chunk_order";
  const isListeningBlind =
    exercise.kind === "listening_check" || Boolean(exercise.hidePromptTextBeforeAnswer);
  const chunkPool = exercise.chunks && exercise.chunks.length > 0 ? exercise.chunks : exercise.options;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedChunkIds, setSelectedChunkIds] = useState<string[]>([]);
  const [result, setResult] = useState<ExerciseAttemptResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTranslation, setShowTranslation] = useState(false);
  const [playingClip, setPlayingClip] = useState(false);

  const mountedAtRef = useRef<number>(Date.now());
  const submissionIdsByActionRef = useRef<Map<string, string>>(new Map());
  const skipSubmittedRef = useRef(false);
  const wasCurrentSlideRef = useRef(false);
  const autoPlayedListeningRef = useRef(false);
  const clipVideoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    mountedAtRef.current = Date.now();
    submissionIdsByActionRef.current.clear();
    skipSubmittedRef.current = false;
    autoPlayedListeningRef.current = false;
    setSelectedId(null);
    setSelectedChunkIds([]);
    setResult(null);
    setSubmitting(false);
    setExpired(false);
    setError(null);
    setShowTranslation(false);
    setPlayingClip(false);
  }, [exercise.instanceId]);

  const getSubmissionIdForAction = useCallback(
    (actionKey: string): string => {
      const existing = submissionIdsByActionRef.current.get(actionKey);
      if (existing) return existing;
      const created = createExerciseSubmissionId(exercise.instanceId);
      submissionIdsByActionRef.current.set(actionKey, created);
      return created;
    },
    [exercise.instanceId],
  );

  // Release & pause audio snippet immediately on unmount or when slide becomes inactive
  useEffect(() => {
    const vid = clipVideoRef.current;
    if (!active && vid) {
      vid.pause();
      setPlayingClip(false);
    }
    return () => {
      if (vid) {
        vid.pause();
      }
    };
  }, [active]);

  // Detect swiping away to another slide from an unanswered card (never triggered by opening Profile/Creator overlay)
  useEffect(() => {
    const prevCurrent = wasCurrentSlideRef.current;
    wasCurrentSlideRef.current = effectiveIsCurrentSlide;

    if (effectiveIsCurrentSlide && !prevCurrent) {
      mountedAtRef.current = Date.now();
      return;
    }

    if (
      !effectiveIsCurrentSlide &&
      prevCurrent &&
      !result &&
      !expired &&
      !submitting &&
      !skipSubmittedRef.current
    ) {
      skipSubmittedRef.current = true;
      const subId = getSubmissionIdForAction("skip");
      void api
        .submitExerciseAttempt({
          instanceId: exercise.instanceId,
          submissionId: subId,
          exerciseVersion: exercise.exerciseVersion,
          skipped: true,
          responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
        })
        .then((res) => {
          setResult(res);
          onSkipped?.(res);
        })
        .catch(() => {
          onSkipped?.(null);
        });
    }
  }, [
    effectiveIsCurrentSlide,
    exercise.exerciseVersion,
    exercise.instanceId,
    expired,
    getSubmissionIdForAction,
    onSkipped,
    result,
    submitting,
  ]);

  // Pause snippet audio/video if the user switches to another browser tab
  useEffect(() => {
    if (!active) return;
    const onVisibility = () => {
      if (
        document.visibilityState === "hidden" &&
        clipVideoRef.current &&
        !clipVideoRef.current.paused
      ) {
        clipVideoRef.current.pause();
        setPlayingClip(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [active]);

  const handleReplaySnippet = useCallback(() => {
    const vid = clipVideoRef.current;
    if (!vid || !exercise.sourceVideoUrl) return;
    try {
      vid.muted = muted;
      vid.volume = Math.max(0, Math.min(1, volume));
      const start = Math.max(0, exercise.cueStartSec - 0.15);
      vid.currentTime = start;
      setPlayingClip(true);
      void vid.play().catch(() => {
        setPlayingClip(false);
      });
    } catch {
      setPlayingClip(false);
    }
  }, [exercise.cueStartSec, exercise.sourceVideoUrl, muted, volume]);

  // Auto-play snippet ONCE when a listening_check slide becomes active
  useEffect(() => {
    if (!active || !isListeningBlind || !exercise.sourceVideoUrl || autoPlayedListeningRef.current) {
      return;
    }
    autoPlayedListeningRef.current = true;
    const timer = window.setTimeout(() => {
      handleReplaySnippet();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [active, exercise.sourceVideoUrl, handleReplaySnippet, isListeningBlind]);

  const handleClipTimeUpdate = useCallback(() => {
    const vid = clipVideoRef.current;
    if (!vid) return;
    if (vid.currentTime >= exercise.cueEndSec + 0.25) {
      vid.pause();
      setPlayingClip(false);
    }
  }, [exercise.cueEndSec]);

  const submitAnswer = useCallback(
    async (optionId: string) => {
      if (submitting || result || expired) return;
      setSubmitting(true);
      setError(null);
      setSelectedId(optionId);
      const subId = getSubmissionIdForAction(`answer:${optionId}`);
      try {
        const res = await api.submitExerciseAttempt({
          instanceId: exercise.instanceId,
          submissionId: subId,
          exerciseVersion: exercise.exerciseVersion,
          selectedOptionId: optionId,
          skipped: false,
          responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
        });
        setResult(res);
        setShowTranslation(true);
        onAnswered?.(res);
      } catch (err) {
        if (err instanceof ApiError && (err.code === "EXERCISE_EXPIRED" || err.status === 410)) {
          setExpired(true);
          setError("Bài tập này đã hết hạn sau thời gian dài. Bấm Tiếp tục để xem video kế tiếp.");
        } else if (err instanceof ApiError) {
          setError(err.message);
        } else if (isTimeoutTransportError(err)) {
          setError("Mạng phản hồi quá chậm khi chấm điểm. Hãy bấm lại để thử lại.");
        } else {
          setError("Kết nối tạm gián đoạn khi chấm điểm. Hãy bấm lại để thử lại.");
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      exercise.exerciseVersion,
      exercise.instanceId,
      expired,
      getSubmissionIdForAction,
      onAnswered,
      result,
      submitting,
    ],
  );

  const submitChunkOrder = useCallback(
    async (orderIds: string[]) => {
      if (submitting || result || expired || orderIds.length !== chunkPool.length) return;
      setSubmitting(true);
      setError(null);
      const subId = getSubmissionIdForAction(`order:${orderIds.join(",")}`);
      try {
        const res = await api.submitExerciseAttempt({
          instanceId: exercise.instanceId,
          submissionId: subId,
          exerciseVersion: exercise.exerciseVersion,
          selectedOrder: orderIds,
          skipped: false,
          responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
        });
        setResult(res);
        setShowTranslation(true);
        onAnswered?.(res);
      } catch (err) {
        if (err instanceof ApiError && (err.code === "EXERCISE_EXPIRED" || err.status === 410)) {
          setExpired(true);
          setError("Bài tập này đã hết hạn sau thời gian dài. Bấm Tiếp tục để xem video kế tiếp.");
        } else if (err instanceof ApiError) {
          setError(err.message);
        } else if (isTimeoutTransportError(err)) {
          setError("Mạng phản hồi quá chậm khi chấm điểm. Hãy bấm lại để thử lại.");
        } else {
          setError("Kết nối tạm gián đoạn khi chấm điểm. Hãy bấm lại để thử lại.");
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      chunkPool.length,
      exercise.exerciseVersion,
      exercise.instanceId,
      expired,
      getSubmissionIdForAction,
      onAnswered,
      result,
      submitting,
    ],
  );

  const handleToggleChunk = useCallback(
    (chunkId: string) => {
      if (submitting || result || expired) return;
      setSelectedChunkIds((prev) =>
        prev.includes(chunkId) ? prev.filter((id) => id !== chunkId) : [...prev, chunkId],
      );
    },
    [expired, result, submitting],
  );

  const handleSkipClick = useCallback(async () => {
    if (submitting || result || expired || skipSubmittedRef.current) {
      onContinue?.();
      return;
    }
    skipSubmittedRef.current = true;
    setSubmitting(true);
    setError(null);
    const subId = getSubmissionIdForAction("skip");
    try {
      const res = await api.submitExerciseAttempt({
        instanceId: exercise.instanceId,
        submissionId: subId,
        exerciseVersion: exercise.exerciseVersion,
        skipped: true,
        responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
      });
      setResult(res);
      onSkipped?.(res);
    } catch {
      onSkipped?.(null);
    } finally {
      setSubmitting(false);
      onContinue?.();
    }
  }, [
    exercise.exerciseVersion,
    exercise.instanceId,
    expired,
    getSubmissionIdForAction,
    onContinue,
    onSkipped,
    result,
    submitting,
  ]);

  // Keyboard shortcuts when active
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (!result && !expired && !submitting) {
        if (isChunkOrder) {
          if (event.key === "Backspace" && selectedChunkIds.length > 0) {
            event.preventDefault();
            setSelectedChunkIds((prev) => prev.slice(0, -1));
            return;
          }
          if (event.key === "Enter" && selectedChunkIds.length === chunkPool.length) {
            event.preventDefault();
            void submitChunkOrder(selectedChunkIds);
            return;
          }
        } else {
          const idx = Number(event.key) - 1;
          if (idx >= 0 && idx < exercise.options.length) {
            event.preventDefault();
            void submitAnswer(exercise.options[idx]!.id);
            return;
          }
        }
      }
      if ((result || expired) && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        onContinue?.();
      } else if ((event.key === "r" || event.key === "R") && exercise.sourceVideoUrl) {
        event.preventDefault();
        handleReplaySnippet();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    chunkPool.length,
    exercise.options,
    exercise.sourceVideoUrl,
    expired,
    handleReplaySnippet,
    isChunkOrder,
    onContinue,
    result,
    selectedChunkIds,
    submitAnswer,
    submitChunkOrder,
    submitting,
  ]);

  const filledWord = result ? result.correctWord : null;
  const blankClass = result
    ? result.correct
      ? "cloze-blank is-correct"
      : "cloze-blank is-reveal"
    : "cloze-blank";
  const badgeMeta = kindBadgeMeta(exercise.kind);
  const hasNextInPair =
    Boolean(exercise.stepTotal && exercise.stepTotal > 1) &&
    (exercise.stepIndex ?? 1) < (exercise.stepTotal ?? 1);
  const continueLabel = hasNextInPair
    ? `Câu tiếp theo (${(exercise.stepIndex ?? 1) + 1}/${exercise.stepTotal})`
    : "Tiếp tục xem video";

  const chunkById = new Map(chunkPool.map((c) => [c.id, c]));

  return (
    <article
      className={`cloze-slide-card kind-${exercise.kind}`}
      aria-label={exercise.promptTitleVi ?? "Bài tập ôn tập nhanh theo ngữ cảnh video"}
    >
      {exercise.sourceVideoPosterUrl ? (
        <div
          className="cloze-backdrop"
          style={{ backgroundImage: `url(${exercise.sourceVideoPosterUrl})` }}
          aria-hidden="true"
        />
      ) : null}
      <div className="cloze-scrim" aria-hidden="true" />

      {exercise.sourceVideoUrl ? (
        <video
          ref={clipVideoRef}
          src={exercise.sourceVideoUrl}
          preload={active ? "metadata" : "none"}
          playsInline
          onTimeUpdate={handleClipTimeUpdate}
          onEnded={() => setPlayingClip(false)}
          className="cloze-hidden-media"
        />
      ) : null}

      <div className="cloze-inner">
        <div className="cloze-header">
          {exercise.stepTotal && exercise.stepTotal > 1 ? (
            <span className="cloze-pill is-step">
              Câu {exercise.stepIndex ?? 1}/{exercise.stepTotal}
            </span>
          ) : null}
          <span className="cloze-pill is-accent">
            {badgeMeta.icon === "audio" ? (
              <Headphones size={13} />
            ) : badgeMeta.icon === "layers" ? (
              <Layers size={13} />
            ) : (
              <Sparkles size={13} />
            )}{" "}
            {badgeMeta.label}
          </span>
          <span className="cloze-pill">
            <BookOpen size={13} /> {langDisplayName(exercise.language)} · {exercise.bandCode}
          </span>
          {exercise.patternLabel ? (
            <span className="cloze-pill is-pattern">{exercise.patternLabel}</span>
          ) : (
            <span className="cloze-pill is-source">{sourceBadgeLabel(exercise.targetSource)}</span>
          )}
        </div>

        <p className="cloze-source-meta">
          {exercise.promptTitleVi ? `${exercise.promptTitleVi} · ` : "Từ video vừa xem: "}
          <strong>{exercise.sourceVideoTitle || exercise.sourceVideoCreator}</strong>
          {exercise.sourceVideoCreator ? ` · @${exercise.sourceVideoCreator}` : ""}
        </p>

        <div className="cloze-prompt-box">
          {isChunkOrder ? (
            <div className="chunk-order-tray" aria-label="Thứ tự cụm từ bạn đang ghép">
              {result ? (
                <p className={`cloze-sentence lang-${exercise.language}`}>
                  <span className={result.correct ? "cloze-blank is-correct" : "cloze-blank is-reveal"}>
                    {result.fullSentence}
                  </span>
                </p>
              ) : selectedChunkIds.length === 0 ? (
                <p className="chunk-order-placeholder">
                  Chạm từng cụm từ bên dưới theo đúng thứ tự câu vừa nghe…
                </p>
              ) : (
                <div className="chunk-selected-list">
                  {selectedChunkIds.map((id, idx) => {
                    const item = chunkById.get(id);
                    if (!item) return null;
                    return (
                      <button
                        key={id}
                        type="button"
                        className="chunk-chip is-placed"
                        disabled={submitting}
                        onClick={() => handleToggleChunk(id)}
                        title="Bấm để bỏ cụm này ra"
                      >
                        <span className="chunk-chip-idx">{idx + 1}</span>
                        <span>{item.text}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : isListeningBlind && !result ? (
            <div className="listening-blind-prompt">
              <button
                type="button"
                className={`listening-play-hero ${playingClip ? "is-playing" : ""}`}
                onClick={handleReplaySnippet}
              >
                <Volume2 size={20} />
                <span>{playingClip ? "Đang phát đoạn âm thanh…" : "Nghe câu hỏi (R)"}</span>
              </button>
              <p className="listening-blind-note">
                Câu chữ sẽ hiện sau khi chọn đáp án để luyện phản xạ nghe thực tế.
              </p>
            </div>
          ) : (
            <p className={`cloze-sentence lang-${exercise.language}`}>
              {exercise.sentenceBefore}
              <span className={blankClass}>{filledWord ?? "_______"}</span>
              {exercise.sentenceAfter}
            </p>
          )}

          <div className="cloze-prompt-tools">
            {exercise.sourceVideoUrl && (!isListeningBlind || result !== null) ? (
              <button
                type="button"
                className={`cloze-tool-btn ${playingClip ? "is-playing" : ""}`}
                onClick={handleReplaySnippet}
              >
                <Volume2 size={14} /> {playingClip ? "Đang phát câu…" : "Nghe lại câu này (R)"}
              </button>
            ) : null}
            {exercise.translationVi ? (
              <button
                type="button"
                className="cloze-tool-btn"
                onClick={() => setShowTranslation((prev) => !prev)}
              >
                {showTranslation ? <EyeOff size={14} /> : <Eye size={14} />}
                {showTranslation ? "Ẩn nghĩa tiếng Việt" : "Gợi ý nghĩa tiếng Việt"}
              </button>
            ) : null}
            {exercise.targetWordHint && !exercise.patternLabel ? (
              <span className="cloze-hint-tag">{exercise.targetWordHint}</span>
            ) : null}
          </div>

          {showTranslation && exercise.translationVi ? (
            <p className="cloze-translation-vi">{exercise.translationVi}</p>
          ) : null}
        </div>

        {isChunkOrder ? (
          <div className="chunk-order-controls">
            <div className="chunk-pool" role="group" aria-label="Danh sách cụm từ để ghép">
              {chunkPool.map((chunk) => {
                const used = selectedChunkIds.includes(chunk.id);
                return (
                  <button
                    key={chunk.id}
                    type="button"
                    className={`chunk-chip ${used ? "is-used" : ""}`}
                    disabled={submitting || result !== null || expired || used}
                    onClick={() => handleToggleChunk(chunk.id)}
                  >
                    {chunk.text}
                  </button>
                );
              })}
            </div>
            {!result && !expired ? (
              <div className="chunk-submit-row">
                <button
                  type="button"
                  className="cloze-tool-btn"
                  disabled={submitting || selectedChunkIds.length === 0}
                  onClick={() => setSelectedChunkIds([])}
                >
                  <RotateCcw size={13} /> Xếp lại
                </button>
                <button
                  type="button"
                  className="primary-button chunk-submit-btn"
                  disabled={submitting || selectedChunkIds.length !== chunkPool.length}
                  onClick={() => void submitChunkOrder(selectedChunkIds)}
                >
                  Kiểm tra câu ({selectedChunkIds.length}/{chunkPool.length})
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="cloze-options-grid" role="group" aria-label="Chọn từ phù hợp">
            {exercise.options.map((opt, idx) => {
              const isSelected = selectedId === opt.id;
              const isCorrectOpt = result?.correctOptionId === opt.id;
              let stateClass = "";
              if (result) {
                if (isCorrectOpt) stateClass = "is-correct";
                else if (isSelected && !result.correct) stateClass = "is-wrong";
                else stateClass = "is-dimmed";
              } else if (isSelected) {
                stateClass = "is-selected";
              }
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`cloze-option-btn ${stateClass}`}
                  disabled={submitting || result !== null || expired}
                  onClick={() => void submitAnswer(opt.id)}
                >
                  <span className="cloze-option-key">{idx + 1}</span>
                  <span className="cloze-option-text">{opt.text}</span>
                  {result && isCorrectOpt ? <CheckCircle2 size={17} className="cloze-opt-icon" /> : null}
                  {result && isSelected && !result.correct ? (
                    <XCircle size={17} className="cloze-opt-icon" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}

        {error ? (
          <p className="cloze-error" role="alert">
            {error}
          </p>
        ) : null}

        {result ? (
          <div className={`cloze-feedback ${result.correct ? "is-correct" : "is-wrong"}`}>
            <p className="cloze-feedback-text">{result.explanationVi}</p>
            {result.outboxDelivered ? (
              <span className="cloze-sync-badge">Đã ghi nhận vào chuỗi học OnlyDict ✓</span>
            ) : result.outboxEnqueued ? (
              <span className="cloze-sync-badge">Đã xếp hàng đồng bộ OnlyDict</span>
            ) : null}
            <button
              type="button"
              className="primary-button cloze-continue-btn"
              onClick={() => onContinue?.()}
            >
              {continueLabel} <ArrowDown size={16} />
            </button>
          </div>
        ) : expired ? (
          <div className="cloze-footer-actions">
            <button
              type="button"
              className="primary-button cloze-continue-btn"
              onClick={() => onContinue?.()}
            >
              {continueLabel} <ArrowDown size={16} />
            </button>
          </div>
        ) : (
          <div className="cloze-footer-actions">
            <button
              type="button"
              className="cloze-skip-btn"
              disabled={submitting}
              onClick={() => void handleSkipClick()}
            >
              <FastForward size={14} /> Bỏ qua câu này
            </button>
          </div>
        )}
      </div>
    </article>
  );
}
