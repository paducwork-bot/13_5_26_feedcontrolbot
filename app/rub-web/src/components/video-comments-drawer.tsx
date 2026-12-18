import { ChevronDown, ChevronUp, MessageCircle, RotateCcw, X } from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type {
  CommentSource,
  VideoComment,
  VideoCommentThread,
  WarehouseVideo,
} from "../../shared/contracts";
import { api } from "../lib/api";
import {
  COMMENTS_PAGE_SIZE,
  getActiveVideoCurrentTimeSec,
  insertCommentIntoThreads,
  MAX_COMMENT_LENGTH,
  mergeCommentPages,
  removeCommentFromThreads,
  setCommentLikeInThreads,
  updateCommentInThreads,
} from "../lib/comments";
import { formatCompactCount } from "../lib/format";
import { VideoCommentComposer } from "./video-comment-composer";
import { VideoCommentItem } from "./video-comment-item";

const MAX_CACHED_DRAFTS = 20;

export interface VideoCommentsDrawerProps {
  video: WarehouseVideo;
  source: CommentSource;
  initialCount?: number;
  /** Optional preloaded threads for SSR/unit tests. */
  initialThreads?: VideoCommentThread[];
  currentUserDisplayName?: string;
  onClose: () => void;
  onCountChange?: (videoKey: string, totalCount: number) => void;
  /** Render inline without createPortal (used in SSR/unit tests). */
  disablePortal?: boolean;
}

export function VideoCommentsDrawer({
  video,
  source,
  initialCount = 0,
  initialThreads,
  currentUserDisplayName = "Bạn",
  onClose,
  onCountChange,
  disablePortal = false,
}: VideoCommentsDrawerProps) {
  const titleId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const draftsRef = useRef<Map<string, string>>(new Map());
  const likingIdsRef = useRef<Set<string>>(new Set());

  const [threads, setThreads] = useState<VideoCommentThread[]>(() => initialThreads ?? []);
  const [totalCount, setTotalCount] = useState<number>(() =>
    initialThreads
      ? initialThreads.reduce((acc, item) => acc + 1 + item.replies.length, 0)
      : initialCount,
  );
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [loading, setLoading] = useState<boolean>(() => initialThreads === undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  const [draft, setDraft] = useState(() => draftsRef.current.get(video.key) ?? "");
  const [replyTarget, setReplyTarget] = useState<VideoComment | null>(null);
  const [editingComment, setEditingComment] = useState<VideoComment | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [dragY, setDragY] = useState(0);
  const dragRef = useRef<{ pointerId: number | null; startY: number }>({
    pointerId: null,
    startY: 0,
  });
  const [isOverlayViewport, setIsOverlayViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 850px)").matches : false,
  );
  const [portalTarget, setPortalTarget] = useState<Element | null>(() =>
    typeof document !== "undefined" ? document.fullscreenElement || document.body : null,
  );

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const initialCountRef = useRef(initialCount);
  initialCountRef.current = initialCount;
  const videoKeyRef = useRef(video.key);
  videoKeyRef.current = video.key;

  const uiStateRef = useRef({
    openMenuId,
    confirmDeleteId,
    editingComment,
    replyTarget,
  });
  uiStateRef.current = { openMenuId, confirmDeleteId, editingComment, replyTarget };

  // Keep portal inside active fullscreen element so the drawer stays visible in fullscreen mode.
  useEffect(() => {
    if (disablePortal || typeof document === "undefined") return;
    const syncPortal = () => {
      setPortalTarget(document.fullscreenElement || document.body);
    };
    syncPortal();
    document.addEventListener("fullscreenchange", syncPortal);
    return () => document.removeEventListener("fullscreenchange", syncPortal);
  }, [disablePortal]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 850px)");
    const sync = () => setIsOverlayViewport(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // Focus composer on fine-pointer desktop on first open; focus close button on touch to avoid keyboard pop.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const isFineDesktop =
      window.matchMedia("(min-width: 851px) and (pointer: fine)").matches;
    if (isFineDesktop) {
      inputRef.current?.focus({ preventScroll: true });
    } else {
      closeBtnRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // Capture Escape so comments close before CreatorFeedPlayer or fullscreen.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector(".od-settings-backdrop, .mobile-sheet-backdrop") !== null) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const st = uiStateRef.current;
      if (st.openMenuId) {
        setOpenMenuId(null);
      } else if (st.confirmDeleteId) {
        setConfirmDeleteId(null);
      } else if (st.editingComment) {
        setEditingComment(null);
        setDraft(draftsRef.current.get(videoKeyRef.current) ?? "");
        setSubmitError("");
      } else if (st.replyTarget) {
        setReplyTarget(null);
        setSubmitError("");
      } else {
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // Reset per-video state and fetch comments whenever the active video changes.
  useEffect(() => {
    if (initialThreads !== undefined) return;
    setThreads([]);
    setTotalCount(initialCountRef.current);
    setNextCursor(null);
    setLoading(true);
    setLoadingMore(false);
    setLoadError("");
    setReplyTarget(null);
    setEditingComment(null);
    setSubmitError("");
    setExpandedIds(new Set());
    setOpenMenuId(null);
    setConfirmDeleteId(null);
    setDraft(draftsRef.current.get(video.key) ?? "");
    if (listRef.current) listRef.current.scrollTop = 0;

    const controller = new AbortController();
    api
      .videoComments(video.platform, video.postId, { cursor: 0, limit: COMMENTS_PAGE_SIZE }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setThreads(res.items);
        setTotalCount(res.totalCount);
        setNextCursor(res.nextCursor);
        onCountChangeRef.current?.(video.key, res.totalCount);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : "Không tải được bình luận.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [initialThreads, reloadTick, video.key, video.platform, video.postId]);

  const handleDraftChange = useCallback(
    (nextValue: string) => {
      setDraft(nextValue);
      setSubmitError("");
      if (!editingComment) {
        const map = draftsRef.current;
        if (nextValue.trim()) {
          if (map.has(video.key)) map.delete(video.key);
          map.set(video.key, nextValue);
          if (map.size > MAX_CACHED_DRAFTS) {
            const oldestKey = map.keys().next().value;
            if (oldestKey !== undefined) map.delete(oldestKey);
          }
        } else {
          map.delete(video.key);
        }
      }
    },
    [editingComment, video.key],
  );

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || nextCursor === null) return;
    setLoadingMore(true);
    setLoadError("");
    try {
      const res = await api.videoComments(video.platform, video.postId, {
        cursor: nextCursor,
        limit: COMMENTS_PAGE_SIZE,
      });
      if (videoKeyRef.current !== video.key) return;
      setThreads((prev) => mergeCommentPages(prev, res.items));
      setTotalCount(res.totalCount);
      setNextCursor(res.nextCursor);
    } catch (err) {
      if (videoKeyRef.current !== video.key) return;
      setLoadError(err instanceof Error ? err.message : "Không tải thêm được bình luận.");
    } finally {
      if (videoKeyRef.current === video.key) setLoadingMore(false);
    }
  }, [loadingMore, nextCursor, video.key, video.platform, video.postId]);

  const handleSubmit = useCallback(async () => {
    const trimmed = draft.trim();
    if (!trimmed || trimmed.length > MAX_COMMENT_LENGTH || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    const activeKey = video.key;

    try {
      if (editingComment) {
        const res = await api.updateVideoComment(editingComment.id, trimmed);
        if (videoKeyRef.current !== activeKey) return;
        setThreads((prev) => updateCommentInThreads(prev, res.comment));
        setEditingComment(null);
        setDraft(draftsRef.current.get(activeKey) ?? "");
      } else {
        const videoTimeSec = getActiveVideoCurrentTimeSec(source);
        const res = await api.createVideoComment(video.platform, video.postId, {
          body: trimmed,
          parentId: replyTarget?.id ?? null,
          videoTimeSec,
          source,
        });
        if (videoKeyRef.current !== activeKey) return;
        setThreads((prev) => insertCommentIntoThreads(prev, res.comment));
        setTotalCount(res.totalCount);
        onCountChangeRef.current?.(activeKey, res.totalCount);
        if (res.comment.parentId) {
          const parentId = res.comment.parentId;
          setExpandedIds((prev) => {
            if (prev.has(parentId)) return prev;
            const next = new Set(prev);
            next.add(parentId);
            return next;
          });
        } else if (listRef.current) {
          listRef.current.scrollTo({ top: 0, behavior: "smooth" });
        }
        draftsRef.current.delete(activeKey);
        setDraft("");
        setReplyTarget(null);
      }
    } catch (err) {
      if (videoKeyRef.current !== activeKey) return;
      setSubmitError(err instanceof Error ? err.message : "Không thể gửi bình luận. Thử lại nhé.");
    } finally {
      if (videoKeyRef.current === activeKey) setSubmitting(false);
    }
  }, [draft, editingComment, replyTarget?.id, source, submitting, video.key, video.platform, video.postId]);

  const handleReply = useCallback((comment: VideoComment) => {
    setEditingComment((prev) => {
      if (prev) setDraft(draftsRef.current.get(videoKeyRef.current) ?? "");
      return null;
    });
    setReplyTarget(comment);
    setSubmitError("");
    setOpenMenuId(null);
    setConfirmDeleteId(null);
    window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }, []);

  const handleEdit = useCallback((comment: VideoComment) => {
    setReplyTarget(null);
    setEditingComment(comment);
    setDraft(comment.body);
    setSubmitError("");
    setConfirmDeleteId(null);
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingComment(null);
    setDraft(draftsRef.current.get(videoKeyRef.current) ?? "");
    setSubmitError("");
  }, []);

  const handleCancelReply = useCallback(() => {
    setReplyTarget(null);
    setSubmitError("");
  }, []);

  const handleInsertEmoji = useCallback(
    (emoji: string) => {
      const next = `${draft}${emoji}`.slice(0, MAX_COMMENT_LENGTH);
      handleDraftChange(next);
      inputRef.current?.focus({ preventScroll: true });
    },
    [draft, handleDraftChange],
  );

  const handleToggleLike = useCallback((comment: VideoComment) => {
    if (likingIdsRef.current.has(comment.id)) return;
    likingIdsRef.current.add(comment.id);
    const prevLiked = comment.liked;
    const prevCount = comment.likeCount;
    const nextLiked = !prevLiked;
    const nextCount = Math.max(0, prevCount + (nextLiked ? 1 : -1));
    setThreads((prev) => setCommentLikeInThreads(prev, comment.id, nextLiked, nextCount));

    void api
      .toggleCommentLike(comment.id, nextLiked)
      .then((res) => {
        setThreads((prev) => setCommentLikeInThreads(prev, res.id, res.liked, res.likeCount));
      })
      .catch(() => {
        setThreads((prev) => setCommentLikeInThreads(prev, comment.id, prevLiked, prevCount));
        setSubmitError("Không thể cập nhật lượt thích lúc này.");
      })
      .finally(() => {
        likingIdsRef.current.delete(comment.id);
      });
  }, []);

  const handleConfirmDelete = useCallback(
    async (comment: VideoComment) => {
      if (deletingId) return;
      setDeletingId(comment.id);
      setSubmitError("");
      const activeKey = video.key;
      try {
        const res = await api.deleteVideoComment(comment.id);
        if (videoKeyRef.current !== activeKey) return;
        setThreads((prev) => removeCommentFromThreads(prev, comment.id));
        setTotalCount(res.totalCount);
        onCountChangeRef.current?.(activeKey, res.totalCount);
        setConfirmDeleteId(null);
        if (editingComment?.id === comment.id || replyTarget?.id === comment.id) {
          setEditingComment(null);
          setReplyTarget(null);
          setDraft(draftsRef.current.get(activeKey) ?? "");
        }
      } catch (err) {
        if (videoKeyRef.current !== activeKey) return;
        setSubmitError(err instanceof Error ? err.message : "Không thể xóa bình luận.");
      } finally {
        if (videoKeyRef.current === activeKey) setDeletingId(null);
      }
    },
    [deletingId, editingComment?.id, replyTarget?.id, video.key],
  );

  const toggleExpandThread = useCallback((threadId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(threadId)) next.delete(threadId);
      else next.add(threadId);
      return next;
    });
  }, []);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button > 0) return;
    if (typeof window === "undefined" || !window.matchMedia("(max-width: 650px)").matches) return;
    if ((event.target as HTMLElement | null)?.closest("button")) return;
    dragRef.current = { pointerId: event.pointerId, startY: event.clientY };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic capture errors
    }
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    setDragY(Math.max(0, event.clientY - dragRef.current.startY));
  };

  const handleHeaderPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current.pointerId !== event.pointerId) return;
    const dy = Math.max(0, event.clientY - dragRef.current.startY);
    dragRef.current.pointerId = null;
    setDragY(0);
    if (dy >= 68) onClose();
  };

  if (!disablePortal && (typeof document === "undefined" || !portalTarget)) {
    return null;
  }

  const headerLabel =
    totalCount > 0 ? `${formatCompactCount(totalCount)} bình luận` : "Bình luận";
  const drawerStyle =
    dragY > 0 ? ({ transform: `translate3d(0, ${dragY}px, 0)` } as CSSProperties) : undefined;

  const content = (
    <div
      className="rub-comments-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && isOverlayViewport) {
          onClose();
        }
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
    >
      <aside
        className={`rub-comments-drawer${dragY > 0 ? " is-dragging" : ""}`}
        style={drawerStyle}
        role="dialog"
        aria-modal={isOverlayViewport}
        aria-labelledby={titleId}
        onClick={() => {
          if (openMenuId) setOpenMenuId(null);
        }}
      >
        <div
          className="rub-comments-handle-zone"
          onPointerDown={handleHeaderPointerDown}
          onPointerMove={handleHeaderPointerMove}
          onPointerUp={handleHeaderPointerUp}
          onPointerCancel={handleHeaderPointerUp}
        >
          <div className="rub-comments-grabber" aria-hidden="true" />
          <header className="rub-comments-header">
            <span className="rub-comments-header-spacer" aria-hidden="true" />
            <h2 id={titleId} className="rub-comments-title">
              {headerLabel}
            </h2>
            <button
              ref={closeBtnRef}
              type="button"
              className="rub-comments-close-btn"
              aria-label="Đóng bình luận"
              title="Đóng"
              onClick={onClose}
            >
              <X size={20} />
            </button>
          </header>
        </div>

        <div ref={listRef} className="rub-comments-list" aria-busy={loading || undefined}>
          {loading && threads.length === 0 ? (
            <div className="rub-comments-skeleton-list" aria-label="Đang tải bình luận">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="rub-comment-skeleton">
                  <span className="rub-comment-skeleton-avatar" />
                  <div className="rub-comment-skeleton-lines">
                    <span className="rub-comment-skeleton-line is-short" />
                    <span className="rub-comment-skeleton-line" />
                    <span className="rub-comment-skeleton-line is-medium" />
                  </div>
                </div>
              ))}
            </div>
          ) : loadError && threads.length === 0 ? (
            <div className="rub-comments-empty" role="alert">
              <p className="rub-comments-empty-title">{loadError}</p>
              <button
                type="button"
                className="secondary-button rub-comments-retry-btn"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                <RotateCcw size={14} />
                <span>Thử lại</span>
              </button>
            </div>
          ) : threads.length === 0 ? (
            <div className="rub-comments-empty" role="status">
              <MessageCircle size={34} strokeWidth={1.6} className="rub-comments-empty-icon" aria-hidden="true" />
              <p className="rub-comments-empty-title">Chưa có bình luận nào</p>
              <p className="rub-comments-empty-hint">
                Để lại góp ý cho video này để AI đọc và cải thiện.
              </p>
            </div>
          ) : (
            <ul className="rub-comments-threads" role="list">
              {threads.map((thread) => {
                const isExpanded = expandedIds.has(thread.id);
                const replyCount = thread.replies.length;
                return (
                  <li key={thread.id} className="rub-comment-thread">
                    <VideoCommentItem
                      comment={thread}
                      isMenuOpen={openMenuId === thread.id}
                      isConfirmingDelete={confirmDeleteId === thread.id}
                      isDeleting={deletingId === thread.id}
                      onReply={handleReply}
                      onEdit={handleEdit}
                      onToggleLike={handleToggleLike}
                      onToggleMenu={setOpenMenuId}
                      onRequestDelete={setConfirmDeleteId}
                      onConfirmDelete={handleConfirmDelete}
                      onCancelDelete={() => setConfirmDeleteId(null)}
                    />

                    {replyCount > 0 && (
                      <div className="rub-comment-replies-wrap">
                        {isExpanded && (
                          <ul className="rub-comment-replies" role="list">
                            {thread.replies.map((reply) => (
                              <li key={reply.id}>
                                <VideoCommentItem
                                  comment={reply}
                                  isReply
                                  isMenuOpen={openMenuId === reply.id}
                                  isConfirmingDelete={confirmDeleteId === reply.id}
                                  isDeleting={deletingId === reply.id}
                                  onReply={handleReply}
                                  onEdit={handleEdit}
                                  onToggleLike={handleToggleLike}
                                  onToggleMenu={setOpenMenuId}
                                  onRequestDelete={setConfirmDeleteId}
                                  onConfirmDelete={handleConfirmDelete}
                                  onCancelDelete={() => setConfirmDeleteId(null)}
                                />
                              </li>
                            ))}
                          </ul>
                        )}

                        <button
                          type="button"
                          className="rub-comment-replies-toggle"
                          aria-expanded={isExpanded}
                          onClick={() => toggleExpandThread(thread.id)}
                        >
                          <span className="rub-comment-replies-line" aria-hidden="true" />
                          <span>
                            {isExpanded ? "Ẩn" : `Xem ${replyCount} câu trả lời`}
                          </span>
                          {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {loadError && threads.length > 0 && (
            <p className="rub-comments-inline-error" role="alert">
              {loadError}
            </p>
          )}

          {nextCursor !== null && (
            <div className="rub-comments-load-more-wrap">
              <button
                type="button"
                className="rub-comments-load-more"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? "Đang tải thêm…" : "Xem thêm bình luận"}
              </button>
            </div>
          )}
        </div>

        <VideoCommentComposer
          inputRef={inputRef}
          value={draft}
          onChange={handleDraftChange}
          onSubmit={() => void handleSubmit()}
          submitting={submitting}
          error={submitError}
          currentUserDisplayName={currentUserDisplayName}
          replyTarget={replyTarget}
          editingComment={editingComment}
          onCancelReply={handleCancelReply}
          onCancelEdit={handleCancelEdit}
          onInsertEmoji={handleInsertEmoji}
        />
      </aside>
    </div>
  );

  return disablePortal ? content : createPortal(content, portalTarget!);
}
