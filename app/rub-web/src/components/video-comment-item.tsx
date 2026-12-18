import { Check, ChevronRight, Heart, MoreHorizontal, Pencil, Sparkles, Trash2 } from "lucide-react";
import { memo } from "react";
import type { VideoComment } from "../../shared/contracts";
import { formatCommentRelativeTimeVi } from "../lib/comments";
import { formatCompactCount, getInitials } from "../lib/format";

export interface VideoCommentItemProps {
  comment: VideoComment;
  isReply?: boolean;
  isMenuOpen: boolean;
  isConfirmingDelete: boolean;
  isDeleting: boolean;
  onReply: (comment: VideoComment) => void;
  onEdit: (comment: VideoComment) => void;
  onToggleLike: (comment: VideoComment) => void;
  onToggleMenu: (commentId: string | null) => void;
  onRequestDelete: (commentId: string) => void;
  onConfirmDelete: (comment: VideoComment) => void;
  onCancelDelete: () => void;
}

export const VideoCommentItem = memo(function VideoCommentItem({
  comment,
  isReply = false,
  isMenuOpen,
  isConfirmingDelete,
  isDeleting,
  onReply,
  onEdit,
  onToggleLike,
  onToggleMenu,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: VideoCommentItemProps) {
  const isAi = comment.authorRole === "ai";
  const isEdited = comment.updatedAt !== comment.createdAt;
  const hasActions = comment.canEdit || comment.canDelete;
  const relativeTime = formatCommentRelativeTimeVi(comment.createdAt);

  return (
    <div className={`rub-comment-item${isReply ? " is-reply" : ""}${isAi ? " is-ai" : ""}`}>
      <div className={`rub-comment-avatar${isAi ? " is-ai" : ""}`} aria-hidden="true">
        {isAi ? <Sparkles size={isReply ? 12 : 15} /> : getInitials(comment.authorDisplayName)}
      </div>

      <div className="rub-comment-main">
        <div className="rub-comment-author-row">
          <span className="rub-comment-author">{comment.authorDisplayName}</span>
          {isAi && <span className="rub-comment-badge is-ai">AI</span>}
          {comment.replyToDisplayName && (
            <>
              <ChevronRight size={12} className="rub-comment-reply-arrow" aria-hidden="true" />
              <span className="rub-comment-reply-target">{comment.replyToDisplayName}</span>
            </>
          )}
          {comment.pinned && <span className="rub-comment-badge">Đã ghim</span>}
          {!isAi && comment.aiStatus === "resolved" && (
            <span className="rub-comment-badge is-resolved" title="AI đã đọc và xử lý góp ý này">
              <Check size={10} strokeWidth={2.6} aria-hidden="true" />
              Đã xử lý
            </span>
          )}
        </div>

        <p className="rub-comment-body">{comment.body}</p>

        <div className="rub-comment-meta">
          <time className="rub-comment-time" dateTime={comment.createdAt}>
            {relativeTime}
          </time>
          {isEdited && <span className="rub-comment-edited">Đã sửa</span>}
          <button
            type="button"
            className="rub-comment-meta-btn"
            onClick={() => onReply(comment)}
          >
            Trả lời
          </button>

          {hasActions && !isConfirmingDelete && (
            <div
              className={`rub-comment-menu-wrap${isMenuOpen ? " is-open" : ""}`}
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="rub-comment-more-btn"
                aria-label="Tùy chọn bình luận"
                aria-expanded={isMenuOpen}
                aria-haspopup="menu"
                onClick={() => onToggleMenu(isMenuOpen ? null : comment.id)}
              >
                <MoreHorizontal size={15} />
              </button>
              {isMenuOpen && (
                <div className="rub-comment-menu" role="menu">
                  {comment.canEdit && (
                    <button
                      type="button"
                      className="rub-comment-menu-item"
                      role="menuitem"
                      onClick={() => {
                        onToggleMenu(null);
                        onEdit(comment);
                      }}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      <span>Chỉnh sửa</span>
                    </button>
                  )}
                  {comment.canDelete && (
                    <button
                      type="button"
                      className="rub-comment-menu-item is-danger"
                      role="menuitem"
                      onClick={() => {
                        onToggleMenu(null);
                        onRequestDelete(comment.id);
                      }}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      <span>Xóa</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {isConfirmingDelete && (
            <div className="rub-comment-delete-confirm">
              <button
                type="button"
                className="rub-comment-meta-btn is-danger"
                disabled={isDeleting}
                onClick={() => onConfirmDelete(comment)}
              >
                {isDeleting ? "Đang xóa…" : "Xác nhận xóa"}
              </button>
              <button
                type="button"
                className="rub-comment-meta-btn"
                disabled={isDeleting}
                onClick={onCancelDelete}
              >
                Hủy
              </button>
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        className={`rub-comment-like-btn${comment.liked ? " is-active" : ""}`}
        aria-pressed={comment.liked}
        aria-label={comment.liked ? "Bỏ thích bình luận" : "Thích bình luận"}
        onClick={() => onToggleLike(comment)}
      >
        <Heart size={16} fill={comment.liked ? "currentColor" : "none"} strokeWidth={1.9} />
        {comment.likeCount > 0 && (
          <span className="rub-comment-like-count">{formatCompactCount(comment.likeCount)}</span>
        )}
      </button>
    </div>
  );
});
