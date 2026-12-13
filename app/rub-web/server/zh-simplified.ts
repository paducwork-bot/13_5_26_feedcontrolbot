import { getBaseLanguageCode } from "../shared/subtitle-contracts.js";
import { ZH_PHRASE_EXCEPTIONS, ZH_SIMP_CHARS, ZH_TRAD_CHARS } from "./zh-simplified-data.js";

const HAN_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const KANA_CHAR_RE = /[\u3040-\u30ff\u31f0-\u31ff]/;
const HANGUL_CHAR_RE = /[\uac00-\ud7af\u1100-\u11ff]/;
const TIMESTAMP_LINE_RE =
  /^\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})/;

let charMapCache: Map<string, string> | null = null;
let phraseMapCache: Map<string, string> | null = null;

function getMaps(): { charMap: Map<string, string>; phraseMap: Map<string, string> } {
  if (!charMapCache || !phraseMapCache) {
    const cm = new Map<string, string>();
    const len = Math.min(ZH_TRAD_CHARS.length, ZH_SIMP_CHARS.length);
    for (let i = 0; i < len; i += 1) {
      cm.set(ZH_TRAD_CHARS[i]!, ZH_SIMP_CHARS[i]!);
    }
    const pm = new Map<string, string>(Object.entries(ZH_PHRASE_EXCEPTIONS));
    charMapCache = cm;
    phraseMapCache = pm;
  }
  return { charMap: charMapCache, phraseMap: phraseMapCache };
}

/**
 * Converts Traditional Chinese text to Mainland Simplified Chinese (`zh-Hans`)
 * with phrase-level disambiguation (e.g. 著名/乾隆/瞭望/慰藉/覆盖).
 * Fast-paths strings containing no Han characters.
 */
export function toSimplifiedChinese(text: string): string {
  if (!text || !HAN_CHAR_RE.test(text)) return text;
  const { charMap, phraseMap } = getMaps();
  const n = text.length;
  let changed = false;
  let out = "";
  let i = 0;

  while (i < n) {
    let matched = false;
    for (let len = 4; len >= 2; len -= 1) {
      if (i + len <= n) {
        const sub = text.slice(i, i + len);
        const replacement = phraseMap.get(sub);
        if (replacement !== undefined) {
          if (replacement !== sub) changed = true;
          out += replacement;
          i += len;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      const ch = text[i]!;
      const mapped = charMap.get(ch);
      if (mapped !== undefined) {
        changed = true;
        out += mapped;
      } else {
        out += ch;
      }
      i += 1;
    }
  }
  return changed ? out : text;
}

/**
 * Returns true when subtitles/text are Chinese (never Japanese or Korean).
 */
export function isChineseSubtitleContext(
  lang: string | null | undefined,
  sampleText?: string | null,
): boolean {
  const base = getBaseLanguageCode(lang);
  if (base === "zh") return true;
  if (base !== "auto") return false;
  if (!sampleText) return false;
  if (KANA_CHAR_RE.test(sampleText) || HANGUL_CHAR_RE.test(sampleText)) return false;
  return HAN_CHAR_RE.test(sampleText);
}

/**
 * Normalizes any Chinese variant code (`zh-Hant`, `zh-TW`, `zh-HK`, `zh-CN`) to `zh-Hans`
 * (or preserves `zh`) once text has been converted to Simplified Chinese.
 */
export function normalizeChineseToSimplifiedLangCode(lang: string): string {
  const lower = lang.trim().replace(/_/g, "-").toLowerCase();
  if (lower === "zh-hant" || lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo") {
    return "zh-Hans";
  }
  return lang;
}

/**
 * Converts only caption text lines inside a WebVTT document to Simplified Chinese,
 * leaving headers, cue IDs, and timestamps completely untouched.
 */
export function simplifyChineseWebVtt(vtt: string): string {
  if (!vtt || !HAN_CHAR_RE.test(vtt)) return vtt;
  return vtt
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (
        !trimmed ||
        trimmed.startsWith("WEBVTT") ||
        trimmed.startsWith("NOTE") ||
        trimmed.startsWith("STYLE") ||
        trimmed.startsWith("REGION") ||
        trimmed.startsWith("Kind:") ||
        trimmed.startsWith("Language:") ||
        TIMESTAMP_LINE_RE.test(trimmed)
      ) {
        return line;
      }
      return toSimplifiedChinese(line);
    })
    .join("\n");
}
