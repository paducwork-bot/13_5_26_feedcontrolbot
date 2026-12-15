import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getBaseLanguageCode,
  type SubtitleCue,
  type SubtitleTimelineResponse,
  type SubtitleTranslateStreamEvent,
  type WarehouseVideo,
} from "../../shared/contracts";
import { api } from "./api";

interface CachedTimelineEntry {
  timeline: SubtitleTimelineResponse;
  cuesByIndex: Map<number, SubtitleCue>;
  totalCues: number;
}

const timelineCache = new Map<string, CachedTimelineEntry>();
const MAX_TIMELINE_CACHE = 40;
const TIMELINE_RETRY_DELAYS_MS = [800, 2000] as const;

const INITIAL_CHUNK_LIMIT = 40;
const NEXT_CHUNK_LIMIT = 160;
const SEEK_CHUNK_LIMIT = 60;

const URGENT_STREAM_BATCH_SIZE = 10;
const VIEWPORT_STREAM_BATCH_SIZE = 14;
const BACKGROUND_STREAM_BATCH_SIZE = 16;
const PREFETCH_STREAM_BATCH_SIZE = 8;
const MAX_CONCURRENT_STREAMS_ACTIVE = 2;
const MAX_CONCURRENT_STREAMS_PREFETCH = 1;
const INDEX_FAILURE_COOLDOWN_MS = 12_000;
const NONLATIN_ANY_RE =
  /[\u0370-\u03ff\u0400-\u04ff\u0530-\u05ff\u0600-\u077f\u0900-\u0eff\u1000-\u10ff\u1200-\u137f\u1780-\u17ff\u3040-\u30ff\u3130-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

function cueNeedsTransliteration(text: string): boolean {
  return NONLATIN_ANY_RE.test(text);
}

function cacheTimelineEntry(key: string, entry: CachedTimelineEntry): void {
  if (timelineCache.has(key)) {
    timelineCache.delete(key);
  }
  timelineCache.set(key, entry);
  if (timelineCache.size > MAX_TIMELINE_CACHE) {
    const oldest = timelineCache.keys().next().value;
    if (oldest) timelineCache.delete(oldest);
  }
}

function mergeCuePreservingEnrichment(
  existing: SubtitleCue | undefined,
  incoming: SubtitleCue,
): SubtitleCue {
  if (!existing) return incoming;
  const translation = existing.translation?.trim() || incoming.translation?.trim() || undefined;
  const sourceTransliteration =
    existing.sourceTransliteration?.trim() || incoming.sourceTransliteration?.trim() || undefined;
  const glosses =
    existing.glosses && existing.glosses.length > 0
      ? existing.glosses
      : incoming.glosses && incoming.glosses.length > 0
        ? incoming.glosses
        : undefined;
  if (
    existing.text === incoming.text &&
    existing.start === incoming.start &&
    existing.end === incoming.end &&
    existing.translation === translation &&
    existing.sourceTransliteration === sourceTransliteration &&
    existing.glosses === glosses
  ) {
    return existing;
  }
  return {
    ...incoming,
    ...(translation ? { translation } : {}),
    ...(sourceTransliteration ? { sourceTransliteration } : {}),
    ...(glosses ? { glosses } : {}),
  };
}

function buildSortedCuesWithIndices(cuesByIndex: ReadonlyMap<number, SubtitleCue>): {
  cues: SubtitleCue[];
  indices: number[];
} {
  const entries = Array.from(cuesByIndex.entries()).sort((a, b) => a[0] - b[0]);
  const cues = new Array<SubtitleCue>(entries.length);
  const indices = new Array<number>(entries.length);
  for (let i = 0; i < entries.length; i += 1) {
    indices[i] = entries[i]![0];
    cues[i] = entries[i]![1];
  }
  return { cues, indices };
}

function findNextUnloadedOffset(
  cuesByIndex: ReadonlyMap<number, SubtitleCue>,
  totalCues: number,
): number | null {
  for (let i = 0; i < totalCues; i += 1) {
    if (!cuesByIndex.has(i)) return i;
  }
  return null;
}

export interface UseSubtitleTimelineResult {
  timeline: SubtitleTimelineResponse | null;
  loading: boolean;
  loadingMore: boolean;
  translating: boolean;
  totalCues: number;
  translatedCount: number;
  error: string;
  warmWindowAround: (currentTime: number, options?: { urgent?: boolean }) => void;
  warmCueRange: (startPos: number, endPos: number) => void;
  retry: () => void;
}

export function useSubtitleTimeline(params: {
  video: WarehouseVideo;
  active: boolean;
  prefetch?: boolean;
  enabled: boolean;
  trackIndex: number;
  targetLang: string;
  needTranslation: boolean;
  needPronunciation: boolean;
  needGlossAlignment?: boolean;
}): UseSubtitleTimelineResult {
  const {
    video,
    active,
    prefetch = false,
    enabled,
    trackIndex,
    targetLang,
    needTranslation,
    needPronunciation,
    needGlossAlignment = true,
  } = params;
  const hasTrack = video.subtitles.length > 0 && trackIndex < video.subtitles.length;
  const shouldLoad = (active || prefetch) && enabled && hasTrack;
  const cacheKey = `${video.key}:${trackIndex}:${targetLang}`;

  const [timeline, setTimeline] = useState<SubtitleTimelineResponse | null>(() =>
    hasTrack ? (timelineCache.get(cacheKey)?.timeline ?? null) : null,
  );
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [error, setError] = useState("");
  const [retrySeq, setRetrySeq] = useState(0);

  const timelineRef = useRef<SubtitleTimelineResponse | null>(timeline);
  timelineRef.current = timeline;

  const cuesByIndexRef = useRef<Map<number, SubtitleCue>>(new Map());
  const sortedIndicesRef = useRef<number[]>([]);
  const totalCuesRef = useRef<number>(0);

  const inFlightIndicesRef = useRef<Set<number>>(new Set());
  const failedIndexUntilRef = useRef<Map<number, number>>(new Map());
  const attemptedRmIndicesRef = useRef<Set<number>>(new Set());
  const activeStreamsRef = useRef<Map<AbortController, { priority: 1 | 2 | 3 }>>(new Map());
  const seekChunkControllerRef = useRef<AbortController | null>(null);
  const lastSeekFetchSecRef = useRef<number>(-1);
  const pendingFlushRef = useRef<boolean>(false);

  const inFlightAlignRef = useRef<Set<string>>(new Set());
  const attemptedAlignCueIdsRef = useRef<Set<string>>(new Set());

  const playbackTimeRef = useRef<number>(0);
  const urgentListRangeRef = useRef<{ startPos: number; endPos: number } | null>(null);

  const mountedKeyRef = useRef(cacheKey);
  mountedKeyRef.current = cacheKey;
  const activeRef = useRef(active);
  activeRef.current = active;
  const shouldLoadRef = useRef(shouldLoad);
  shouldLoadRef.current = shouldLoad;
  const needTranslationRef = useRef(needTranslation);
  needTranslationRef.current = needTranslation;
  const needPronunciationRef = useRef(needPronunciation);
  needPronunciationRef.current = needPronunciation;
  const needGlossAlignmentRef = useRef(needGlossAlignment);
  needGlossAlignmentRef.current = needGlossAlignment;

  const abortAllStreams = useCallback(() => {
    for (const ctrl of activeStreamsRef.current.keys()) {
      ctrl.abort();
    }
    activeStreamsRef.current.clear();
    inFlightIndicesRef.current.clear();
    if (seekChunkControllerRef.current) {
      seekChunkControllerRef.current.abort();
      seekChunkControllerRef.current = null;
    }
    setTranslating(false);
  }, []);

  const commitTimelineFromMap = useCallback(
    (baseMeta?: SubtitleTimelineResponse | null) => {
      const meta = baseMeta ?? timelineRef.current;
      if (!meta) return null;
      const totalCues = Math.max(totalCuesRef.current, cuesByIndexRef.current.size);
      totalCuesRef.current = totalCues;
      const { cues, indices } = buildSortedCuesWithIndices(cuesByIndexRef.current);
      sortedIndicesRef.current = indices;
      const hasMore = cuesByIndexRef.current.size < totalCues;
      const isSameLanguage =
        getBaseLanguageCode(meta.targetLanguage) !== "auto" &&
        getBaseLanguageCode(meta.targetLanguage) === getBaseLanguageCode(meta.sourceLanguage);
      const allTranslated =
        !hasMore &&
        (isSameLanguage ||
          cues.every((c) => !c.text.trim() || Boolean(c.translation?.trim())));
      const nextTimeline: SubtitleTimelineResponse = {
        ...meta,
        totalCues,
        hasMore,
        hasPretranslated: meta.hasPretranslated || allTranslated,
        cues,
      };
      timelineRef.current = nextTimeline;
      cacheTimelineEntry(cacheKey, {
        timeline: nextTimeline,
        cuesByIndex: new Map(cuesByIndexRef.current),
        totalCues,
      });
      setTimeline(nextTimeline);
      return nextTimeline;
    },
    [cacheKey],
  );

  const scheduleMicrotaskFlush = useCallback(() => {
    if (pendingFlushRef.current) return;
    pendingFlushRef.current = true;
    queueMicrotask(() => {
      pendingFlushRef.current = false;
      if (mountedKeyRef.current !== cacheKey) return;
      commitTimelineFromMap();
    });
  }, [cacheKey, commitTimelineFromMap]);

  const mergeChunkResponse = useCallback(
    (data: SubtitleTimelineResponse): SubtitleTimelineResponse | null => {
      const chunkOffset = data.chunkOffset ?? 0;
      const incomingTotal = Math.max(
        data.totalCues ?? chunkOffset + data.cues.length,
        totalCuesRef.current,
        chunkOffset + data.cues.length,
      );
      totalCuesRef.current = incomingTotal;
      for (let i = 0; i < data.cues.length; i += 1) {
        const canonicalIndex = chunkOffset + i;
        const incoming = data.cues[i]!;
        const existing = cuesByIndexRef.current.get(canonicalIndex);
        cuesByIndexRef.current.set(
          canonicalIndex,
          mergeCuePreservingEnrichment(existing, incoming),
        );
      }
      return commitTimelineFromMap(data);
    },
    [commitTimelineFromMap],
  );

  const scheduleTranslationsRef = useRef<() => void>(() => {});

  const dispatchStreamBatch = useCallback(
    (
      current: SubtitleTimelineResponse,
      canonicalIndices: number[],
      wantTranslation: boolean,
      wantPronunciation: boolean,
      priority: 1 | 2 | 3,
    ) => {
      if (canonicalIndices.length === 0) return;

      const items: Array<{ index: number; text: string; needTransliteration: boolean }> = [];
      const requestedRmIndices = new Set<number>();
      for (const idx of canonicalIndices) {
        const cue = cuesByIndexRef.current.get(idx);
        if (!cue || !cue.text.trim()) continue;
        const needRm =
          wantPronunciation &&
          !cue.sourceTransliteration?.trim() &&
          cueNeedsTransliteration(cue.text) &&
          !attemptedRmIndicesRef.current.has(idx);
        if (needRm) requestedRmIndices.add(idx);
        items.push({
          index: idx,
          text: cue.text,
          needTransliteration: needRm,
        });
      }
      if (items.length === 0) return;

      const controller = new AbortController();
      activeStreamsRef.current.set(controller, { priority });
      for (const item of items) {
        inFlightIndicesRef.current.add(item.index);
      }
      setTranslating(true);

      const receivedIndices = new Set<number>();
      const anyNeedRm = items.some((it) => it.needTransliteration);
      const batchCacheKey = cacheKey;

      const handleEvent = (ev: SubtitleTranslateStreamEvent) => {
        if (mountedKeyRef.current !== batchCacheKey) return;
        receivedIndices.add(ev.index);
        inFlightIndicesRef.current.delete(ev.index);
        failedIndexUntilRef.current.delete(ev.index);

        const orig = cuesByIndexRef.current.get(ev.index);
        if (!orig) return;
        const nextTr = ev.translation?.trim();
        const nextRm = ev.transliteration?.trim();
        if (requestedRmIndices.has(ev.index) && !nextRm) {
          attemptedRmIndicesRef.current.add(ev.index);
        }
        const updated: SubtitleCue = {
          ...orig,
          ...(wantTranslation && nextTr && !orig.translation ? { translation: nextTr } : {}),
          ...(wantPronunciation && nextRm && !orig.sourceTransliteration
            ? { sourceTransliteration: nextRm }
            : {}),
        };
        if (
          updated.translation !== orig.translation ||
          updated.sourceTransliteration !== orig.sourceTransliteration
        ) {
          cuesByIndexRef.current.set(ev.index, updated);
          scheduleMicrotaskFlush();
        }
      };

      void api
        .translateSubtitleStream(
          {
            sourceLang: current.sourceLanguage || "auto",
            targetLang: current.targetLanguage,
            includeTransliteration: anyNeedRm,
            items,
          },
          handleEvent,
          controller.signal,
        )
        .catch(() => {
          // Handled in finally via receivedIndices cooldown
        })
        .finally(() => {
          activeStreamsRef.current.delete(controller);
          const now = Date.now();
          for (const item of items) {
            inFlightIndicesRef.current.delete(item.index);
            if (!receivedIndices.has(item.index) && !controller.signal.aborted) {
              failedIndexUntilRef.current.set(item.index, now + INDEX_FAILURE_COOLDOWN_MS);
            }
          }
          if (activeStreamsRef.current.size === 0) {
            setTranslating(false);
          }
          if (
            mountedKeyRef.current === batchCacheKey &&
            !controller.signal.aborted &&
            receivedIndices.size > 0
          ) {
            scheduleTranslationsRef.current();
          }
        });
    },
    [cacheKey, scheduleMicrotaskFlush],
  );

  const scheduleTranslations = useCallback(() => {
    const current = timelineRef.current;
    if (!current || !shouldLoadRef.current || current.cues.length === 0) return;

    const isSameLanguage =
      getBaseLanguageCode(current.targetLanguage) !== "auto" &&
      getBaseLanguageCode(current.targetLanguage) === getBaseLanguageCode(current.sourceLanguage);

    const wantTranslation = needTranslationRef.current && !isSameLanguage;
    const wantPronunciation = needPronunciationRef.current && current.needsTransliteration;
    if (!wantTranslation && !wantPronunciation) return;

    const isActive = activeRef.current;
    const maxStreams = isActive ? MAX_CONCURRENT_STREAMS_ACTIVE : MAX_CONCURRENT_STREAMS_PREFETCH;
    const cues = current.cues;
    const indices = sortedIndicesRef.current;
    const now = Date.now();

    const isCueMissing = (pos: number): number | null => {
      const cue = cues[pos];
      const canonicalIdx = indices[pos];
      if (!cue || canonicalIdx === undefined || !cue.text.trim()) return null;
      if (inFlightIndicesRef.current.has(canonicalIdx)) return null;
      const coolUntil = failedIndexUntilRef.current.get(canonicalIdx) ?? 0;
      if (now < coolUntil) return null;
      const missingTr = wantTranslation && !cue.translation?.trim();
      const missingRm =
        wantPronunciation &&
        !cue.sourceTransliteration?.trim() &&
        cueNeedsTransliteration(cue.text) &&
        !attemptedRmIndicesRef.current.has(canonicalIdx);
      return missingTr || missingRm ? canonicalIdx : null;
    };

    const pickNextBatch = (): { indices: number[]; priority: 1 | 2 | 3 } | null => {
      const curTime = playbackTimeRef.current;

      // Priority 1: Immediate playback window (or opening 8 cues during next-video prefetch)
      const p1Limit = isActive ? URGENT_STREAM_BATCH_SIZE : PREFETCH_STREAM_BATCH_SIZE;
      const p1Batch: number[] = [];
      for (let pos = 0; pos < cues.length; pos += 1) {
        const cue = cues[pos]!;
        if (cue.end < curTime - 1.5) continue;
        if (cue.start > curTime + 45 && p1Batch.length >= 6) break;
        const missingIdx = isCueMissing(pos);
        if (missingIdx !== null) {
          p1Batch.push(missingIdx);
          if (p1Batch.length >= p1Limit) break;
        }
      }
      if (p1Batch.length > 0) return { indices: p1Batch, priority: 1 };

      if (!isActive) return null;

      // Priority 2: Visible SubtitleListPanel scroll viewport (so scrolling to 19:10 translates immediately!)
      const range = urgentListRangeRef.current;
      if (range && cues.length > 0) {
        const startPos = Math.max(0, Math.min(cues.length - 1, range.startPos - 2));
        const endPos = Math.max(startPos, Math.min(cues.length - 1, range.endPos + 10));
        const p2Batch: number[] = [];
        for (let pos = startPos; pos <= endPos; pos += 1) {
          const missingIdx = isCueMissing(pos);
          if (missingIdx !== null) {
            p2Batch.push(missingIdx);
            if (p2Batch.length >= VIEWPORT_STREAM_BATCH_SIZE) break;
          }
        }
        if (p2Batch.length > 0) return { indices: p2Batch, priority: 2 };
      }

      // Priority 3: Continuous background progressive fill across the rest of the active video
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return null;
      }
      let anchorPos = 0;
      for (let pos = 0; pos < cues.length; pos += 1) {
        if (cues[pos]!.end >= curTime) {
          anchorPos = pos;
          break;
        }
      }
      const p3Batch: number[] = [];
      for (let step = 0; step < cues.length; step += 1) {
        const pos = (anchorPos + step) % cues.length;
        const missingIdx = isCueMissing(pos);
        if (missingIdx !== null) {
          p3Batch.push(missingIdx);
          if (p3Batch.length >= BACKGROUND_STREAM_BATCH_SIZE) break;
        }
      }
      return p3Batch.length > 0 ? { indices: p3Batch, priority: 3 } : null;
    };

    // Preempt a lower-priority background stream if urgent playback (P1) or scrolled viewport (P2) needs a slot now
    if (activeStreamsRef.current.size >= maxStreams) {
      const candidate = pickNextBatch();
      if (candidate && candidate.priority < 3) {
        for (const [ctrl, meta] of activeStreamsRef.current.entries()) {
          if (meta.priority === 3) {
            activeStreamsRef.current.delete(ctrl);
            ctrl.abort();
            dispatchStreamBatch(
              current,
              candidate.indices,
              wantTranslation,
              wantPronunciation,
              candidate.priority,
            );
            break;
          }
        }
      }
      return;
    }

    while (activeStreamsRef.current.size < maxStreams) {
      const nextBatch = pickNextBatch();
      if (!nextBatch) break;
      dispatchStreamBatch(
        current,
        nextBatch.indices,
        wantTranslation,
        wantPronunciation,
        nextBatch.priority,
      );
    }
  }, [dispatchStreamBatch]);

  scheduleTranslationsRef.current = scheduleTranslations;

  const retry = useCallback(() => {
    failedIndexUntilRef.current.clear();
    attemptedRmIndicesRef.current.clear();
    setError("");
    setRetrySeq((n) => n + 1);
  }, []);

  // Load initial chunk (0..39) immediately, then stream remaining chunks progressively when active
  useEffect(() => {
    abortAllStreams();
    failedIndexUntilRef.current.clear();
    attemptedRmIndicesRef.current.clear();
    inFlightAlignRef.current.clear();
    attemptedAlignCueIdsRef.current.clear();
    urgentListRangeRef.current = null;
    playbackTimeRef.current = 0;
    lastSeekFetchSecRef.current = -1;

    if (!shouldLoad) {
      setLoading(false);
      setLoadingMore(false);
      return;
    }

    const controller = new AbortController();
    let retryTimer: number | null = null;
    const effectCacheKey = cacheKey;

    const loadRemainingChunks = async () => {
      if (!activeRef.current) return;
      if (cuesByIndexRef.current.size >= totalCuesRef.current) {
        setLoadingMore(false);
        return;
      }
      setLoadingMore(true);
      try {
        while (!controller.signal.aborted && activeRef.current) {
          const nextOffset = findNextUnloadedOffset(cuesByIndexRef.current, totalCuesRef.current);
          if (nextOffset === null) break;
          const chunkData = await api.subtitleTimeline(
            video.platform,
            video.postId,
            trackIndex,
            targetLang,
            controller.signal,
            { offset: nextOffset, limit: NEXT_CHUNK_LIMIT },
          );
          if (controller.signal.aborted || mountedKeyRef.current !== effectCacheKey) return;
          mergeChunkResponse(chunkData);
          scheduleTranslationsRef.current();
          if (chunkData.cues.length === 0) break;
        }
      } catch {
        // Keep already-loaded chunks usable; seeking or retry can fetch remaining chunks
      } finally {
        if (!controller.signal.aborted && mountedKeyRef.current === effectCacheKey) {
          setLoadingMore(false);
        }
      }
    };

    const cached = timelineCache.get(cacheKey);
    if (cached) {
      cuesByIndexRef.current = new Map(cached.cuesByIndex);
      totalCuesRef.current = cached.totalCues;
      const { indices } = buildSortedCuesWithIndices(cuesByIndexRef.current);
      sortedIndicesRef.current = indices;
      timelineRef.current = cached.timeline;
      setTimeline(cached.timeline);
      setLoading(false);
      setError("");
      scheduleTranslationsRef.current();
      if (active && cuesByIndexRef.current.size < cached.totalCues) {
        void loadRemainingChunks();
      } else {
        setLoadingMore(false);
      }
      return () => {
        controller.abort();
        abortAllStreams();
      };
    }

    cuesByIndexRef.current = new Map();
    sortedIndicesRef.current = [];
    totalCuesRef.current = 0;
    setLoading(true);
    setLoadingMore(false);
    setError("");

    const runInitialFetch = (attempt: number) => {
      api
        .subtitleTimeline(
          video.platform,
          video.postId,
          trackIndex,
          targetLang,
          controller.signal,
          { offset: 0, limit: INITIAL_CHUNK_LIMIT },
        )
        .then((data) => {
          if (controller.signal.aborted || mountedKeyRef.current !== effectCacheKey) return;
          mergeChunkResponse(data);
          setLoading(false);
          setError("");
          // Start translating Chunk 0 immediately in parallel with background chunk loading!
          scheduleTranslationsRef.current();
          if (activeRef.current && data.hasMore) {
            void loadRemainingChunks();
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          const retryDelay = TIMELINE_RETRY_DELAYS_MS[attempt];
          if (active && retryDelay !== undefined) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!controller.signal.aborted) {
                runInitialFetch(attempt + 1);
              }
            }, retryDelay);
            return;
          }
          setError(err instanceof Error ? err.message : "Không tải được phụ đề.");
          setLoading(false);
        });
    };

    runInitialFetch(0);

    return () => {
      controller.abort();
      abortAllStreams();
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [
    abortAllStreams,
    active,
    cacheKey,
    mergeChunkResponse,
    retrySeq,
    shouldLoad,
    targetLang,
    trackIndex,
    video.platform,
    video.postId,
  ]);

  // Resume progressive translation when tab becomes visible or translation/pinyin toggles turn ON
  useEffect(() => {
    if (!shouldLoad) return;
    scheduleTranslations();
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleTranslationsRef.current();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [active, needPronunciation, needTranslation, scheduleTranslations, shouldLoad]);

  const scheduleAlignAround = useCallback(
    (currentTime: number) => {
      const current = timelineRef.current;
      if (!current || !activeRef.current || !shouldLoadRef.current || !needGlossAlignmentRef.current) {
        return;
      }
      const isSameLanguage =
        getBaseLanguageCode(current.targetLanguage) !== "auto" &&
        getBaseLanguageCode(current.targetLanguage) === getBaseLanguageCode(current.sourceLanguage);
      if (isSameLanguage) return;

      // Never let word-alignment compete with urgent visible subtitle translation streams
      if (activeStreamsRef.current.size > 0) return;

      const alignItems: Array<{ cueId: string; text: string; translation: string }> = [];
      for (let i = 0; i < current.cues.length; i += 1) {
        const cue = current.cues[i]!;
        if (cue.end < currentTime - 2) continue;
        if (cue.start > currentTime + 28 && alignItems.length >= 4) break;
        if (
          cue.text.trim() &&
          cue.translation?.trim() &&
          (!cue.glosses || cue.glosses.length === 0) &&
          !attemptedAlignCueIdsRef.current.has(cue.id)
        ) {
          alignItems.push({
            cueId: cue.id,
            text: cue.text,
            translation: cue.translation,
          });
          if (alignItems.length >= 6) break;
        }
      }
      if (alignItems.length === 0) return;

      const alignBatchKey = `${cacheKey}:align:${alignItems[0]!.cueId}:${alignItems[alignItems.length - 1]!.cueId}`;
      if (inFlightAlignRef.current.has(alignBatchKey)) return;
      inFlightAlignRef.current.add(alignBatchKey);
      for (const item of alignItems) {
        attemptedAlignCueIdsRef.current.add(item.cueId);
      }

      const alignCacheKey = cacheKey;
      void api
        .alignSubtitleCues({
          sourceLang: current.sourceLanguage || "auto",
          targetLang: current.targetLanguage,
          items: alignItems,
        })
        .then((res) => {
          if (mountedKeyRef.current !== alignCacheKey) return;
          const byId = new Map(
            res.alignments
              .filter((a) => a.glosses.length > 0)
              .map((a) => [a.cueId, a.glosses]),
          );
          if (byId.size === 0) return;
          let changed = false;
          for (const [idx, cue] of cuesByIndexRef.current.entries()) {
            const nextGlosses = byId.get(cue.id);
            if (!nextGlosses || (cue.glosses && cue.glosses.length > 0)) continue;
            cuesByIndexRef.current.set(idx, { ...cue, glosses: nextGlosses });
            changed = true;
          }
          if (changed) {
            commitTimelineFromMap();
          }
        })
        .catch(() => {
          // Silent degrade: interactive hover/click falls back cleanly to lookup API
        })
        .finally(() => {
          inFlightAlignRef.current.delete(alignBatchKey);
        });
    },
    [cacheKey, commitTimelineFromMap],
  );

  const warmWindowAround = useCallback(
    (currentTime: number, options?: { urgent?: boolean }) => {
      playbackTimeRef.current = Math.max(0, currentTime);
      const current = timelineRef.current;
      if (!current || !shouldLoadRef.current) return;

      // If user scrubbed to a timestamp whose chunk hasn't loaded yet, jump-fetch that segment immediately!
      if (
        activeRef.current &&
        totalCuesRef.current > cuesByIndexRef.current.size &&
        current.cues.length > 0
      ) {
        const lastLoadedCue = current.cues[current.cues.length - 1]!;
        const covered = current.cues.some(
          (c) => c.start <= currentTime + 2 && c.end >= currentTime - 2,
        );
        if (
          !covered &&
          (options?.urgent || currentTime > lastLoadedCue.end + 1) &&
          Math.abs(currentTime - lastSeekFetchSecRef.current) > 4
        ) {
          lastSeekFetchSecRef.current = currentTime;
          if (seekChunkControllerRef.current) {
            seekChunkControllerRef.current.abort();
          }
          const seekCtrl = new AbortController();
          seekChunkControllerRef.current = seekCtrl;
          const seekCacheKey = cacheKey;
          void api
            .subtitleTimeline(
              video.platform,
              video.postId,
              trackIndex,
              targetLang,
              seekCtrl.signal,
              { startSec: currentTime, limit: SEEK_CHUNK_LIMIT },
            )
            .then((chunkData) => {
              if (seekCtrl.signal.aborted || mountedKeyRef.current !== seekCacheKey) return;
              mergeChunkResponse(chunkData);
              scheduleTranslationsRef.current();
            })
            .catch(() => {
              // Background chunk loader will still converge
            })
            .finally(() => {
              if (seekChunkControllerRef.current === seekCtrl) {
                seekChunkControllerRef.current = null;
              }
            });
        }
      }

      scheduleTranslations();
      scheduleAlignAround(currentTime);
    },
    [
      cacheKey,
      mergeChunkResponse,
      scheduleAlignAround,
      scheduleTranslations,
      targetLang,
      trackIndex,
      video.platform,
      video.postId,
    ],
  );

  const warmCueRange = useCallback(
    (startPos: number, endPos: number) => {
      urgentListRangeRef.current = { startPos, endPos };
      scheduleTranslations();
    },
    [scheduleTranslations],
  );

  // Trigger alignment once translations finish streaming in around current playback time
  const hasAnyTranslation = Boolean(timeline?.cues.some((c) => Boolean(c.translation?.trim())));
  useEffect(() => {
    if (!timelineRef.current || !shouldLoad || !active) return;
    if (needGlossAlignment && hasAnyTranslation && !translating) {
      scheduleAlignAround(playbackTimeRef.current);
    }
  }, [active, hasAnyTranslation, needGlossAlignment, scheduleAlignAround, shouldLoad, translating]);

  const totalCues = timeline ? Math.max(timeline.totalCues ?? 0, timeline.cues.length) : 0;
  const translatedCount = useMemo(() => {
    if (!timeline) return 0;
    let count = 0;
    for (const cue of timeline.cues) {
      if (cue.translation?.trim()) count += 1;
    }
    return count;
  }, [timeline]);

  return {
    timeline,
    loading,
    loadingMore,
    translating,
    totalCues,
    translatedCount,
    error,
    warmWindowAround,
    warmCueRange,
    retry,
  };
}
