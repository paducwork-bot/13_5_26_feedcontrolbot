import {
  BellOff,
  CheckCircle2,
  Eye,
  EyeOff,
  FastForward,
  Play,
  RotateCcw,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ClozeExerciseCard, ExerciseAttemptResponse } from "../../shared/contracts";
import { ApiError, api } from "../lib/api";
import { clampExerciseResponseMs, createExerciseSubmissionId } from "../lib/exercise-pruner";

interface MidVideoCheckOverlayProps {
  checkpoint: ClozeExerciseCard;
  replaying?: boolean;
  onReplaySnippet: () => void;
  onResult: (res: ExerciseAttemptResponse) => void;
  onResume: () => void;
  onMuteForSession: () => void;
}

export function MidVideoCheckOverlay({
  checkpoint,
  replaying = false,
  onReplaySnippet,
  onResult,
  onResume,
  onMuteForSession,
}: MidVideoCheckOverlayProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [result, setResult] = useState<ExerciseAttemptResponse | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTranslation, setShowTranslation] = useState(false);

  const mountedAtRef = useRef<number>(Date.now());
  const submissionIdsRef = useRef<Map<string, string>>(new Map());
  const autoResumeTimerRef = useRef<number | null>(null);
  const completedRef = useRef(false);

  useEffect(() => {
    mountedAtRef.current = Date.now();
    submissionIdsRef.current.clear();
    completedRef.current = false;
    setSelectedId(null);
    setResult(null);
    setSubmitting(false);
    setError(null);
    setShowTranslation(false);
    return () => {
      if (autoResumeTimerRef.current !== null) {
        window.clearTimeout(autoResumeTimerRef.current);
        autoResumeTimerRef.current = null;
      }
    };
  }, [checkpoint.instanceId]);

  const getSubmissionId = useCallback(
    (actionKey: string): string => {
      const existing = submissionIdsRef.current.get(actionKey);
      if (existing) return existing;
      const created = createExerciseSubmissionId(checkpoint.instanceId);
      submissionIdsRef.current.set(actionKey, created);
      return created;
    },
    [checkpoint.instanceId],
  );

  const finishAndResume = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    if (autoResumeTimerRef.current !== null) {
      window.clearTimeout(autoResumeTimerRef.current);
      autoResumeTimerRef.current = null;
    }
    onResume();
  }, [onResume]);

  const submitAnswer = useCallback(
    async (optionId: string) => {
      if (submitting || result || completedRef.current) return;
      setSubmitting(true);
      setError(null);
      setSelectedId(optionId);
      try {
        const res = await api.submitExerciseAttempt({
          instanceId: checkpoint.instanceId,
          submissionId: getSubmissionId(`answer:${optionId}`),
          exerciseVersion: checkpoint.exerciseVersion,
          selectedOptionId: optionId,
          skipped: false,
          responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
        });
        setResult(res);
        setShowTranslation(true);
        onResult(res);
        autoResumeTimerRef.current = window.setTimeout(() => {
          autoResumeTimerRef.current = null;
          finishAndResume();
        }, 1200);
      } catch (err) {
        if (err instanceof ApiError && (err.code === "EXERCISE_EXPIRED" || err.status === 410)) {
          finishAndResume();
          return;
        }
        setError(err instanceof ApiError ? err.message : "Kết nối tạm gián đoạn. Bấm lại để thử.");
      } finally {
        setSubmitting(false);
      }
    },
    [
      checkpoint.exerciseVersion,
      checkpoint.instanceId,
      finishAndResume,
      getSubmissionId,
      onResult,
      result,
      submitting,
    ],
  );

  const handleSkip = useCallback(async () => {
    if (submitting || completedRef.current) {
      finishAndResume();
      return;
    }
    if (result) {
      finishAndResume();
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.submitExerciseAttempt({
        instanceId: checkpoint.instanceId,
        submissionId: getSubmissionId("skip"),
        exerciseVersion: checkpoint.exerciseVersion,
        skipped: true,
        responseMs: clampExerciseResponseMs(Date.now() - mountedAtRef.current),
      });
      onResult(res);
    } catch {
      // Never block video playback on skip error
    } finally {
      setSubmitting(false);
      finishAndResume();
    }
  }, [
    checkpoint.exerciseVersion,
    checkpoint.instanceId,
    finishAndResume,
    getSubmissionId,
    onResult,
    result,
    submitting,
  ]);

  const handleMute = useCallback(() => {
    onMuteForSession();
    finishAndResume();
  }, [finishAndResume, onMuteForSession]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;

      if (!result && !submitting) {
        const idx = Number(event.key) - 1;
        if (idx >= 0 && idx < checkpoint.options.length) {
          event.preventDefault();
          event.stopPropagation();
          void submitAnswer(checkpoint.options[idx]!.id);
          return;
        }
      }
      if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        event.stopPropagation();
        onReplaySnippet();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void handleSkip();
      } else if (result && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        event.stopPropagation();
        finishAndResume();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    checkpoint.options,
    finishAndResume,
    handleSkip,
    onReplaySnippet,
    result,
    submitAnswer,
    submitting,
  ]);

  const stepTag =
    checkpoint.stepTotal && checkpoint.stepTotal > 1
      ? `${checkpoint.stepIndex ?? 1}/${checkpoint.stepTotal}`
      : null;

  return (
    <div
      className="mid-video-check-overlay"
      role="dialog"
      aria-label="Kiểm tra nhanh giữa video"
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mid-check-head">
        <div className="mid-check-badges">
          <span className="mid-check-badge is-accent">
            <Sparkles size={12} /> Kiểm tra nhanh{stepTag ? ` · ${stepTag}` : ""}
          </span>
          <span className="mid-check-badge">{checkpoint.bandCode}</span>
        </div>
        <button
          type="button"
          className="mid-check-mute-btn"
          onClick={handleMute}
          title="Tắt hỏi giữa video trong phiên này"
        >
          <BellOff size={12} /> Tắt phiên này
        </button>
      </div>

      <p className={`mid-check-sentence lang-${checkpoint.language}`}>
        {checkpoint.sentenceBefore}
        <span
          className={`mid-check-blank ${
            result ? (result.correct ? "is-correct" : "is-reveal") : ""
          }`}
        >
          {result ? result.correctWord : "_____"}
        </span>
        {checkpoint.sentenceAfter}
      </p>

      {showTranslation && checkpoint.translationVi ? (
        <p className="mid-check-translation">{checkpoint.translationVi}</p>
      ) : null}

      <div className="mid-check-options" role="group" aria-label="Chọn từ vừa nghe">
        {checkpoint.options.map((opt, idx) => {
          const isSelected = selectedId === opt.id;
          const isCorrectOpt = result?.correctOptionId === opt.id;
          let cls = "";
          if (result) {
            if (isCorrectOpt) cls = "is-correct";
            else if (isSelected && !result.correct) cls = "is-wrong";
            else cls = "is-dimmed";
          } else if (isSelected) {
            cls = "is-selected";
          }
          return (
            <button
              key={opt.id}
              type="button"
              className={`mid-check-opt ${cls}`}
              disabled={submitting || result !== null}
              onClick={() => void submitAnswer(opt.id)}
            >
              <span className="mid-check-opt-key">{idx + 1}</span>
              <span className="mid-check-opt-text">{opt.text}</span>
              {result && isCorrectOpt ? <CheckCircle2 size={14} className="mid-check-icon" /> : null}
              {result && isSelected && !result.correct ? (
                <XCircle size={14} className="mid-check-icon" />
              ) : null}
            </button>
          );
        })}
      </div>

      {error ? (
        <p className="mid-check-error" role="alert">
          {error}
        </p>
      ) : null}

      {result ? (
        <div className={`mid-check-feedback ${result.correct ? "is-correct" : "is-wrong"}`}>
          <span>{result.explanationVi}</span>
          <button type="button" className="mid-check-resume-btn" onClick={finishAndResume}>
            <Play size={12} fill="currentColor" /> Tiếp tục
          </button>
        </div>
      ) : (
        <div className="mid-check-actions">
          <button
            type="button"
            className={`mid-check-util-btn ${replaying ? "is-playing" : ""}`}
            onClick={onReplaySnippet}
            disabled={replaying}
          >
            <RotateCcw size={13} /> {replaying ? "Đang nghe lại…" : "Nghe lại 4s (R)"}
          </button>
          {checkpoint.translationVi ? (
            <button
              type="button"
              className="mid-check-util-btn"
              onClick={() => setShowTranslation((prev) => !prev)}
            >
              {showTranslation ? <EyeOff size={13} /> : <Eye size={13} />}
              {showTranslation ? "Ẩn dịch" : "Gợi ý"}
            </button>
          ) : null}
          <button
            type="button"
            className="mid-check-skip-btn"
            disabled={submitting}
            onClick={() => void handleSkip()}
          >
            Bỏ qua <FastForward size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
