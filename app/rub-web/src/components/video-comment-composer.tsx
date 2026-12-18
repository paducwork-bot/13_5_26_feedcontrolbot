import { ArrowUp, Check, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type RefObject, useEffect } from "react";
import type { VideoComment } from "../../shared/contracts";
import {
  COMMENT_COUNTER_THRESHOLD,
  MAX_COMMENT_LENGTH,
  QUICK_COMMENT_EMOJIS,
} from "../lib/comments";
import { getInitials } from "../lib/format";

export interface VideoCommentComposerProps {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  error: string;
  currentUserDisplayName: string;
  replyTarget: VideoComment | null;
  editingComment: VideoComment | null;
  onCancelReply: () => void;
  onCancelEdit: () => void;
  onInsertEmoji: (emoji: string) => void;
}

export function VideoCommentComposer({
  inputRef,
  value,
  onChange,
  onSubmit,
  submitting,
  error,
  currentUserDisplayName,
  replyTarget,
  editingComment,
  onCancelReply,
  onCancelEdit,
  onInsertEmoji,
}: VideoCommentComposerProps) {
  const trimmed = value.trim();
  const isEditing = editingComment !== null;
  const canSubmit =
    !submitting &&
    trimmed.length > 0 &&
    trimmed.length <= MAX_COMMENT_LENGTH &&
    (!isEditing || trimmed !== editingComment.body);
  const showCounter = value.length >= COMMENT_COUNTER_THRESHOLD;

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 108)}px`;
  }, [inputRef, value]);

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canSubmit) onSubmit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      if (canSubmit) onSubmit();
    }
  };

  const placeholder = isEditing
    ? "Chỉnh sửa bình luận..."
    : replyTarget
      ? `Trả lời ${replyTarget.authorDisplayName}...`
      : "Thêm bình luận...";

  return (
    <div className="rub-comments-footer">
      {error && (
        <p className="rub-comments-submit-error" role="alert">
          {error}
        </p>
      )}

      {(replyTarget || editingComment) && (
        <div className="rub-comments-context-bar">
          <span className="rub-comments-context-text">
            {isEditing ? (
              "Đang chỉnh sửa bình luận"
            ) : (
              <>
                Đang trả lời <strong>{replyTarget?.authorDisplayName}</strong>
              </>
            )}
          </span>
          <button
            type="button"
            className="rub-comments-context-cancel"
            aria-label={isEditing ? "Hủy chỉnh sửa" : "Hủy trả lời"}
            onClick={isEditing ? onCancelEdit : onCancelReply}
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div className="rub-comments-emoji-bar" aria-label="Biểu tượng cảm xúc nhanh">
        {QUICK_COMMENT_EMOJIS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className="rub-comments-emoji-btn"
            aria-label={`Chèn ${emoji}`}
            disabled={submitting}
            onClick={() => onInsertEmoji(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>

      <form className="rub-comments-composer" onSubmit={handleFormSubmit}>
        <div className="rub-comments-composer-avatar" aria-hidden="true">
          {getInitials(currentUserDisplayName)}
        </div>

        <div className="rub-comments-input-wrap">
          <textarea
            ref={inputRef}
            className="rub-comments-input"
            rows={1}
            maxLength={MAX_COMMENT_LENGTH}
            enterKeyHint="send"
            aria-label={placeholder}
            placeholder={placeholder}
            value={value}
            disabled={submitting}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {showCounter && (
            <span
              className={`rub-comments-char-count${value.length >= MAX_COMMENT_LENGTH ? " is-limit" : ""}`}
            >
              {value.length}/{MAX_COMMENT_LENGTH}
            </span>
          )}
        </div>

        <button
          type="submit"
          className={`rub-comments-send-btn${canSubmit ? " is-ready" : ""}`}
          disabled={!canSubmit}
          aria-label={isEditing ? "Lưu chỉnh sửa" : "Gửi bình luận"}
          title={isEditing ? "Lưu chỉnh sửa" : "Gửi bình luận"}
        >
          {isEditing ? <Check size={17} strokeWidth={2.6} /> : <ArrowUp size={18} strokeWidth={2.6} />}
        </button>
      </form>
    </div>
  );
}
