import type { SubtitleCue, SubtitleWordGloss } from "../../shared/contracts";

export interface SubtitleToken {
  id: string;
  cueId: string;
  text: string;
  normalized: string;
  startChar: number;
  endChar: number;
}

const WORD_PATTERN = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu;
const FALLBACK_TOKEN_PATTERN =
  /[\p{Script=Han}]+|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu;
const HAN_ORDINAL_PATTERN = /^第[一二三四五六七八九十百千万亿零〇两\d]+/u;
const SINGLE_HAN_TOKEN_PATTERN = /^[那这此从到和与的了是有在就都也不很还把被吗呢吧啊呀]/u;
const WORD_LIKE_PATTERN = /[\p{L}\p{N}]/u;
const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAN_PATTERN = /\p{Script=Han}/u;
const HAN_ONLY_PATTERN = /^[\p{Script=Han}]+$/u;
const SINGLE_HAN_PATTERN = /^\p{Script=Han}$/u;

const COMMON_STANDALONE_HAN_WORDS = new Set([
  "我", "你", "他", "她", "它", "这", "那", "哪", "谁", "的", "了", "吗", "呢", "吧",
  "啊", "呀", "哦", "嗯", "和", "与", "及", "或", "是", "有", "在", "不", "没", "也",
  "都", "就", "很", "还", "再", "又", "更", "最", "刚", "才", "会", "要", "能", "想",
  "把", "被", "给", "对", "用", "到", "从", "向", "为", "以",
]);

const COMMON_MULTI_HAN_WORDS = new Set([
  "可以", "没有", "不是", "还是", "但是", "因为", "所以", "然后", "如果", "就是",
  "已经", "现在", "时候", "什么", "怎么", "这里", "那里", "这样", "那个", "这个",
  "觉得", "知道", "喜欢", "需要", "不能", "不会", "不要",
]);

interface IntlWordSegment {
  segment: string;
  index: number;
  isWordLike?: boolean;
}

interface IntlWordSegmenter {
  segment(input: string): Iterable<IntlWordSegment>;
}

type IntlWithSegmenter = typeof Intl & {
  Segmenter?: new (
    locales?: string | string[],
    options?: { granularity: "word" },
  ) => IntlWordSegmenter;
};

interface RawTokenSegment {
  text: string;
  startChar: number;
}

function normalizeSegmenterLanguage(language?: string): string | undefined {
  const normalized = language?.toLowerCase() ?? "";
  if (/^(zh|cmn|yue|chinese)/.test(normalized)) return "zh";
  if (/^(ja|jpn|japanese)/.test(normalized)) return "ja";
  if (/^(ko|kor|korean)/.test(normalized)) return "ko";
  return undefined;
}

function createToken(
  cue: SubtitleCue,
  text: string,
  startChar: number,
  index: number,
): SubtitleToken {
  return {
    id: `${cue.id}:token:${index}`,
    cueId: cue.id,
    text,
    normalized: text.toLowerCase(),
    startChar,
    endChar: startChar + text.length,
  };
}

function shouldSplitAmbiguousHanSegment(text: string): boolean {
  if (!HAN_ONLY_PATTERN.test(text) || text.length !== 2 || COMMON_MULTI_HAN_WORDS.has(text)) {
    return false;
  }
  return Array.from(text).every((ch) => COMMON_STANDALONE_HAN_WORDS.has(ch));
}

function shouldMergeSingleHanSegments(left: RawTokenSegment, right: RawTokenSegment): boolean {
  if (!SINGLE_HAN_PATTERN.test(left.text) || !SINGLE_HAN_PATTERN.test(right.text)) return false;
  const pair = `${left.text}${right.text}`;
  if (COMMON_MULTI_HAN_WORDS.has(pair)) return true;
  if (COMMON_STANDALONE_HAN_WORDS.has(left.text) || COMMON_STANDALONE_HAN_WORDS.has(right.text)) {
    return false;
  }
  return true;
}

function normalizeCjkSegments(rawSegments: RawTokenSegment[]): RawTokenSegment[] {
  const splitSegments = rawSegments.flatMap((seg) => {
    if (!shouldSplitAmbiguousHanSegment(seg.text)) return [seg];
    let offset = seg.startChar;
    return Array.from(seg.text).map((ch) => {
      const entry = { text: ch, startChar: offset };
      offset += ch.length;
      return entry;
    });
  });

  const normalized: RawTokenSegment[] = [];
  let idx = 0;
  while (idx < splitSegments.length) {
    const cur = splitSegments[idx]!;
    const next = splitSegments[idx + 1];
    if (next && shouldMergeSingleHanSegments(cur, next)) {
      normalized.push({ text: `${cur.text}${next.text}`, startChar: cur.startChar });
      idx += 2;
    } else {
      normalized.push(cur);
      idx += 1;
    }
  }
  return normalized;
}

function segmentHanRun(text: string, startChar: number): RawTokenSegment[] {
  const segments: RawTokenSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const remaining = text.slice(cursor);
    const ordinal = remaining.match(HAN_ORDINAL_PATTERN)?.[0];
    const single = remaining.match(SINGLE_HAN_TOKEN_PATTERN)?.[0];
    const seg = ordinal ?? single ?? remaining.slice(0, Math.min(2, remaining.length));
    segments.push({ text: seg, startChar: startChar + cursor });
    cursor += seg.length;
  }
  return segments;
}

const segmenterCache = new Map<string, IntlWordSegmenter>();
const tokenResultCache = new Map<string, SubtitleToken[]>();
const MAX_TOKEN_RESULT_CACHE = 4000;

function cacheTokenResult(key: string, tokens: SubtitleToken[]): SubtitleToken[] {
  if (tokenResultCache.size >= MAX_TOKEN_RESULT_CACHE) {
    const oldest = tokenResultCache.keys().next().value;
    if (oldest) tokenResultCache.delete(oldest);
  }
  tokenResultCache.set(key, tokens);
  return tokens;
}

/**
 * Ported directly from `language-extension` (`tokenizeSubtitle.ts`) so token boundaries
 * behave identically across OnlyDict and rub-web.
 */
export function tokenizeSubtitle(cue: SubtitleCue, language?: string): SubtitleToken[] {
  const resultKey = `${cue.id}\0${language ?? ""}\0${cue.text}`;
  const cached = tokenResultCache.get(resultKey);
  if (cached) return cached;

  if (!CJK_PATTERN.test(cue.text)) {
    return cacheTokenResult(
      resultKey,
      Array.from(cue.text.matchAll(WORD_PATTERN)).map((match, index) =>
        createToken(cue, match[0], match.index ?? 0, index),
      ),
    );
  }

  const Segmenter = (Intl as IntlWithSegmenter).Segmenter;
  if (!Segmenter) {
    const raw = Array.from(cue.text.matchAll(FALLBACK_TOKEN_PATTERN)).flatMap((match) => {
      const text = match[0];
      const startChar = match.index ?? 0;
      return HAN_PATTERN.test(text) ? segmentHanRun(text, startChar) : [{ text, startChar }];
    });
    return cacheTokenResult(
      resultKey,
      normalizeCjkSegments(raw).map((seg, idx) => createToken(cue, seg.text, seg.startChar, idx)),
    );
  }

  const locale = normalizeSegmenterLanguage(language);
  const cacheKey = locale ?? "default";
  let segmenter = segmenterCache.get(cacheKey);
  if (!segmenter) {
    segmenter = new Segmenter(locale, { granularity: "word" });
    segmenterCache.set(cacheKey, segmenter);
  }

  const rawSegments = Array.from(segmenter.segment(cue.text))
    .filter((seg) => Boolean(seg.isWordLike) && WORD_LIKE_PATTERN.test(seg.segment))
    .map((seg) => ({ text: seg.segment, startChar: seg.index }));

  return cacheTokenResult(
    resultKey,
    normalizeCjkSegments(rawSegments).map((seg, idx) =>
      createToken(cue, seg.text, seg.startChar, idx),
    ),
  );
}

export function findActiveCueIndex(cues: readonly SubtitleCue[], seconds: number): number {
  const len = cues.length;
  if (len === 0) return -1;

  // Binary search for the rightmost cue with cue.start <= seconds (O(log N) for 1000+ cue videos)
  let lo = 0;
  let hi = len - 1;
  let upper = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid]!.start <= seconds) {
      upper = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (upper < 0) return -1;

  // Walk backward across a tiny local window to handle overlapping cues cleanly
  let activeIndex = -1;
  let activeStart = Number.NEGATIVE_INFINITY;
  const floor = Math.max(0, upper - 8);
  for (let i = upper; i >= floor; i -= 1) {
    const cue = cues[i]!;
    if (seconds >= cue.start && seconds < cue.end) {
      if (cue.start >= activeStart) {
        activeStart = cue.start;
        activeIndex = i;
      }
    }
  }
  return activeIndex;
}

export function getSubtitleCueIndexAtTime(cues: readonly SubtitleCue[], seconds: number): number {
  const active = findActiveCueIndex(cues, seconds);
  if (active >= 0) return active;
  if (cues.length === 0) return -1;

  let lo = 0;
  let hi = cues.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid]!.start <= seconds) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

const AUTO_PAUSE_MAX_STEP_SEC = 1.0;

export function shouldAutoPauseAfterCue(input: {
  cue?: SubtitleCue | null;
  currentTime: number;
  previousTime?: number;
}): boolean {
  if (!input.cue || input.previousTime === undefined) return false;
  const step = input.currentTime - input.previousTime;
  return (
    step >= 0 &&
    step <= AUTO_PAUSE_MAX_STEP_SEC &&
    input.previousTime < input.cue.end &&
    input.currentTime >= input.cue.end
  );
}

const UNICODE_LETTER_RE = /\p{L}/u;

function findSubstringRange(
  haystack: string,
  needle: string,
): { start: number; end: number } | null {
  const cleanNeedle = needle.trim();
  if (!haystack || !cleanNeedle) return null;
  const lowerHaystack = haystack.toLowerCase();
  const lowerNeedle = cleanNeedle.toLowerCase();
  const isCjk = CJK_PATTERN.test(cleanNeedle);

  let cursor = 0;
  while (cursor < lowerHaystack.length) {
    const idx = lowerHaystack.indexOf(lowerNeedle, cursor);
    if (idx < 0) return null;
    const end = idx + lowerNeedle.length;
    if (isCjk) return { start: idx, end };
    const prevCh = idx > 0 ? haystack[idx - 1]! : "";
    const nextCh = end < haystack.length ? haystack[end]! : "";
    if ((!prevCh || !UNICODE_LETTER_RE.test(prevCh)) && (!nextCh || !UNICODE_LETTER_RE.test(nextCh))) {
      return { start: idx, end };
    }
    cursor = idx + 1;
  }
  return null;
}

export function findCueWordGloss(
  cue: SubtitleCue | null | undefined,
  tokenText: string,
): SubtitleWordGloss | null {
  const glosses = cue?.glosses;
  if (!glosses || glosses.length === 0) return null;
  const needle = tokenText.trim().toLowerCase();
  if (!needle) return null;

  for (const g of glosses) {
    if (g.source.trim().toLowerCase() === needle) return g;
  }
  for (const g of glosses) {
    if (g.phrase && findSubstringRange(g.phrase, tokenText)) return g;
  }
  for (const g of glosses) {
    if (g.source.length > needle.length && findSubstringRange(g.source, tokenText)) return g;
  }
  return null;
}

export function isTokenInSourcePhrase(
  tokenText: string,
  sourcePhrase?: string | null,
): boolean {
  if (!sourcePhrase || !tokenText.trim()) return false;
  return findSubstringRange(sourcePhrase, tokenText) !== null;
}

export interface HighlightSegment {
  text: string;
  highlighted: boolean;
}

export function splitTextWithHighlight(
  sentence: string,
  highlightSpan?: string | null,
): HighlightSegment[] {
  if (!sentence) return [];
  if (!highlightSpan?.trim()) return [{ text: sentence, highlighted: false }];
  const range = findSubstringRange(sentence, highlightSpan);
  if (!range) return [{ text: sentence, highlighted: false }];

  const segments: HighlightSegment[] = [];
  if (range.start > 0) {
    segments.push({ text: sentence.slice(0, range.start), highlighted: false });
  }
  segments.push({ text: sentence.slice(range.start, range.end), highlighted: true });
  if (range.end < sentence.length) {
    segments.push({ text: sentence.slice(range.end), highlighted: false });
  }
  return segments;
}
