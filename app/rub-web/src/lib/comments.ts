import type { CommentSource, VideoComment, VideoCommentThread } from "../../shared/contracts";

export const MAX_COMMENT_LENGTH = 2000;
export const COMMENT_COUNTER_THRESHOLD = 1600;
export const COMMENTS_PAGE_SIZE = 30;
export const QUICK_COMMENT_EMOJIS = ["❤️", "😂", "😮", "😢", "😠", "🔥", "👍"] as const;

export function formatCommentRelativeTimeVi(isoString: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "vừa xong";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} giờ`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} ngày`;
  const date = new Date(ts);
  const now = new Date(nowMs);
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  if (date.getFullYear() === now.getFullYear()) {
    return `${day}-${month}`;
  }
  return `${day}-${month}-${date.getFullYear()}`;
}

export function insertCommentIntoThreads(
  threads: readonly VideoCommentThread[],
  comment: VideoComment,
): VideoCommentThread[] {
  if (!comment.parentId) {
    if (threads.some((item) => item.id === comment.id)) return [...threads];
    const nextThread: VideoCommentThread = { ...comment, replies: [] };
    if (comment.pinned) return [nextThread, ...threads];
    let insertAt = 0;
    while (insertAt < threads.length && threads[insertAt]?.pinned) {
      insertAt += 1;
    }
    return [...threads.slice(0, insertAt), nextThread, ...threads.slice(insertAt)];
  }

  let matched = false;
  const next = threads.map((thread) => {
    if (thread.id !== comment.parentId) return thread;
    matched = true;
    if (thread.replies.some((reply) => reply.id === comment.id)) return thread;
    return { ...thread, replies: [...thread.replies, comment] };
  });
  return matched ? next : [...threads];
}

export function updateCommentInThreads(
  threads: readonly VideoCommentThread[],
  updated: VideoComment,
): VideoCommentThread[] {
  return threads.map((thread) => {
    if (thread.id === updated.id) {
      return { ...updated, replies: thread.replies };
    }
    if (!updated.parentId || thread.id !== updated.parentId) return thread;
    const hasReply = thread.replies.some((reply) => reply.id === updated.id);
    if (!hasReply) return thread;
    return {
      ...thread,
      replies: thread.replies.map((reply) => (reply.id === updated.id ? updated : reply)),
    };
  });
}

export function removeCommentFromThreads(
  threads: readonly VideoCommentThread[],
  commentId: string,
): VideoCommentThread[] {
  const out: VideoCommentThread[] = [];
  for (const thread of threads) {
    if (thread.id === commentId) continue;
    const nextReplies = thread.replies.filter((reply) => reply.id !== commentId);
    out.push(
      nextReplies.length === thread.replies.length
        ? thread
        : { ...thread, replies: nextReplies },
    );
  }
  return out;
}

export function setCommentLikeInThreads(
  threads: readonly VideoCommentThread[],
  commentId: string,
  liked: boolean,
  likeCount: number,
): VideoCommentThread[] {
  return threads.map((thread) => {
    if (thread.id === commentId) {
      return { ...thread, liked, likeCount };
    }
    const hasReply = thread.replies.some((reply) => reply.id === commentId);
    if (!hasReply) return thread;
    return {
      ...thread,
      replies: thread.replies.map((reply) =>
        reply.id === commentId ? { ...reply, liked, likeCount } : reply,
      ),
    };
  });
}

export function mergeCommentPages(
  existing: readonly VideoCommentThread[],
  incoming: readonly VideoCommentThread[],
): VideoCommentThread[] {
  if (incoming.length === 0) return [...existing];
  const seen = new Set(existing.map((item) => item.id));
  const merged = [...existing];
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  return merged;
}

export function getActiveVideoCurrentTimeSec(source: CommentSource = "feed"): number | null {
  if (typeof document === "undefined") return null;
  const selector =
    source === "creator"
      ? ".creator-player-layer .feed-slide:not([inert]) video.native-video-element"
      : ".feed-column .feed-slide:not([inert]) video.native-video-element";
  const videoEl =
    document.querySelector<HTMLVideoElement>(selector) ??
    document.querySelector<HTMLVideoElement>(".feed-slide:not([inert]) video.native-video-element");
  if (!videoEl || !Number.isFinite(videoEl.currentTime) || videoEl.currentTime < 0) {
    return null;
  }
  return Number(videoEl.currentTime.toFixed(2));
}
