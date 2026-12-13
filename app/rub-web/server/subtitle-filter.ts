import type { SubtitleCue } from "../shared/subtitle-contracts.js";

const ALWAYS_HALLUCINATION_PATTERNS: readonly RegExp[] = [
  // Vietnamese Whisper training-data outros & fan-sub credits
  /hãy\s+(?:subscribe|đăng\s+k[ýí])\s+(?:cho\s+)?kênh\b.*?(?:ghiền\s+mì\s+gõ|la\s+la\s+school|faptv|để\s+không\s+bỏ\s+lỡ)/i,
  /(?:ghiền\s+mì\s+gõ|la\s+la\s+school)\s+để\s+không\s+bỏ\s+lỡ\s+những\s+video\s+hấp\s+dẫn/i,
  /^\s*(?:người\s+dịch|biên\s+dịch|phụ\s+đề(?:\s+tiếng\s+việt)?\s+bởi)\s*[:：]\s*\S+/i,
  // Chinese Whisper outros, Mingjing, YoYo TV, volunteer subtitle credits
  /请不吝点赞[\s,，]*订阅[\s,，]*转发[\s,，]*打赏支持明镜/,
  /打赏支持明镜与点点栏目/,
  /明镜需要您的支持[\s,，]*欢迎订阅明镜/,
  /^\s*(?:请不吝点赞|明镜没有打开|感谢订阅明镜)\s*[.。!！]*\s*$/,
  /优优独播剧场/,
  /yoyo\s+television\s+series\s+exclusive/i,
  /^\s*(?:中文)?字幕(?:志愿者|提供|制作|组|校对|翻译|之舵)(?:[\s:：\-].*)?$/,
  /^\s*中文字幕\s+李宗盛\b.*/,
  /^\s*(?:作词|作曲|编曲)(?:[\s/·,，]*(?:作词|作曲|编曲))*\s+李宗盛\b.*/,
  /(?:由\s*amara\.org\s*社[群区].*字幕|字幕由\s*amara\.org)/i,
  // Russian Whisper fan-sub credits & audio descriptions
  /субтитры\s+(?:создавал|сделал|делал|подогнал|подготовил)\b/i,
  /\bdimatorzok\b/i,
  /^\s*редактор\s+субтитров\b/i,
  /^\s*музыкальная\s+заставка\s*[.!?…]*\s*$/i,
  /^\s*(?:(?:динамичная|спокойная|вес[её]лая|тревожная|грустная|ритмичная|мелодичная)\s+)?музыка\s*[.!?…]*\s*$/i,
  // English Whisper credits & sound tags
  /subtitles?\s+by\s+(?:the\s+)?amara\.org\b/i,
  /^\s*(?:subtitled|captioned|transcribed|translated)\s+by\b.*/i,
  /^\s*(?:zither\s+harp|outro\s+music|intro\s+music|background\s+music|music\s+playing|music|intro|foreign|silence|applause|laughter)\s*[.!?…]*\s*$/i,
  // Korean Whisper news/credit hallucinations
  /mbc\s*뉴스\s*이덕영/i,
  /^\s*이\s*시각\s*세계였습니다\s*[.!?…]*\s*$/,
  /^\s*(?:한글)?자막\s*(?:제공|제작|번역|by)\b.*/i,
  // Japanese / Turkish / Spanish / German / French / Portuguese
  /^\s*(?:音楽|música)\s*[.。!?…]*\s*$/i,
  /^\s*altyazı\s+m\.?\s*k\.?\s*$/i,
  /^\s*subtítulos\s+realizados\s+por\b.*/i,
  /^\s*untertitel\s+(?:der|von)\s+amara\.org\b.*/i,
  /^\s*sous-titres\s+réalisés\s+par\b.*/i,
  /^\s*legendas\s+pela\s+comunidade\s+amara\.org\b.*/i,
];

const CONTEXTUAL_HALLUCINATION_EXACT = new Set<string>([
  "thank you",
  "thanks for watching",
  "thank you for watching",
  "thank you for watching this",
  "please subscribe",
  "like and subscribe",
  "we ll be right back",
  "well be right back",
  "we ll see you next time",
  "well see you next time",
  "see you next time",
  "the end",
  "bye",
  "bye bye",
  "you",
  "oh",
  "uh",
  "um",
  "ah",
  "hm",
  "hmm",
  "and",
  "so",
  "suscríbete al canal",
  "gracias por ver",
  "gracias por ver el video",
  "terima kasih telah menonton",
  "jangan lupa subscribe",
  "ご視聴ありがとうございました",
  "チャンネル登録お願いします",
  "ありがとうございました",
  "다음 영상에서 만나요",
  "시청해주셔서 감사합니다",
  "시청해 주셔서 감사합니다",
  "구독과 좋아요 부탁드립니다",
  "감사합니다",
  "谢谢观看",
  "感谢观看",
  "感谢收看",
  "谢谢大家",
  "谢谢收看",
  "продолжение следует",
  "спасибо за просмотр",
  "подписывайтесь на канал",
  "điểm đăng ký kênh để nhận thêm những video mới nhất",
  "đăng ký kênh để ủng hộ kênh của mình nhé",
  "cảm ơn các bạn đã theo dõi",
  "cảm ơn bạn đã theo dõi",
  "cảm ơn các bạn đã theo dõi và hẹn gặp lại",
  "vielen dank fürs zuschauen",
  "merci d avoir regardé",
  "양파",
  "ん",
]);

const REPEAT_HALLUCINATION_TOKENS = new Set<string>([
  "양파",
  "ん",
  "oh",
  "uh",
  "ah",
  "um",
  "hm",
  "hmm",
  "mhm",
  "the",
  "that",
  "we",
  "i",
  "you",
]);

const SFX_TAG_BODY_RE =
  /^(?:music|musik|âm\s*nhạc|nhạc|nhạc\s*nền|音乐|音楽|음악|música|музыка|singing|singen|ca\s*hát|hát|chơi\s*nhạc|applause|applaus|vỗ\s*tay|tiếng\s*vỗ\s*tay|掌声|laughter|laughing|gelächter|lachen|cười|tiếng\s*cười|cười\s*khịt\s*mũi|笑声|cheering|jubel|reo\s*hò|hoan\s*hô|sighs?|seufzt|thở\s*dài|gasps?|japst|thở\s*hổn\s*hển|sighs?\s+and\s+gasps?|cheering\s+and\s+applause|snorts?|schnauben|khịt\s*mũi|clears?\s+throat|hắng\s*giọng(?:\s+và\s+khịt\s*mũi)?|schreien|screaming|gào\s*thét|glocke|bell|chuông|coughing|coughs?|ho|sneezing|hắt\s*hơi|silence|im\s*lặng|chỉ\s*có\s*nhạc|foreign|inaudible|unintelligible|♪+|♫+)$/i;

const BRACKET_TOKEN_RE = /[\[\(【（]([^\]\)】）]{1,40})[\]\)】）]/g;
const PURE_NOTES_RE = /^[\s♪♫🎵🎶\-–—•*.,!?:;…~]+$/;
const ALNUM_RE = /[\p{L}\p{N}]/u;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const CJK_KANA_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const CHAR_STUTTER_RE = /(.)\1{11,}/u;
const UNIT_STUTTER_RE = /([^\s]{2,8})\1{5,}/u;
const WORD_STUTTER_RE = /\b(\p{L}+(?:\s+\p{L}+){0,2})(?:[\s,，]+\1){5,}\b/iu;

export function normalizeHallucinationText(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(NON_WORD_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isAlwaysHallucinationText(text: string): boolean {
  const cleaned = text.normalize("NFKC").trim();
  if (!cleaned) return true;
  return ALWAYS_HALLUCINATION_PATTERNS.some((pat) => pat.test(cleaned));
}

export function isContextualHallucinationText(text: string): boolean {
  const norm = normalizeHallucinationText(text);
  return !norm || CONTEXTUAL_HALLUCINATION_EXACT.has(norm);
}

export function isNonSpeechSfxCue(text: string): boolean {
  const raw = text.normalize("NFKC").trim();
  if (!raw) return true;
  if (PURE_NOTES_RE.test(raw)) return true;

  const tokens: string[] = [];
  BRACKET_TOKEN_RE.lastIndex = 0;
  let match = BRACKET_TOKEN_RE.exec(raw);
  while (match !== null) {
    tokens.push(match[1]!.trim());
    match = BRACKET_TOKEN_RE.exec(raw);
  }
  if (tokens.length === 0) return false;
  const remainder = raw.replace(BRACKET_TOKEN_RE, "").trim();
  if (remainder && !PURE_NOTES_RE.test(remainder)) return false;
  return tokens.every((tok) => SFX_TAG_BODY_RE.test(tok));
}

function hasIntraSegmentStutter(text: string): boolean {
  const cleaned = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (cleaned.length < 8) return false;
  return (
    CHAR_STUTTER_RE.test(cleaned) ||
    UNIT_STUTTER_RE.test(cleaned) ||
    WORD_STUTTER_RE.test(cleaned)
  );
}

export interface FilterSubtitleCuesOptions {
  isAsrSource: boolean;
  durationSec?: number | null;
  audioType?: string | null;
}

/**
 * Defense-in-depth filter for `rub-web` subtitle timelines and WebVTT responses.
 * Removes standalone SFX tags on all tracks and hallucinated Whisper cues on ASR tracks.
 */
export function filterSubtitleCues(
  cues: readonly SubtitleCue[],
  options: FilterSubtitleCuesOptions,
): SubtitleCue[] {
  const { isAsrSource, durationSec, audioType } = options;
  const dur = typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : null;

  if (!isAsrSource) {
    return cues
      .filter((cue) => !isNonSpeechSfxCue(cue.text))
      .map((cue, idx) => ({ ...cue, id: `c${idx}` }));
  }

  const kept: SubtitleCue[] = [];
  for (const cue of cues) {
    const text = cue.text.replace(/\s+/g, " ").trim();
    if (!text || !ALNUM_RE.test(text)) continue;
    if (isNonSpeechSfxCue(text)) continue;
    if (isAlwaysHallucinationText(text)) continue;
    if (text.includes("\ufffd")) continue;
    if (hasIntraSegmentStutter(text)) continue;

    const start = Number.isFinite(cue.start) ? cue.start : 0;
    const end = Number.isFinite(cue.end) ? cue.end : start + 0.05;
    const span = Math.max(0, end - start);

    if (dur !== null) {
      if (start >= dur - 0.15) continue;
      if (dur - start < 1.0 && end - dur >= 4.0) continue;
    }

    const overshotDur = dur !== null && end > dur + 1.5;
    const isLongWindow = span >= 24.0;
    const norm = normalizeHallucinationText(text);
    const compact = norm.replace(/\s+/g, "");
    const words = norm ? norm.split(" ") : [];

    if (
      isContextualHallucinationText(text) &&
      (isLongWindow || overshotDur || audioType === "ambient_only" || audioType === "silent")
    ) {
      continue;
    }
    if (isLongWindow) {
      if (overshotDur && compact.length <= 25) continue;
      if (
        compact.length <= 4 ||
        (!CJK_KANA_RE.test(compact) && words.length <= 2 && compact.length <= 14)
      ) {
        continue;
      }
    }

    const clampedStart = Math.max(0, Number(start.toFixed(3)));
    const rawEnd = Math.max(clampedStart + 0.05, Number(end.toFixed(3)));
    const clampedEnd = dur !== null && rawEnd > dur ? Number(Math.max(clampedStart + 0.05, dur).toFixed(3)) : rawEnd;

    kept.push({
      ...cue,
      start: clampedStart,
      end: clampedEnd,
      text,
    });
  }

  // Drop adjacent consecutive identical-cue Whisper loops while preserving 2x-4x drills
  const deduped: SubtitleCue[] = [];
  let idx = 0;
  while (idx < kept.length) {
    const normI = normalizeHallucinationText(kept[idx]!.text);
    let j = idx + 1;
    while (j < kept.length && normalizeHallucinationText(kept[j]!.text) === normI) {
      j += 1;
    }
    const run = kept.slice(idx, j);
    const runLen = run.length;
    const avgDur = run.reduce((acc, item) => acc + Math.max(0, item.end - item.start), 0) / runLen;
    const isLoop =
      runLen >= 6 ||
      (runLen >= 4 && avgDur <= 0.65) ||
      (runLen >= 3 && avgDur <= 0.25) ||
      (runLen >= 3 && REPEAT_HALLUCINATION_TOKENS.has(normI)) ||
      (runLen >= 3 && CONTEXTUAL_HALLUCINATION_EXACT.has(normI));
    if (!isLoop) {
      deduped.push(...run);
    }
    idx = j;
  }

  // Reject entire ASR track if only contextual outros remain
  if (deduped.length > 0 && deduped.every((c) => isContextualHallucinationText(c.text))) {
    return [];
  }

  return deduped.map((cue, newIdx) => ({ ...cue, id: `c${newIdx}` }));
}

function formatVttTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalMs = Math.round(safe * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

export function cuesToWebVtt(cues: readonly SubtitleCue[]): string {
  const lines: string[] = ["WEBVTT", ""];
  for (const cue of cues) {
    lines.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}`);
    lines.push(cue.text);
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}
