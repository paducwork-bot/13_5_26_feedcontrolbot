import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  getBaseLanguageCode,
  getVideoSubtitleLanguageLabel,
  type SubtitleAlignItem,
  type SubtitleCue,
  type SubtitleLookupResponse,
  type SubtitleTimelineResponse,
  type SubtitleTranslateStreamItem,
  type SubtitleWordGloss,
} from "../shared/subtitle-contracts.js";
import type { LocalDictionaryHit, LocalDictionaryLookup } from "./local-dictionary.js";
import { filterSubtitleCues } from "./subtitle-filter.js";
import {
  isChineseSubtitleContext,
  normalizeChineseToSimplifiedLangCode,
  toSimplifiedChinese,
} from "./zh-simplified.js";

const execFileAsync = promisify(execFile);

const GOOGLE_TRANSLATE_ENDPOINT = "https://translate.googleapis.com/translate_a/single";
const BATCH_SEPARATOR = "\n§\n";
const SAFE_SECTION_PLACEHOLDER = "‹SEC›";
const REQUEST_TIMEOUT_MS = 9000;

const TIMESTAMP_RE =
  /^\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})/;
const INLINE_TS_RE = /<(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})>/;
const INLINE_TAG_RE = /<[^>]+>/g;
const SPACE_RE = /\s+/g;
const TRAILING_PAUSE_PUNCT_RE = /[.!?。！？,，;；:：…]$/;
const SPEAKER_PREFIX_RE = /^(?:>>|[—–-])+\s*/;

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/g;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g;
const CYRILLIC_RE = /[\u0400-\u04ff]/g;
const ARABIC_RE = /[\u0600-\u06ff\u0750-\u077f]/g;
const HEBREW_RE = /[\u0590-\u05ff]/g;
const THAI_RE = /[\u0e00-\u0e7f]/g;
const DEVANAGARI_RE = /[\u0900-\u097f]/g;
const NONLATIN_ANY_RE =
  /[\u0370-\u03ff\u0400-\u04ff\u0530-\u05ff\u0600-\u077f\u0900-\u0eff\u1000-\u10ff\u1200-\u137f\u1780-\u17ff\u3040-\u30ff\u3130-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const VI_DIACRITICS_RE =
  /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/g;

const NON_LATIN_LANG_KINDS: Record<string, string> = {
  zh: "pinyin",
  ja: "romaji",
  ko: "romanization",
  ru: "transliteration",
  uk: "transliteration",
  bg: "transliteration",
  be: "transliteration",
  sr: "transliteration",
  mk: "transliteration",
  kk: "transliteration",
  ky: "transliteration",
  mn: "transliteration",
  el: "transliteration",
  ar: "transliteration",
  fa: "transliteration",
  ur: "transliteration",
  he: "transliteration",
  th: "transliteration",
  lo: "transliteration",
  km: "transliteration",
  my: "transliteration",
  hi: "transliteration",
  bn: "transliteration",
  ta: "transliteration",
  te: "transliteration",
  ka: "transliteration",
  hy: "transliteration",
  am: "transliteration",
};

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function cleanCueLine(rawLine: string): string {
  return decodeBasicHtmlEntities(rawLine.replace(INLINE_TAG_RE, ""))
    .replace(SPACE_RE, " ")
    .trim();
}

function parseTimestamp(
  h: string | undefined,
  m: string,
  s: string,
  ms: string,
): number {
  const msVal = Number.parseInt(ms.padEnd(3, "0").slice(0, 3), 10);
  return (
    Number.parseInt(h ?? "0", 10) * 3600 +
    Number.parseInt(m, 10) * 60 +
    Number.parseInt(s, 10) +
    msVal / 1000
  );
}

function refineCueStartFromInlineTag(start: number, end: number, rawFirstLine: string): number {
  const m = rawFirstLine.match(INLINE_TS_RE);
  if (!m || m.index === undefined) return start;
  const firstInlineTs = parseTimestamp(m[1], m[2]!, m[3]!, m[4]!);
  if (!(firstInlineTs > start && firstInlineTs < end)) return start;

  const leadingText = cleanCueLine(rawFirstLine.slice(0, m.index));
  const maxAllowedStart = end - 0.25;
  if (!leadingText) {
    const adjusted = Math.max(start, firstInlineTs - 0.12);
    if (adjusted > start + 0.15 && adjusted < maxAllowedStart) {
      return adjusted;
    }
    return start;
  }

  // When the leading word ends with clause/sentence punctuation, the gap before the
  // next word is often an after-word pause rather than pre-speech silence.
  if (TRAILING_PAUSE_PUNCT_RE.test(leadingText)) return start;
  if (firstInlineTs - start < 0.85) return start;

  const spokenLead = leadingText.replace(SPEAKER_PREFIX_RE, "").trim();
  const maxLeadDur = Math.min(0.75, 0.22 + 0.045 * spokenLead.length);
  const adjusted = firstInlineTs - maxLeadDur - 0.12;
  if (adjusted > start + 0.25 && adjusted < maxAllowedStart) {
    return adjusted;
  }
  return start;
}

export function parseSubtitleCues(rawText: string): SubtitleCue[] {
  const normalized = rawText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  if (!normalized) return [];

  const blocks = normalized.split(/\n{2,}/);
  const rawCues: Array<{ start: number; end: number; lines: string[]; rawLines: string[] }> = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length === 0) continue;

    const firstUpper = lines[0]!.toUpperCase();
    if (
      firstUpper.startsWith("WEBVTT") ||
      firstUpper.startsWith("NOTE") ||
      firstUpper.startsWith("STYLE") ||
      firstUpper.startsWith("REGION") ||
      firstUpper.startsWith("KIND:") ||
      firstUpper.startsWith("LANGUAGE:")
    ) {
      continue;
    }

    let tsIdx = -1;
    let tsMatch: RegExpMatchArray | null = null;
    for (let i = 0; i < Math.min(2, lines.length); i += 1) {
      const m = lines[i]!.match(TIMESTAMP_RE);
      if (m) {
        tsIdx = i;
        tsMatch = m;
        break;
      }
    }
    if (!tsMatch) continue;

    const start = parseTimestamp(tsMatch[1], tsMatch[2]!, tsMatch[3]!, tsMatch[4]!);
    let end = parseTimestamp(tsMatch[5], tsMatch[6]!, tsMatch[7]!, tsMatch[8]!);
    if (end <= start) end = start + 0.05;

    const textLines: string[] = [];
    const keptRawLines: string[] = [];
    for (const rawLine of lines.slice(tsIdx + 1)) {
      const cleaned = cleanCueLine(rawLine);
      if (cleaned && textLines[textLines.length - 1] !== cleaned) {
        textLines.push(cleaned);
        keptRawLines.push(rawLine);
      }
    }
    if (textLines.length > 0) {
      rawCues.push({ start, end, lines: textLines, rawLines: keptRawLines });
    }
  }

  const deduped: SubtitleCue[] = [];
  let prevLastLine = "";
  let prevFullText = "";

  for (const item of rawCues) {
    const duration = item.end - item.start;
    const joined = item.lines.join(" ").trim();

    if (duration <= 0.06 && (joined === prevLastLine || joined === prevFullText)) {
      const last = deduped[deduped.length - 1];
      if (last && item.end > last.end) {
        last.end = Number(item.end.toFixed(3));
      }
      continue;
    }

    let effectiveLines = item.lines;
    let effectiveRawLines = item.rawLines;
    if (item.lines.length >= 2 && prevLastLine && item.lines[0] === prevLastLine) {
      effectiveLines = item.lines.slice(1);
      effectiveRawLines = item.rawLines.slice(1);
    }

    const text = effectiveLines.join(" ").trim();
    if (!text) continue;

    const refinedStart = effectiveRawLines[0]
      ? refineCueStartFromInlineTag(item.start, item.end, effectiveRawLines[0])
      : item.start;

    const prev = deduped[deduped.length - 1];
    if (prev && prev.text === text && refinedStart <= prev.end + 0.25) {
      prev.end = Number(Math.max(prev.end, item.end).toFixed(3));
    } else {
      deduped.push({
        id: `c${deduped.length}`,
        start: Number(refinedStart.toFixed(3)),
        end: Number(Math.max(item.end, refinedStart + 0.05).toFixed(3)),
        text,
      });
    }

    prevLastLine = item.lines[item.lines.length - 1] ?? "";
    prevFullText = joined;
  }

  return deduped;
}

export function detectScriptLanguage(text: string): string | null {
  if (!text) return null;
  const kana = text.match(KANA_RE)?.length ?? 0;
  const han = text.match(HAN_RE)?.length ?? 0;
  const hangul = text.match(HANGUL_RE)?.length ?? 0;
  const cyrillic = text.match(CYRILLIC_RE)?.length ?? 0;
  const thai = text.match(THAI_RE)?.length ?? 0;
  const arabic = text.match(ARABIC_RE)?.length ?? 0;
  const hebrew = text.match(HEBREW_RE)?.length ?? 0;
  const devanagari = text.match(DEVANAGARI_RE)?.length ?? 0;

  if (kana >= 2 && kana + han >= 3) return "ja";
  if (hangul >= 3 && hangul >= han) return "ko";
  if (han >= 2) return "zh";
  if (cyrillic >= 4) return "ru";
  if (thai >= 4) return "th";
  if (arabic >= 4) return "ar";
  if (hebrew >= 4) return "he";
  if (devanagari >= 4) return "hi";
  if ((text.match(VI_DIACRITICS_RE)?.length ?? 0) >= 3) return "vi";
  return null;
}

export function resolveTransliterationInfo(
  sourceLang: string | null | undefined,
  sampleText: string,
): { needsTransliteration: boolean; transliterationKind: string | null } {
  const base = getBaseLanguageCode(sourceLang);
  if (base in NON_LATIN_LANG_KINDS) {
    return { needsTransliteration: true, transliterationKind: NON_LATIN_LANG_KINDS[base]! };
  }
  if (NONLATIN_ANY_RE.test(sampleText)) {
    const detected = detectScriptLanguage(sampleText);
    if (detected && detected in NON_LATIN_LANG_KINDS) {
      return {
        needsTransliteration: true,
        transliterationKind: NON_LATIN_LANG_KINDS[detected]!,
      };
    }
    return { needsTransliteration: true, transliterationKind: "transliteration" };
  }
  return { needsTransliteration: false, transliterationKind: null };
}

export interface RawSubtitlePackGloss {
  source?: string;
  meaning?: string;
  match?: string | null;
  phrase?: string | null;
  pronunciation?: string | null;
  s?: string;
  m?: string;
  t?: string;
  h?: string | null;
  p?: string | null;
  r?: string | null;
}

export interface SubtitlePackJson {
  schema_version?: string;
  video_key?: string;
  source_relpath?: string;
  source_sha256?: string;
  source_language?: string;
  needs_transliteration?: boolean;
  transliteration_kind?: string | null;
  cues?: Array<{
    id?: string;
    start?: number;
    end?: number;
    text?: string;
    sourceTransliteration?: string | null;
  }>;
  translations?: Record<
    string,
    {
      provider?: string;
      generated_at?: string;
      cues?: string[];
      glosses?: Array<RawSubtitlePackGloss[] | null | undefined>;
    }
  >;
}

const LETTER_CHAR_RE = /\p{L}/u;
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

export function findExactSubstringInText(
  haystack: string | null | undefined,
  needle: string | null | undefined,
): string | null {
  if (!haystack || !needle) return null;
  const cleanedNeedle = needle.trim();
  if (!cleanedNeedle) return null;

  const lowerHaystack = haystack.toLowerCase();
  const lowerNeedle = cleanedNeedle.toLowerCase();
  const isCjk = CJK_CHAR_RE.test(cleanedNeedle);

  let start = 0;
  while (start < lowerHaystack.length) {
    const idx = lowerHaystack.indexOf(lowerNeedle, start);
    if (idx < 0) return null;
    const end = idx + lowerNeedle.length;
    if (isCjk) {
      return haystack.slice(idx, end);
    }
    const prevCh = idx > 0 ? haystack[idx - 1]! : "";
    const nextCh = end < haystack.length ? haystack[end]! : "";
    const leftOk = !prevCh || !LETTER_CHAR_RE.test(prevCh);
    const rightOk = !nextCh || !LETTER_CHAR_RE.test(nextCh);
    if (leftOk && rightOk) {
      return haystack.slice(idx, end);
    }
    start = idx + 1;
  }
  return null;
}

export function findBestTranslationSpan(
  meaning: string | null | undefined,
  cueTranslation: string | null | undefined,
): string | null {
  if (!meaning || !cueTranslation) return null;
  const exactFull = findExactSubstringInText(cueTranslation, meaning);
  if (exactFull) return exactFull;

  const candidates = meaning
    .split(/[;,/•()]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const candidate of candidates) {
    const matched = findExactSubstringInText(cueTranslation, candidate);
    if (matched) return matched;
  }
  return null;
}

export function normalizeGlossEntries(params: {
  rawGlosses: readonly RawSubtitlePackGloss[] | null | undefined;
  cueTranslation?: string | null;
  sourceLang: string;
  targetLang: string;
  localDict?: LocalDictionaryLookup | null;
}): SubtitleWordGloss[] {
  const { rawGlosses, cueTranslation, sourceLang, targetLang, localDict } = params;
  if (!Array.isArray(rawGlosses) || rawGlosses.length === 0) return [];

  const result: SubtitleWordGloss[] = [];
  const seen = new Set<string>();

  for (const item of rawGlosses) {
    if (!item || typeof item !== "object") continue;
    const source = String(item.source ?? item.s ?? "").trim();
    const meaning = String(item.meaning ?? item.m ?? item.t ?? "").trim();
    if (!source || !meaning) continue;

    const dedupeKey = source.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const rawMatch = typeof item.match === "string" ? item.match : typeof item.h === "string" ? item.h : "";
    const verifiedMatch =
      findExactSubstringInText(cueTranslation, rawMatch) ??
      findBestTranslationSpan(meaning, cueTranslation) ??
      undefined;

    const rawPhrase = typeof item.phrase === "string" ? item.phrase : typeof item.p === "string" ? item.p : "";
    const phrase =
      rawPhrase.trim() && rawPhrase.trim().toLowerCase() !== source.toLowerCase()
        ? rawPhrase.trim()
        : undefined;

    const rawPron =
      typeof item.pronunciation === "string"
        ? item.pronunciation
        : typeof item.r === "string"
          ? item.r
          : "";
    let pronunciation = rawPron.trim() || undefined;
    if (!pronunciation && localDict) {
      const hit = localDict.lookup(source, sourceLang, targetLang);
      if (hit?.pronunciation) {
        pronunciation = hit.pronunciation;
      }
    }

    result.push({
      source,
      meaning,
      ...(verifiedMatch ? { match: verifiedMatch } : {}),
      ...(phrase ? { phrase } : {}),
      ...(pronunciation ? { pronunciation } : {}),
    });
  }

  return result;
}

export function findGlossForToken(
  glosses: readonly SubtitleWordGloss[] | undefined,
  tokenText: string,
): SubtitleWordGloss | null {
  if (!glosses || glosses.length === 0) return null;
  const needle = tokenText.trim().toLowerCase();
  if (!needle) return null;

  for (const g of glosses) {
    if (g.source.trim().toLowerCase() === needle) return g;
  }
  for (const g of glosses) {
    if (g.phrase && findExactSubstringInText(g.phrase, tokenText)) return g;
  }
  for (const g of glosses) {
    if (g.source.length > needle.length && findExactSubstringInText(g.source, tokenText)) return g;
  }
  return null;
}

export async function readSubtitlePackFile(filePath: string): Promise<SubtitlePackJson | null> {
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as SubtitlePackJson;
    if (
      parsed &&
      parsed.schema_version === "onlydict.subtitle_pack.v1" &&
      Array.isArray(parsed.cues)
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildTimelineFromPack(params: {
  pack: SubtitlePackJson;
  videoKey: string;
  trackIndex: number;
  sourceLabel: string;
  targetLang: string;
  localDict?: LocalDictionaryLookup | null;
  durationSec?: number | null;
  audioType?: string | null;
}): SubtitleTimelineResponse {
  const { pack, videoKey, trackIndex, sourceLabel, targetLang, localDict, durationSec, audioType } =
    params;
  const rawSourceLanguage = pack.source_language?.trim() || "auto";
  const packSample = (pack.cues ?? [])
    .slice(0, 30)
    .map((c) => String(c.text ?? ""))
    .join("\n");
  const simplifySource = isChineseSubtitleContext(rawSourceLanguage, packSample);
  const sourceLanguage = simplifySource
    ? normalizeChineseToSimplifiedLangCode(rawSourceLanguage)
    : rawSourceLanguage;
  const translations = pack.translations ?? {};
  const availableTranslations = Object.keys(translations).filter(
    (k) => Array.isArray(translations[k]?.cues) && (translations[k]?.cues?.length ?? 0) > 0,
  );
  const normTarget = getBaseLanguageCode(targetLang);
  const simplifyTarget =
    normTarget === "zh" &&
    !["zh-hant", "zh-tw", "zh-hk", "zh-mo"].includes(
      targetLang.trim().replace(/_/g, "-").toLowerCase(),
    );
  const exactBucket = translations[targetLang] ?? translations[normTarget] ?? null;
  const exactTr = exactBucket?.cues ?? null;
  const exactGlosses = exactBucket?.glosses ?? null;
  const isSameLanguage =
    normTarget !== "auto" && normTarget === getBaseLanguageCode(sourceLanguage);
  const hasPretranslated =
    isSameLanguage || (Array.isArray(exactTr) && exactTr.length === (pack.cues?.length ?? 0));

  const rawCues: SubtitleCue[] = (pack.cues ?? []).map((cue, idx) => {
    const rawCueText = String(cue.text ?? "");
    const cueText = simplifySource ? toSimplifiedChinese(rawCueText) : rawCueText;
    const rawTrText = !isSameLanguage && exactTr ? exactTr[idx]?.trim() : undefined;
    const trText = rawTrText && simplifyTarget ? toSimplifiedChinese(rawTrText) : rawTrText;
    const rmText = cue.sourceTransliteration?.trim() || undefined;
    const rawCueGlosses = !isSameLanguage && Array.isArray(exactGlosses) ? exactGlosses[idx] : undefined;
    const glosses =
      rawCueGlosses && rawCueGlosses.length > 0
        ? normalizeGlossEntries({
            rawGlosses: simplifySource
              ? rawCueGlosses.map((g) => ({
                  ...g,
                  ...(g.source ? { source: toSimplifiedChinese(g.source) } : {}),
                  ...(g.s ? { s: toSimplifiedChinese(g.s) } : {}),
                  ...(g.phrase ? { phrase: toSimplifiedChinese(g.phrase) } : {}),
                  ...(g.p ? { p: toSimplifiedChinese(g.p) } : {}),
                }))
              : rawCueGlosses,
            cueTranslation: trText,
            sourceLang: sourceLanguage,
            targetLang,
            localDict,
          })
        : undefined;
    return {
      id: cue.id || `c${idx}`,
      start: Number(cue.start ?? 0),
      end: Number(cue.end ?? 0),
      text: cueText,
      ...(trText ? { translation: trText } : {}),
      ...(rmText ? { sourceTransliteration: rmText } : {}),
      ...(glosses && glosses.length > 0 ? { glosses } : {}),
    };
  });

  const isAsrSource = path
    .basename(pack.source_relpath ?? "")
    .toLowerCase()
    .startsWith("asr_");
  const cues = filterSubtitleCues(rawCues, {
    isAsrSource,
    durationSec,
    audioType,
  });

  const sourceBase = getBaseLanguageCode(sourceLanguage);
  const hasAnyNonLatinCue = cues.some((c) => NONLATIN_ANY_RE.test(c.text));
  const effectiveNeedsTransliteration =
    Boolean(pack.needs_transliteration) &&
    (sourceBase in NON_LATIN_LANG_KINDS || hasAnyNonLatinCue);
  const effectiveTransliterationKind = effectiveNeedsTransliteration
    ? (pack.transliteration_kind ?? NON_LATIN_LANG_KINDS[sourceBase] ?? "transliteration")
    : null;

  return {
    videoKey,
    trackIndex,
    sourceLanguage,
    sourceLabel: sourceLabel || getVideoSubtitleLanguageLabel(sourceLanguage),
    targetLanguage: targetLang,
    needsTransliteration: effectiveNeedsTransliteration,
    transliterationKind: effectiveTransliterationKind,
    availableTranslations,
    hasPretranslated,
    cues,
  };
}

function toGoogleLang(code: string | null | undefined): string {
  const base = getBaseLanguageCode(code);
  if (base === "auto") return "auto";
  const lower = (code ?? "").trim().toLowerCase();
  if (lower === "zh" || lower === "zh-hans" || lower === "zh-cn") return "zh-CN";
  if (lower === "zh-hant" || lower === "zh-tw" || lower === "zh-hk") return "zh-TW";
  return code?.trim() || base;
}

interface GoogleTranslateSentence {
  trans?: string;
  orig?: string;
  src_translit?: string;
}

interface GoogleTranslateResponse {
  sentences?: GoogleTranslateSentence[];
  src?: string;
}

let googleCooldownUntil = 0;
let llmCooldownUntil = 0;
let agyActiveCalls = 0;
const AGY_MAX_CONCURRENT = 2;
const AGY_MAX_QUEUE = 6;
const agyWaiters: Array<() => void> = [];
let cachedAgyBin: { value: string | null; checkedAt: number; envSig: string } | null = null;

async function withAgySlot<T>(fn: () => Promise<T>): Promise<T> {
  if (agyActiveCalls >= AGY_MAX_CONCURRENT) {
    if (agyWaiters.length >= AGY_MAX_QUEUE) {
      throw new Error("AGY_QUEUE_FULL");
    }
    await new Promise<void>((resolve) => agyWaiters.push(resolve));
  }
  agyActiveCalls += 1;
  try {
    return await fn();
  } finally {
    agyActiveCalls -= 1;
    const next = agyWaiters.shift();
    if (next) next();
  }
}

export function resolveAgyCliBin(): string | null {
  const flag = (process.env.LLM_AGY_FAILOVER ?? "1").trim().toLowerCase();
  if (flag === "0" || flag === "false" || flag === "off" || flag === "no") {
    return null;
  }
  const envSig = `${flag}\0${process.env.AGY_BIN ?? ""}`;
  const now = Date.now();
  if (cachedAgyBin && cachedAgyBin.envSig === envSig && now - cachedAgyBin.checkedAt < 30_000) {
    return cachedAgyBin.value;
  }
  const candidates = [
    process.env.AGY_BIN?.trim(),
    path.join(os.homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      cachedAgyBin = { value: candidate, checkedAt: now, envSig };
      return candidate;
    } catch {
      // Try next location
    }
  }
  cachedAgyBin = { value: null, checkedAt: now, envSig };
  return null;
}

function extractAgyEnvelopeText(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown> | null = null;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    for (const line of trimmed.split(/\r?\n/).reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        obj = JSON.parse(candidate) as Record<string, unknown>;
        break;
      } catch {
        // Keep scanning
      }
    }
  }
  if (!obj) return null;
  const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "";
  if (status && status !== "ok" && status !== "success") {
    return null;
  }
  const resp = typeof obj.response === "string" ? obj.response.trim() : "";
  return resp || null;
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  let cleaned = raw.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function runAgyPromptJson(
  prompt: string,
  timeoutSec: number,
): Promise<Record<string, unknown> | null> {
  const agyBin = resolveAgyCliBin();
  if (!agyBin) return null;
  const model =
    (process.env.SUBTITLE_AGY_MODEL || process.env.LLM_AGY_MODEL || "").trim() ||
    "gemini-4-hydrogen-low";
  return withAgySlot(async () => {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rub-agy-sub-"));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.ANTIGRAVITY_CLI_ALIAS;
      delete env.ANTIGRAVITY_AGENT;
      delete env.AGY_CONVERSATION_ID;
      const { stdout } = await execFileAsync(
        agyBin,
        [
          "--disable-slash-commands",
          "--sandbox",
          "--model",
          model,
          "--output-format",
          "json",
          "--print-timeout",
          `${timeoutSec}s`,
          `--print=${prompt}`,
        ],
        {
          cwd: tmpDir,
          env,
          timeout: (timeoutSec + 15) * 1000,
          maxBuffer: 4 * 1024 * 1024,
        },
      );
      const text = extractAgyEnvelopeText(stdout);
      if (!text) return null;
      return parseJsonObjectLoose(text);
    } catch {
      return null;
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

interface ContextualLookupResult {
  trans: string;
  translit: string | null;
  match: string | null;
  phrase: string | null;
}

async function fetchAgyLookupFallback(params: {
  text: string;
  context?: string;
  cueTranslation?: string;
  sourceLang: string;
  targetLang: string;
}): Promise<ContextualLookupResult | null> {
  const hasCueContext = Boolean(params.context?.trim() && params.cueTranslation?.trim());
  const prompt = hasCueContext
    ? [
        "You are a contextual subtitle dictionary.",
        'Explain the word or phrase "text" in targetLang strictly matching how it is translated inside "cueTranslation" for sentence "context".',
        'Include "m": exact verbatim substring from "cueTranslation" corresponding to "text" ("" if paraphrased/omitted).',
        'Include "p": short multi-word idiom/collocation in "context" containing "text" if applicable (else "").',
        'Include "r": phonetic reading ONLY for non-Latin input (Mandarin Pinyin with tone marks for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean; "" for Latin).',
        'Do NOT call any tools. Reply ONLY with valid JSON: {"t":"...","m":"...","p":"...","r":"..."} (no markdown fences, no extra text).',
        JSON.stringify({
          text: params.text,
          context: params.context,
          cueTranslation: params.cueTranslation,
          sourceLang: params.sourceLang,
          targetLang: params.targetLang,
        }),
      ].join("\n\n")
    : [
        "You are a concise bilingual dictionary.",
        'Translate the word or short phrase into targetLang concisely AND include phonetic reading "r" for non-Latin input (Mandarin Pinyin with tone marks for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean, Latin transliteration for Cyrillic/Thai/Arabic; "" for Latin).',
        'Do NOT call any tools. Reply ONLY with valid JSON: {"t":"...","r":"..."} (no markdown fences, no extra text).',
        JSON.stringify({
          text: params.text,
          sourceLang: params.sourceLang,
          targetLang: params.targetLang,
        }),
      ].join("\n\n");
  const parsed = await runAgyPromptJson(prompt, 35);
  if (!parsed || typeof parsed.t !== "string" || !parsed.t.trim()) return null;
  return {
    trans: parsed.t.trim(),
    translit: typeof parsed.r === "string" && parsed.r.trim() ? parsed.r.trim() : null,
    match: typeof parsed.m === "string" && parsed.m.trim() ? parsed.m.trim() : null,
    phrase: typeof parsed.p === "string" && parsed.p.trim() ? parsed.p.trim() : null,
  };
}

function buildCueAlignmentSystemPrompt(): string {
  return [
    "You align subtitle source words and idioms directly to their ALREADY-TRANSLATED targetLang subtitle.",
    'For each item {"id","s","t"} in "cues", extract concise contextual glosses for the meaningful words/idioms in "s" grounded strictly in "t".',
    "Rules:",
    '- "s": exact token in source sentence (e.g. "bursting", "gasp", "lungs", "生命").',
    '- "m": concise meaning in targetLang matching how it is used in "t".',
    '- "h": exact verbatim substring inside "t" that corresponds to this word/idiom ("" if paraphrased/dropped in "t").',
    '- "p": if the word is part of a multi-word idiom/collocation in "s" (e.g. "fill to bursting" -> "căng muốn vỡ"), set "p" to that short phrase and emit entries for each key word in the phrase pointing to the same "m", "h", "p".',
    '- "r": phonetic reading ONLY for non-Latin words (toned Mandarin Pinyin for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean); "" for Latin.',
    'Return ONLY valid JSON: {"alignments":[{"id":"...","g":[{"s":"...","m":"...","h":"...","p":"...","r":"..."}]}]} in the same order as "cues".',
  ].join("\n");
}

function parseAlignmentsResponse(
  parsed: Record<string, unknown> | null,
  items: readonly SubtitleAlignItem[],
): Map<string, RawSubtitlePackGloss[]> | null {
  if (!parsed) return null;
  const rawArr = Array.isArray(parsed.alignments)
    ? parsed.alignments
    : Array.isArray(parsed.items)
      ? parsed.items
      : null;
  if (!rawArr || rawArr.length === 0) return null;

  const byId = new Map<string, RawSubtitlePackGloss[]>();
  for (let i = 0; i < rawArr.length; i += 1) {
    const entry = rawArr[i];
    if (Array.isArray(entry) && i < items.length) {
      byId.set(items[i]!.cueId, entry as RawSubtitlePackGloss[]);
      continue;
    }
    if (entry && typeof entry === "object") {
      const obj = entry as { id?: unknown; cueId?: unknown; g?: unknown; glosses?: unknown };
      const id =
        typeof obj.id === "string"
          ? obj.id
          : typeof obj.cueId === "string"
            ? obj.cueId
            : items[i]?.cueId;
      const g = Array.isArray(obj.g)
        ? (obj.g as RawSubtitlePackGloss[])
        : Array.isArray(obj.glosses)
          ? (obj.glosses as RawSubtitlePackGloss[])
          : null;
      if (id && g) {
        byId.set(id, g);
      }
    }
  }
  return byId.size > 0 ? byId : null;
}

async function fetchAgyCueAlignmentBatch(params: {
  items: readonly SubtitleAlignItem[];
  sourceLang: string;
  targetLang: string;
}): Promise<Map<string, RawSubtitlePackGloss[]> | null> {
  if (params.items.length === 0) return null;
  const prompt = [
    buildCueAlignmentSystemPrompt(),
    "Do NOT call any tools. Reply ONLY with the single valid JSON object (no markdown fences, no commentary).",
    JSON.stringify({
      sourceLang: params.sourceLang,
      targetLang: params.targetLang,
      cues: params.items.map((item) => ({
        id: item.cueId,
        s: item.text,
        t: item.translation,
      })),
    }),
  ].join("\n\n");
  const parsed = await runAgyPromptJson(prompt, 55);
  return parseAlignmentsResponse(parsed, params.items);
}

async function fetchAgyBatchFallback(params: {
  lines: string[];
  sourceLang: string;
  targetLang: string;
  includeTransliteration: boolean;
  depth?: number;
}): Promise<{ t: string[]; r: Array<string | null> } | null> {
  if (params.lines.length === 0) return null;
  const spec = params.includeTransliteration
    ? 'Translate every line in "lines" into natural targetLang subtitles AND provide phonetic reading "r" for every non-Latin line (toned Mandarin Pinyin for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean, Latin transliteration for Cyrillic/Thai/Arabic; "" for Latin). Return ONLY JSON: {"t":["..."],"r":["..."]} with EXACTLY len(lines) elements in the same order.'
    : 'Translate every line in "lines" into natural targetLang subtitles. Return ONLY JSON: {"t":["..."]} with EXACTLY len(lines) elements in the same order.';
  const prompt = [
    spec,
    "Do NOT call any tools. Reply ONLY with the single valid JSON object (no markdown fences, no commentary).",
    JSON.stringify({
      sourceLang: params.sourceLang,
      targetLang: params.targetLang,
      count: params.lines.length,
      lines: params.lines,
    }),
  ].join("\n\n");
  const parsed = await runAgyPromptJson(prompt, 60);
  if (!parsed) return null;

  if (Array.isArray(parsed.t) && parsed.t.length === params.lines.length) {
    const rawR = Array.isArray(parsed.r) ? parsed.r : [];
    return {
      t: parsed.t.map((v, idx) => (typeof v === "string" && v.trim() ? v.trim() : params.lines[idx]!)),
      r: params.lines.map((_, idx) =>
        params.includeTransliteration && typeof rawR[idx] === "string" && rawR[idx].trim()
          ? rawR[idx].trim()
          : null,
      ),
    };
  }
  if (Array.isArray(parsed.items) && parsed.items.length === params.lines.length) {
    const items = parsed.items as Array<{ t?: unknown; r?: unknown }>;
    return {
      t: items.map((item, idx) =>
        typeof item?.t === "string" && item.t.trim() ? item.t.trim() : params.lines[idx]!,
      ),
      r: items.map((item) =>
        params.includeTransliteration && typeof item?.r === "string" && item.r.trim()
          ? item.r.trim()
          : null,
      ),
    };
  }
  if (params.lines.length > 1 && (params.depth ?? 0) < 1) {
    const mid = Math.floor(params.lines.length / 2);
    const nextDepth = (params.depth ?? 0) + 1;
    const left = await fetchAgyBatchFallback({
      ...params,
      lines: params.lines.slice(0, mid),
      depth: nextDepth,
    });
    const right = await fetchAgyBatchFallback({
      ...params,
      lines: params.lines.slice(mid),
      depth: nextDepth,
    });
    if (left && right) {
      return { t: [...left.t, ...right.t], r: [...left.r, ...right.r] };
    }
  }
  return null;
}

export function resetSubtitleFallbackCooldownsForTest(): void {
  googleCooldownUntil = 0;
  llmCooldownUntil = 0;
}

function combineAbortSignals(timeoutMs: number, external?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) {
      controller.abort();
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (external) {
        external.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

async function fetchGoogleTranslateOnce(
  text: string,
  sourceLang: string,
  targetLang: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<{ trans: string; translit: string; detectedSourceLang: string | null }> {
  if (externalSignal?.aborted) {
    throw new Error("ABORTED");
  }
  if (Date.now() < googleCooldownUntil) {
    throw new Error("GOOGLE_TRANSLATE_COOLDOWN");
  }
  const params = new URLSearchParams({
    client: "gtx",
    dj: "1",
    ie: "UTF-8",
    sl: toGoogleLang(sourceLang),
    tl: toGoogleLang(targetLang),
  });
  params.append("dt", "t");
  params.append("dt", "rm");

  const { signal, cleanup } = combineAbortSignals(timeoutMs, externalSignal);
  try {
    const response = await fetch(`${GOOGLE_TRANSLATE_ENDPOINT}?${params.toString()}`, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      },
      body: new URLSearchParams({ q: text }).toString(),
    });
    if (response.status === 429) {
      googleCooldownUntil = Date.now() + 5 * 60 * 1000;
    }
    if (!response.ok) {
      throw new Error(`GOOGLE_TRANSLATE_HTTP_${response.status}`);
    }
    const data = (await response.json()) as GoogleTranslateResponse;
    const sentences = data.sentences ?? [];
    const trans = sentences.map((s) => s.trans ?? "").join("").trim();
    const translit = sentences.map((s) => s.src_translit ?? "").join("").trim();
    return {
      trans,
      translit,
      detectedSourceLang: typeof data.src === "string" ? data.src : null,
    };
  } finally {
    cleanup();
  }
}

function resolveLlmConfig(): { apiKey: string; baseUrl: string; model: string } | null {
  const apiKey = (process.env.RUB_LLM_API_KEY || process.env.LLM_API_KEY || "").trim();
  const baseUrl = (process.env.RUB_LLM_BASE_URL || process.env.LLM_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
  const model = (
    process.env.RUB_LLM_MODEL ||
    process.env.SUBTITLE_LLM_MODEL ||
    process.env.LLM_MODEL ||
    ""
  ).trim();
  if (!apiKey || !baseUrl || !model) return null;
  return { apiKey, baseUrl, model };
}

async function fetchLlmLookupFallback(params: {
  text: string;
  context?: string;
  cueTranslation?: string;
  sourceLang: string;
  targetLang: string;
  timeoutMs?: number;
}): Promise<ContextualLookupResult | null> {
  if (Date.now() < llmCooldownUntil) return null;
  const cfg = resolveLlmConfig();
  if (!cfg) return null;

  const hasCueContext = Boolean(params.context?.trim() && params.cueTranslation?.trim());
  const systemPrompt = hasCueContext
    ? 'You are a contextual subtitle dictionary. Explain "text" concisely in targetLang strictly matching how it is translated inside "cueTranslation" for sentence "context". Include "m": the exact verbatim substring from "cueTranslation" matching "text" ("" if paraphrased/omitted), "p": short idiom/collocation in "context" if applicable (else ""), and "r": phonetic reading ONLY for non-Latin input (toned Mandarin Pinyin for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean; "" for Latin). Respond ONLY valid JSON: {"t":"...","m":"...","p":"...","r":"..."}.'
    : 'You are a bilingual dictionary. Translate the word or short phrase into targetLang concisely AND always include its phonetic reading "r" when the input uses non-Latin characters (Mandarin Pinyin with tone marks for Chinese e.g. {"t":"Vì sao","r":"Wèihé"}, Hepburn Romaji for Japanese, Revised Romanization for Korean, Latin transliteration for Cyrillic/Thai/Arabic; use "" for purely Latin text). Respond ONLY valid JSON: {"t":"...","r":"..."}.';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 8000);
  try {
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: JSON.stringify(
              hasCueContext
                ? {
                    text: params.text,
                    context: params.context,
                    cueTranslation: params.cueTranslation,
                    sourceLang: params.sourceLang,
                    targetLang: params.targetLang,
                  }
                : {
                    text: params.text,
                    sourceLang: params.sourceLang,
                    targetLang: params.targetLang,
                  },
            ),
          },
        ],
      }),
    });
    if (resp.status === 429 || resp.status >= 500) {
      llmCooldownUntil = Date.now() + 3 * 60 * 1000;
      return null;
    }
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) return null;
    const parsed = parseJsonObjectLoose(content);
    if (!parsed || typeof parsed.t !== "string" || !parsed.t.trim()) return null;
    return {
      trans: parsed.t.trim(),
      translit: typeof parsed.r === "string" && parsed.r.trim() ? parsed.r.trim() : null,
      match: typeof parsed.m === "string" && parsed.m.trim() ? parsed.m.trim() : null,
      phrase: typeof parsed.p === "string" && parsed.p.trim() ? parsed.p.trim() : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLlmCueAlignmentBatch(params: {
  items: readonly SubtitleAlignItem[];
  sourceLang: string;
  targetLang: string;
}): Promise<Map<string, RawSubtitlePackGloss[]> | null> {
  if (Date.now() < llmCooldownUntil) return null;
  const cfg = resolveLlmConfig();
  if (!cfg || params.items.length === 0) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: buildCueAlignmentSystemPrompt() },
          {
            role: "user",
            content: JSON.stringify({
              sourceLang: params.sourceLang,
              targetLang: params.targetLang,
              cues: params.items.map((item) => ({
                id: item.cueId,
                s: item.text,
                t: item.translation,
              })),
            }),
          },
        ],
      }),
    });
    if (resp.status === 429 || resp.status >= 500) {
      llmCooldownUntil = Date.now() + 3 * 60 * 1000;
      return null;
    }
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) return null;
    const parsed = parseJsonObjectLoose(content);
    return parseAlignmentsResponse(parsed, params.items);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLlmBatchFallback(params: {
  lines: string[];
  sourceLang: string;
  targetLang: string;
  includeTransliteration: boolean;
  depth?: number;
  signal?: AbortSignal;
}): Promise<{ t: string[]; r: Array<string | null> } | null> {
  if (params.signal?.aborted) return null;
  if (Date.now() < llmCooldownUntil) return null;
  const cfg = resolveLlmConfig();
  if (!cfg || params.lines.length === 0) return null;

  const { signal, cleanup } = combineAbortSignals(30000, params.signal);
  try {
    const systemContent = params.includeTransliteration
      ? 'Translate every line in "lines" into natural targetLang subtitles AND provide phonetic reading "r" for every non-Latin line (toned Mandarin Pinyin for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean, Latin transliteration for Cyrillic/Thai/Arabic; "" for Latin). Return ONLY JSON: {"items":[{"t":"...","r":"..."}]} with EXACTLY len(lines) items in the same order.'
      : 'Translate every line in "lines" into natural targetLang subtitles. Return ONLY JSON: {"items":[{"t":"..."}]} with EXACTLY len(lines) items in the same order.';

    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemContent },
          {
            role: "user",
            content: JSON.stringify({
              sourceLang: params.sourceLang,
              targetLang: params.targetLang,
              count: params.lines.length,
              lines: params.lines,
            }),
          },
        ],
      }),
    });
    if (resp.status === 429 || resp.status >= 500) {
      llmCooldownUntil = Date.now() + 3 * 60 * 1000;
      return null;
    }
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim();
    if (!content) return null;
    const parsed = parseJsonObjectLoose(content);
    const items = Array.isArray(parsed?.items)
      ? (parsed.items as Array<{ t?: unknown; r?: unknown }>)
      : null;
    if (items && items.length === params.lines.length) {
      const t = items.map((item, idx) =>
        typeof item?.t === "string" && item.t.trim() ? item.t.trim() : params.lines[idx]!,
      );
      const r = items.map((item) =>
        params.includeTransliteration && typeof item?.r === "string" && item.r.trim()
          ? item.r.trim()
          : null,
      );
      return { t, r };
    }
    if (Array.isArray(parsed?.t) && parsed.t.length === params.lines.length) {
      const rawR = Array.isArray(parsed.r) ? parsed.r : [];
      return {
        t: parsed.t.map((v, idx) => (typeof v === "string" && v.trim() ? v.trim() : params.lines[idx]!)),
        r: params.lines.map((_, idx) =>
          params.includeTransliteration && typeof rawR[idx] === "string" && rawR[idx].trim()
            ? rawR[idx].trim()
            : null,
        ),
      };
    }
    if (params.lines.length > 1 && (params.depth ?? 0) < 1 && !params.signal?.aborted) {
      const mid = Math.floor(params.lines.length / 2);
      const nextDepth = (params.depth ?? 0) + 1;
      const [left, right] = await Promise.all([
        fetchLlmBatchFallback({
          ...params,
          lines: params.lines.slice(0, mid),
          depth: nextDepth,
        }),
        fetchLlmBatchFallback({
          ...params,
          lines: params.lines.slice(mid),
          depth: nextDepth,
        }),
      ]);
      if (left && right) {
        return { t: [...left.t, ...right.t], r: [...left.r, ...right.r] };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}

interface LlmStreamItemInput {
  pos: number;
  text: string;
  needTransliteration: boolean;
}

function parseNdjsonItemLine(
  rawLine: string,
  maxCount: number,
): { pos: number; t: string; r: string | null } | null {
  let cleaned = rawLine.trim();
  if (!cleaned || cleaned.startsWith("```") || cleaned === "[" || cleaned === "]" || cleaned === "{" || cleaned === "}") {
    return null;
  }
  if (cleaned.endsWith(",")) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  const obj = parseJsonObjectLoose(cleaned);
  if (!obj) return null;

  const rawPos = obj.i ?? obj.index ?? obj.id;
  const pos =
    typeof rawPos === "number"
      ? rawPos
      : typeof rawPos === "string" && /^\d+$/.test(rawPos.trim())
        ? Number.parseInt(rawPos.trim(), 10)
        : -1;
  if (!Number.isInteger(pos) || pos < 0 || pos >= maxCount) return null;

  const t = typeof obj.t === "string" ? obj.t.trim() : "";
  if (!t) return null;
  const r = typeof obj.r === "string" && obj.r.trim() ? obj.r.trim() : null;
  return { pos, t, r };
}

function salvageBatchJsonItems(
  fullContent: string,
  maxCount: number,
  emit: (pos: number, t: string, r: string | null) => void,
): void {
  for (const line of fullContent.split(/\r?\n/)) {
    const parsed = parseNdjsonItemLine(line, maxCount);
    if (parsed) {
      emit(parsed.pos, parsed.t, parsed.r);
    }
  }
  const obj = parseJsonObjectLoose(fullContent);
  if (!obj) return;
  if (Array.isArray(obj.items)) {
    const items = obj.items as Array<{ i?: unknown; index?: unknown; t?: unknown; r?: unknown }>;
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx];
      if (!item || typeof item !== "object") continue;
      const rawPos = item.i ?? item.index;
      const pos =
        typeof rawPos === "number" && Number.isInteger(rawPos) && rawPos >= 0 && rawPos < maxCount
          ? rawPos
          : items.length === maxCount
            ? idx
            : -1;
      if (pos < 0) continue;
      const t = typeof item.t === "string" ? item.t.trim() : "";
      if (!t) continue;
      const r = typeof item.r === "string" && item.r.trim() ? item.r.trim() : null;
      emit(pos, t, r);
    }
  } else if (Array.isArray(obj.t) && obj.t.length === maxCount) {
    const rawR = Array.isArray(obj.r) ? obj.r : [];
    for (let idx = 0; idx < obj.t.length; idx += 1) {
      const tVal = obj.t[idx];
      if (typeof tVal !== "string" || !tVal.trim()) continue;
      const rVal = typeof rawR[idx] === "string" && rawR[idx].trim() ? rawR[idx].trim() : null;
      emit(idx, tVal.trim(), rVal);
    }
  }
}

async function fetchLlmStreamLines(params: {
  items: readonly LlmStreamItemInput[];
  sourceLang: string;
  targetLang: string;
  signal?: AbortSignal;
  onLine: (pos: number, t: string, r: string | null) => void;
}): Promise<number> {
  if (params.signal?.aborted) return 0;
  if (Date.now() < llmCooldownUntil) return 0;
  const cfg = resolveLlmConfig();
  if (!cfg || params.items.length === 0) return 0;

  const anyNeedTranslit = params.items.some((it) => it.needTransliteration);
  const systemContent = anyNeedTranslit
    ? [
        'Translate every subtitle item in "items" into natural targetLang subtitles in order.',
        'Include "r" ONLY for items with "r":true (toned Mandarin Pinyin for Chinese, Hepburn Romaji for Japanese, Revised Romanization for Korean, Latin transliteration for Cyrillic/Thai/Arabic; omit "r" when not requested or Latin).',
        "Reply ONLY as NDJSON: exactly one compact JSON object per line, no markdown fences, no wrapper object/array, no extra commentary.",
        'Example line: {"i":0,"t":"...","r":"..."}',
      ].join("\n")
    : [
        'Translate every subtitle item in "items" into natural targetLang subtitles in order.',
        "Reply ONLY as NDJSON: exactly one compact JSON object per line, no markdown fences, no wrapper object/array, no extra commentary.",
        'Example line: {"i":0,"t":"..."}',
      ].join("\n");

  const payloadItems = params.items.map((it) =>
    it.needTransliteration ? { i: it.pos, s: it.text, r: true } : { i: it.pos, s: it.text },
  );

  const seenPos = new Set<number>();
  const emitOnce = (pos: number, t: string, r: string | null) => {
    if (seenPos.has(pos)) return;
    seenPos.add(pos);
    params.onLine(pos, t, r);
  };

  const { signal, cleanup } = combineAbortSignals(35000, params.signal);
  try {
    const resp = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        stream: true,
        messages: [
          { role: "system", content: systemContent },
          {
            role: "user",
            content: JSON.stringify({
              sourceLang: params.sourceLang,
              targetLang: params.targetLang,
              count: payloadItems.length,
              items: payloadItems,
            }),
          },
        ],
      }),
    });

    if (resp.status === 429 || resp.status >= 500) {
      llmCooldownUntil = Date.now() + 3 * 60 * 1000;
      return 0;
    }
    if (!resp.ok) return 0;

    const contentType = String(resp.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream") || !resp.body) {
      const json = (await resp.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: string } }>;
      } | null;
      const content = json?.choices?.[0]?.message?.content?.trim();
      if (content) {
        salvageBatchJsonItems(content, params.items.length, emitOnce);
      }
      return seenPos.size;
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let sseBuffer = "";
    let contentLineBuf = "";
    let fullContent = "";

    const flushCompletedContentLines = () => {
      let nl = contentLineBuf.indexOf("\n");
      while (nl >= 0) {
        const line = contentLineBuf.slice(0, nl);
        contentLineBuf = contentLineBuf.slice(nl + 1);
        const parsed = parseNdjsonItemLine(line, params.items.length);
        if (parsed) {
          emitOnce(parsed.pos, parsed.t, parsed.r);
        }
        nl = contentLineBuf.indexOf("\n");
      }
    };

    const processSseLine = (rawSseLine: string) => {
      const trimmed = rawSseLine.trim();
      if (!trimmed || !trimmed.startsWith("data:")) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;
      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{
            delta?: { content?: string | null };
            message?: { content?: string | null };
          }>;
        };
        const delta =
          chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? "";
        if (typeof delta === "string" && delta.length > 0) {
          fullContent += delta;
          contentLineBuf += delta;
          flushCompletedContentLines();
        }
      } catch {
        // Ignore partial/keepalive SSE frames
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let nl = sseBuffer.indexOf("\n");
        while (nl >= 0) {
          const line = sseBuffer.slice(0, nl);
          sseBuffer = sseBuffer.slice(nl + 1);
          processSseLine(line);
          nl = sseBuffer.indexOf("\n");
        }
      }
      sseBuffer += decoder.decode();
      if (sseBuffer.trim()) {
        for (const rem of sseBuffer.split(/\r?\n/)) {
          processSseLine(rem);
        }
      }
      if (contentLineBuf.trim()) {
        const parsed = parseNdjsonItemLine(contentLineBuf, params.items.length);
        if (parsed) {
          emitOnce(parsed.pos, parsed.t, parsed.r);
        }
      }
      if (seenPos.size < params.items.length && fullContent.trim()) {
        salvageBatchJsonItems(fullContent, params.items.length, emitOnce);
      }
    } finally {
      reader.releaseLock();
    }

    return seenPos.size;
  } catch {
    return seenPos.size;
  } finally {
    cleanup();
  }
}

function splitAligned(raw: string, expectedLen: number): string[] | null {
  if (!raw) return null;
  const parts = raw
    .split("§")
    .map((part) => part.trim().replaceAll(SAFE_SECTION_PLACEHOLDER, "§"));
  return parts.length === expectedLen ? parts : null;
}

export interface SubtitleTranslationCacheAdapter {
  get(key: string): string | null;
  getMany?(keys: readonly string[]): Map<string, string>;
  set(key: string, payloadJson: string): void;
}

function makeLineCacheKey(
  kind: "line" | "lookup" | "align" | "lookup_ctx",
  text: string,
  sourceLang: string,
  targetLang: string,
): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${kind}\0${sourceLang}\0${targetLang}\0${text}`)
    .digest("hex")
    .slice(0, 32);
  return `${kind}:${digest}`;
}

export function makeCueAlignCacheKey(
  cueText: string,
  cueTranslation: string,
  sourceLang: string,
  targetLang: string,
): string {
  return makeLineCacheKey("align", `${cueText.trim()}\0${cueTranslation.trim()}`, sourceLang, targetLang);
}

function makeContextualLookupCacheKey(
  text: string,
  context: string,
  cueTranslation: string,
  sourceLang: string,
  targetLang: string,
): string {
  return makeLineCacheKey(
    "lookup_ctx",
    `${text.trim().toLowerCase()}\0${context.trim()}\0${cueTranslation.trim()}`,
    sourceLang,
    targetLang,
  );
}

export function hydrateTimelineGlossesFromCache(params: {
  timeline: SubtitleTimelineResponse;
  cache?: SubtitleTranslationCacheAdapter;
  localDict?: LocalDictionaryLookup | null;
}): SubtitleTimelineResponse {
  const { timeline, cache, localDict } = params;
  if (!cache || timeline.cues.length === 0) return timeline;

  const sourceLang = timeline.sourceLanguage || "auto";
  const targetLang = timeline.targetLanguage;
  const isSameLanguage =
    getBaseLanguageCode(targetLang) !== "auto" &&
    getBaseLanguageCode(targetLang) === getBaseLanguageCode(sourceLang);
  const simplifyTarget =
    getBaseLanguageCode(targetLang) === "zh" &&
    !["zh-hant", "zh-tw", "zh-hk", "zh-mo"].includes(
      targetLang.trim().replace(/_/g, "-").toLowerCase(),
    );

  // Batch-load cached translation lines first (1 query instead of N per-cue queries).
  const lineKeysNeeded: string[] = [];
  if (!isSameLanguage) {
    for (const cue of timeline.cues) {
      const trimmedText = cue.text.trim();
      if (!trimmedText) continue;
      const tr = cue.translation?.trim();
      const rm = cue.sourceTransliteration?.trim();
      if (!tr || (timeline.needsTransliteration && !rm)) {
        lineKeysNeeded.push(makeLineCacheKey("line", trimmedText, sourceLang, targetLang));
      }
    }
  }
  const lineCacheMap =
    lineKeysNeeded.length > 0 && cache.getMany ? cache.getMany(lineKeysNeeded) : null;

  const preHydrated = timeline.cues.map((cue) => {
    const trimmedText = cue.text.trim();
    if (!trimmedText) return { cue, tr: undefined as string | undefined, rm: undefined as string | undefined, changed: false };

    let tr = cue.translation?.trim() || undefined;
    let rm = cue.sourceTransliteration?.trim() || undefined;
    let cueChanged = false;

    if (!isSameLanguage && (!tr || (timeline.needsTransliteration && !rm))) {
      const lineKey = makeLineCacheKey("line", trimmedText, sourceLang, targetLang);
      const cachedLine = lineCacheMap ? (lineCacheMap.get(lineKey) ?? null) : cache.get(lineKey);
      if (cachedLine) {
        try {
          const parsed = JSON.parse(cachedLine) as { t?: string; r?: string | null };
          if (!tr && typeof parsed.t === "string" && parsed.t.trim()) {
            tr = simplifyTarget ? toSimplifiedChinese(parsed.t.trim()) : parsed.t.trim();
            cueChanged = true;
          }
          if (!rm && typeof parsed.r === "string" && parsed.r.trim()) {
            rm = parsed.r.trim();
            cueChanged = true;
          }
        } catch {
          // Ignore corrupted cache entry
        }
      }
    }
    return { cue, tr, rm, changed: cueChanged };
  });

  // Batch-load cached Direction B word-to-subtitle glosses in 1 query.
  const alignKeysNeeded: string[] = [];
  for (const item of preHydrated) {
    const trimmedText = item.cue.text.trim();
    if (!trimmedText || !item.tr) continue;
    if (!item.cue.glosses || item.cue.glosses.length === 0) {
      alignKeysNeeded.push(makeCueAlignCacheKey(trimmedText, item.tr, sourceLang, targetLang));
    }
  }
  const alignCacheMap =
    alignKeysNeeded.length > 0 && cache.getMany ? cache.getMany(alignKeysNeeded) : null;

  let changed = false;
  const nextCues = preHydrated.map(({ cue, tr, rm, changed: lineChanged }) => {
    const trimmedText = cue.text.trim();
    if (!trimmedText) return cue;

    let cueChanged = lineChanged;
    let glosses = cue.glosses;
    if ((!glosses || glosses.length === 0) && tr) {
      const alignKey = makeCueAlignCacheKey(trimmedText, tr, sourceLang, targetLang);
      const alignRaw = alignCacheMap ? (alignCacheMap.get(alignKey) ?? null) : cache.get(alignKey);
      if (alignRaw) {
        try {
          const parsed = JSON.parse(alignRaw) as { glosses?: RawSubtitlePackGloss[] };
          const normalized = normalizeGlossEntries({
            rawGlosses: parsed.glosses,
            cueTranslation: tr,
            sourceLang,
            targetLang,
            localDict,
          });
          if (normalized.length > 0) {
            glosses = normalized;
            cueChanged = true;
          }
        } catch {
          // Ignore corrupted cache entry
        }
      }
    }

    if (!cueChanged) return cue;
    changed = true;
    return {
      ...cue,
      ...(tr ? { translation: tr } : {}),
      ...(rm ? { sourceTransliteration: rm } : {}),
      ...(glosses && glosses.length > 0 ? { glosses } : {}),
    };
  });

  const isFullTimeline = timeline.chunkOffset === undefined && timeline.hasMore !== true;
  const allTranslatedNow =
    isFullTimeline &&
    !timeline.hasPretranslated &&
    (isSameLanguage ||
      nextCues.every((cue) => !cue.text.trim() || Boolean(cue.translation?.trim())));

  if (!changed && !allTranslatedNow) return timeline;
  return {
    ...timeline,
    ...(allTranslatedNow ? { hasPretranslated: true } : {}),
    cues: nextCues,
  };
}

const inFlightAlignByKey = new Map<string, Promise<SubtitleWordGloss[]>>();

export async function alignSubtitleCuesBatch(params: {
  items: readonly SubtitleAlignItem[];
  sourceLang: string;
  targetLang: string;
  cache?: SubtitleTranslationCacheAdapter;
  localDict?: LocalDictionaryLookup | null;
}): Promise<Array<{ cueId: string; glosses: SubtitleWordGloss[]; provider: string }>> {
  const { sourceLang, targetLang, cache, localDict } = params;
  const simplifySource = isChineseSubtitleContext(
    sourceLang,
    params.items.slice(0, 6).map((i) => i.text).join("\n"),
  );
  const items = simplifySource
    ? params.items.map((item) => ({ ...item, text: toSimplifiedChinese(item.text) }))
    : params.items;
  const results = new Array<{ cueId: string; glosses: SubtitleWordGloss[]; provider: string }>(
    items.length,
  );
  const uncachedPositions: number[] = [];
  const waitingPositions: Array<{ pos: number; promise: Promise<SubtitleWordGloss[]> }> = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const key = makeCueAlignCacheKey(item.text, item.translation, sourceLang, targetLang);
    const cachedRaw = cache?.get(key);
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw) as { glosses?: RawSubtitlePackGloss[] };
        const glosses = normalizeGlossEntries({
          rawGlosses: parsed.glosses,
          cueTranslation: item.translation,
          sourceLang,
          targetLang,
          localDict,
        });
        if (glosses.length > 0) {
          results[i] = { cueId: item.cueId, glosses, provider: "cache" };
          continue;
        }
      } catch {
        // Ignore corrupted cache entry
      }
    }
    const existingFlight = inFlightAlignByKey.get(key);
    if (existingFlight) {
      waitingPositions.push({ pos: i, promise: existingFlight });
    } else {
      uncachedPositions.push(i);
    }
  }

  if (uncachedPositions.length > 0) {
    const uncachedItems = uncachedPositions.map((pos) => items[pos]!);
    const resolvers = new Map<string, (glosses: SubtitleWordGloss[]) => void>();
    for (const item of uncachedItems) {
      const key = makeCueAlignCacheKey(item.text, item.translation, sourceLang, targetLang);
      const promise = new Promise<SubtitleWordGloss[]>((resolve) => {
        resolvers.set(key, resolve);
      });
      inFlightAlignByKey.set(key, promise);
    }

    try {
      let provider = "subtitle_align_llm";
      let alignedMap = await fetchLlmCueAlignmentBatch({
        items: uncachedItems,
        sourceLang,
        targetLang,
      });
      if (!alignedMap) {
        provider = "subtitle_align_agy";
        alignedMap = await fetchAgyCueAlignmentBatch({
          items: uncachedItems,
          sourceLang,
          targetLang,
        });
      }

      for (const pos of uncachedPositions) {
        const item = items[pos]!;
        const key = makeCueAlignCacheKey(item.text, item.translation, sourceLang, targetLang);
        const rawGlosses = alignedMap?.get(item.cueId) ?? [];
        const normalized = normalizeGlossEntries({
          rawGlosses,
          cueTranslation: item.translation,
          sourceLang,
          targetLang,
          localDict,
        });
        if (normalized.length > 0) {
          cache?.set(key, JSON.stringify({ glosses: normalized, provider }));
        }
        results[pos] = {
          cueId: item.cueId,
          glosses: normalized,
          provider: normalized.length > 0 ? provider : "unavailable",
        };
        resolvers.get(key)?.(normalized);
        inFlightAlignByKey.delete(key);
      }
    } catch {
      for (const pos of uncachedPositions) {
        const item = items[pos]!;
        const key = makeCueAlignCacheKey(item.text, item.translation, sourceLang, targetLang);
        results[pos] = { cueId: item.cueId, glosses: [], provider: "unavailable" };
        resolvers.get(key)?.([]);
        inFlightAlignByKey.delete(key);
      }
    }
  }

  for (const waiting of waitingPositions) {
    const glosses = await waiting.promise;
    const item = items[waiting.pos]!;
    results[waiting.pos] = {
      cueId: item.cueId,
      glosses,
      provider: glosses.length > 0 ? "cache" : "unavailable",
    };
  }

  return results;
}

export async function translateLinesBatch(params: {
  lines: string[];
  sourceLang: string;
  targetLang: string;
  includeTransliteration: boolean;
  cache?: SubtitleTranslationCacheAdapter;
}): Promise<{ translations: string[]; transliterations: Array<string | null> }> {
  const { sourceLang, targetLang, includeTransliteration, cache } = params;
  const simplifySource = isChineseSubtitleContext(sourceLang, params.lines.slice(0, 10).join("\n"));
  const simplifyTarget =
    getBaseLanguageCode(targetLang) === "zh" &&
    !["zh-hant", "zh-tw", "zh-hk", "zh-mo"].includes(
      targetLang.trim().replace(/_/g, "-").toLowerCase(),
    );
  const lines = simplifySource ? params.lines.map((l) => toSimplifiedChinese(l)) : params.lines;
  const translations = new Array<string>(lines.length).fill("");
  const transliterations = new Array<string | null>(lines.length).fill(null);

  const missingIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const cacheKey = makeLineCacheKey("line", line, sourceLang, targetLang);
    const cachedRaw = cache?.get(cacheKey);
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw) as { t?: string; r?: string | null };
        if (typeof parsed.t === "string" && parsed.t) {
          translations[i] = parsed.t;
          transliterations[i] = parsed.r ?? null;
          if (!includeTransliteration || parsed.r) {
            continue;
          }
        }
      } catch {
        // Ignore corrupted cache entry
      }
    }
    missingIndices.push(i);
  }

  if (missingIndices.length === 0) {
    return { translations, transliterations };
  }

  const runSubBatch = async (
    indices: number[],
  ): Promise<{ t: string[]; r: Array<string | null> }> => {
    if (indices.length === 0) return { t: [], r: [] };
    if (indices.length === 1) {
      const idx = indices[0]!;
      const res = await fetchGoogleTranslateOnce(lines[idx]!, sourceLang, targetLang);
      return {
        t: [res.trans || lines[idx]!],
        r: [res.translit || null],
      };
    }

    const sanitized = indices.map((idx) =>
      lines[idx]!.replaceAll("§", SAFE_SECTION_PLACEHOLDER),
    );
    const res = await fetchGoogleTranslateOnce(
      sanitized.join(BATCH_SEPARATOR),
      sourceLang,
      targetLang,
    );
    const tParts = splitAligned(res.trans, indices.length);
    const rParts = includeTransliteration
      ? res.translit
        ? splitAligned(res.translit, indices.length)?.map((s) => s || null) ?? null
        : new Array<string | null>(indices.length).fill(null)
      : new Array<string | null>(indices.length).fill(null);

    if (tParts && rParts) {
      return { t: tParts, r: rParts };
    }

    const mid = Math.floor(indices.length / 2);
    const left = await runSubBatch(indices.slice(0, mid));
    const right = await runSubBatch(indices.slice(mid));
    return { t: [...left.t, ...right.t], r: [...left.r, ...right.r] };
  };

  let fetched: { t: string[]; r: Array<string | null> };
  try {
    fetched = await runSubBatch(missingIndices);
  } catch (err) {
    const missingLines = missingIndices.map((idx) => lines[idx]!);
    const llmFallback = await fetchLlmBatchFallback({
      lines: missingLines,
      sourceLang,
      targetLang,
      includeTransliteration,
    });
    if (llmFallback) {
      fetched = llmFallback;
    } else {
      const agyFallback = await fetchAgyBatchFallback({
        lines: missingLines,
        sourceLang,
        targetLang,
        includeTransliteration,
      });
      if (!agyFallback) throw err;
      fetched = agyFallback;
    }
  }
  for (let pos = 0; pos < missingIndices.length; pos += 1) {
    const idx = missingIndices[pos]!;
    const rawTVal = fetched.t[pos] ?? lines[idx]!;
    const tVal = simplifyTarget ? toSimplifiedChinese(rawTVal) : rawTVal;
    const rVal = fetched.r[pos] ?? transliterations[idx] ?? null;
    translations[idx] = tVal;
    transliterations[idx] = rVal;
    if (cache) {
      cache.set(
        makeLineCacheKey("line", lines[idx]!, sourceLang, targetLang),
        JSON.stringify({ t: tVal, r: rVal }),
      );
    }
  }

  return { translations, transliterations };
}

export interface TranslateStreamEmission {
  index: number;
  translation: string;
  transliteration: string | null;
  cached: boolean;
}

const GOOGLE_STREAM_SUBCHUNK_SIZE = 6;
const GOOGLE_STREAM_CONCURRENCY = 2;

export async function translateLinesStream(params: {
  items: readonly SubtitleTranslateStreamItem[];
  sourceLang: string;
  targetLang: string;
  includeTransliteration: boolean;
  cache?: SubtitleTranslationCacheAdapter;
  signal?: AbortSignal;
  onItem: (event: TranslateStreamEmission) => void;
}): Promise<{ emittedCount: number; failedCount: number }> {
  const { sourceLang, targetLang, includeTransliteration, cache, signal, onItem } = params;
  if (params.items.length === 0 || signal?.aborted) {
    return { emittedCount: 0, failedCount: 0 };
  }

  const simplifySource = isChineseSubtitleContext(
    sourceLang,
    params.items
      .slice(0, 10)
      .map((i) => i.text)
      .join("\n"),
  );
  const simplifyTarget =
    getBaseLanguageCode(targetLang) === "zh" &&
    !["zh-hant", "zh-tw", "zh-hk", "zh-mo"].includes(
      targetLang.trim().replace(/_/g, "-").toLowerCase(),
    );

  const normalizedItems = params.items.map((item) => {
    const text = (simplifySource ? toSimplifiedChinese(item.text) : item.text).trim();
    const requestedTranslit = item.needTransliteration ?? includeTransliteration;
    return {
      index: item.index,
      text,
      needTranslit: Boolean(requestedTranslit) && NONLATIN_ANY_RE.test(text),
    };
  });

  // 1. Batch-check SQLite cache first and flush cached lines immediately (0ms)
  const lineKeys = normalizedItems.map((it) =>
    makeLineCacheKey("line", it.text, sourceLang, targetLang),
  );
  const cachedMap = cache?.getMany ? cache.getMany(lineKeys) : null;

  interface UniqueWorkItem {
    text: string;
    cacheKey: string;
    needTranslit: boolean;
    existingR: string | null;
    targets: Array<{ index: number; needTranslit: boolean }>;
  }

  const uniqueItems: UniqueWorkItem[] = [];
  const uniqueByText = new Map<string, UniqueWorkItem>();
  let emittedCount = 0;

  for (let pos = 0; pos < normalizedItems.length; pos += 1) {
    if (signal?.aborted) break;
    const item = normalizedItems[pos]!;
    if (!item.text) continue;
    const cacheKey = lineKeys[pos]!;
    const cachedRaw = cachedMap ? (cachedMap.get(cacheKey) ?? null) : (cache?.get(cacheKey) ?? null);
    let existingR: string | null = null;
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw) as { t?: string; r?: string | null };
        existingR = typeof parsed.r === "string" && parsed.r.trim() ? parsed.r.trim() : null;
        if (typeof parsed.t === "string" && parsed.t.trim()) {
          if (!item.needTranslit || existingR) {
            const tVal = simplifyTarget ? toSimplifiedChinese(parsed.t.trim()) : parsed.t.trim();
            onItem({
              index: item.index,
              translation: tVal,
              transliteration: existingR,
              cached: true,
            });
            emittedCount += 1;
            continue;
          }
        }
      } catch {
        // Ignore corrupted cache entry
      }
    }

    const existingUnique = uniqueByText.get(item.text);
    if (existingUnique) {
      existingUnique.needTranslit = existingUnique.needTranslit || item.needTranslit;
      if (!existingUnique.existingR && existingR) existingUnique.existingR = existingR;
      existingUnique.targets.push({ index: item.index, needTranslit: item.needTranslit });
    } else {
      const work: UniqueWorkItem = {
        text: item.text,
        cacheKey,
        needTranslit: item.needTranslit,
        existingR,
        targets: [{ index: item.index, needTranslit: item.needTranslit }],
      };
      uniqueByText.set(item.text, work);
      uniqueItems.push(work);
    }
  }

  if (uniqueItems.length === 0 || signal?.aborted) {
    return { emittedCount, failedCount: 0 };
  }

  const emittedUnique = new Set<number>();
  const emitUnique = (uIdx: number, rawT: string, rawR: string | null) => {
    if (emittedUnique.has(uIdx)) return;
    const work = uniqueItems[uIdx];
    if (!work) return;
    const cleanedT = rawT.trim();
    if (!cleanedT) return;
    emittedUnique.add(uIdx);

    const tVal = simplifyTarget ? toSimplifiedChinese(cleanedT) : cleanedT;
    const rVal = rawR?.trim() || work.existingR || null;
    if (cache) {
      cache.set(work.cacheKey, JSON.stringify({ t: tVal, r: rVal }));
    }
    for (const target of work.targets) {
      if (signal?.aborted) break;
      onItem({
        index: target.index,
        translation: tVal,
        transliteration: rVal,
        cached: false,
      });
      emittedCount += 1;
    }
  };

  // 2. Tier 1: Fast Google Translate sub-chunks (6 lines each, up to 2 concurrent)
  const runGoogleSubBatch = async (
    uIndices: number[],
  ): Promise<boolean> => {
    if (uIndices.length === 0 || signal?.aborted) return true;
    if (Date.now() < googleCooldownUntil) return false;
    try {
      if (uIndices.length === 1) {
        const uIdx = uIndices[0]!;
        const work = uniqueItems[uIdx]!;
        const res = await fetchGoogleTranslateOnce(
          work.text,
          sourceLang,
          targetLang,
          REQUEST_TIMEOUT_MS,
          signal,
        );
        emitUnique(uIdx, res.trans || work.text, res.translit || null);
        return true;
      }

      const sanitized = uIndices.map((uIdx) =>
        uniqueItems[uIdx]!.text.replaceAll("§", SAFE_SECTION_PLACEHOLDER),
      );
      const res = await fetchGoogleTranslateOnce(
        sanitized.join(BATCH_SEPARATOR),
        sourceLang,
        targetLang,
        REQUEST_TIMEOUT_MS,
        signal,
      );
      const tParts = splitAligned(res.trans, uIndices.length);
      const needAnyR = uIndices.some((uIdx) => uniqueItems[uIdx]!.needTranslit);
      const rParts = needAnyR
        ? res.translit
          ? splitAligned(res.translit, uIndices.length)?.map((s) => s || null) ?? null
          : new Array<string | null>(uIndices.length).fill(null)
        : new Array<string | null>(uIndices.length).fill(null);

      if (tParts && rParts) {
        for (let pos = 0; pos < uIndices.length; pos += 1) {
          emitUnique(uIndices[pos]!, tParts[pos]!, rParts[pos]!);
        }
        return true;
      }

      const mid = Math.floor(uIndices.length / 2);
      const [leftOk, rightOk] = await Promise.all([
        runGoogleSubBatch(uIndices.slice(0, mid)),
        runGoogleSubBatch(uIndices.slice(mid)),
      ]);
      return leftOk && rightOk;
    } catch {
      return false;
    }
  };

  if (Date.now() >= googleCooldownUntil && !signal?.aborted) {
    const chunks: number[][] = [];
    for (let i = 0; i < uniqueItems.length; i += GOOGLE_STREAM_SUBCHUNK_SIZE) {
      const chunk: number[] = [];
      for (let j = i; j < Math.min(uniqueItems.length, i + GOOGLE_STREAM_SUBCHUNK_SIZE); j += 1) {
        chunk.push(j);
      }
      chunks.push(chunk);
    }

    let nextChunk = 0;
    let googleFailed = false;
    const workerCount = Math.min(GOOGLE_STREAM_CONCURRENCY, chunks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!googleFailed && !signal?.aborted && Date.now() >= googleCooldownUntil) {
          const myIdx = nextChunk;
          nextChunk += 1;
          if (myIdx >= chunks.length) break;
          const ok = await runGoogleSubBatch(chunks[myIdx]!);
          if (!ok) {
            googleFailed = true;
            break;
          }
        }
      }),
    );
  }

  // 3. Tier 2: True SSE token-streaming HTTP LLM (emits each line the instant it completes)
  const collectRemaining = (): number[] => {
    const rem: number[] = [];
    for (let i = 0; i < uniqueItems.length; i += 1) {
      if (!emittedUnique.has(i)) rem.push(i);
    }
    return rem;
  };

  let remaining = collectRemaining();
  if (remaining.length > 0 && !signal?.aborted) {
    await fetchLlmStreamLines({
      items: remaining.map((uIdx, pos) => ({
        pos,
        text: uniqueItems[uIdx]!.text,
        needTransliteration: uniqueItems[uIdx]!.needTranslit,
      })),
      sourceLang,
      targetLang,
      signal,
      onLine: (pos, t, r) => {
        const uIdx = remaining[pos];
        if (uIdx !== undefined) {
          emitUnique(uIdx, t, r);
        }
      },
    });

    // If LLM stream dropped a few lines, repair ONLY the missing leftovers via JSON batch LLM
    remaining = collectRemaining();
    if (remaining.length > 0 && remaining.length <= 6 && !signal?.aborted) {
      const anyNeedR = remaining.some((uIdx) => uniqueItems[uIdx]!.needTranslit);
      const repaired = await fetchLlmBatchFallback({
        lines: remaining.map((uIdx) => uniqueItems[uIdx]!.text),
        sourceLang,
        targetLang,
        includeTransliteration: anyNeedR,
        signal,
      });
      if (repaired) {
        for (let pos = 0; pos < remaining.length; pos += 1) {
          emitUnique(remaining[pos]!, repaired.t[pos]!, repaired.r[pos]!);
        }
      }
    }
  }

  // 4. Tier 3: agy CLI fallback for any remaining un-emitted lines
  remaining = collectRemaining();
  if (remaining.length > 0 && !signal?.aborted) {
    const anyNeedR = remaining.some((uIdx) => uniqueItems[uIdx]!.needTranslit);
    const agyFallback = await fetchAgyBatchFallback({
      lines: remaining.map((uIdx) => uniqueItems[uIdx]!.text),
      sourceLang,
      targetLang,
      includeTransliteration: anyNeedR,
    });
    if (agyFallback) {
      for (let pos = 0; pos < remaining.length; pos += 1) {
        emitUnique(remaining[pos]!, agyFallback.t[pos]!, agyFallback.r[pos]!);
      }
    }
  }

  const failedUnique = collectRemaining();
  const failedCount = failedUnique.reduce((acc, uIdx) => acc + uniqueItems[uIdx]!.targets.length, 0);
  return { emittedCount, failedCount };
}

function pickSecondaryMeaning(
  primaryTranslation: string,
  localHit: LocalDictionaryHit | null,
): string | null {
  const candidate = localHit?.fallbackMeaning?.trim() || null;
  if (!candidate) return null;
  if (candidate.toLowerCase() === primaryTranslation.trim().toLowerCase()) return null;
  return candidate;
}

export async function lookupSubtitleToken(params: {
  text: string;
  context?: string;
  cueTranslation?: string;
  sourceLang: string;
  targetLang: string;
  cache?: SubtitleTranslationCacheAdapter;
  localDict?: LocalDictionaryLookup | null;
}): Promise<SubtitleLookupResponse> {
  const { cueTranslation, sourceLang, targetLang, cache, localDict } = params;
  const simplifySource = isChineseSubtitleContext(
    sourceLang,
    `${params.text} ${params.context ?? ""}`,
  );
  const text = simplifySource ? toSimplifiedChinese(params.text) : params.text;
  const context =
    simplifySource && params.context ? toSimplifiedChinese(params.context) : params.context;
  const trimmedContext = context?.trim() || "";
  const trimmedCueTr = cueTranslation?.trim() || "";
  const hasCueContext = Boolean(trimmedContext && trimmedCueTr);

  // Instant read-only local dictionary metadata (< 1ms) for phonetic enrichment & Direction A fallback
  const localHit = localDict?.lookup(text, sourceLang, targetLang) ?? null;

  // Direction B (Stage 1 & 2): Instant hit from cached cue alignment or cached contextual lookup
  if (hasCueContext) {
    if (cache) {
      const alignKey = makeCueAlignCacheKey(trimmedContext, trimmedCueTr, sourceLang, targetLang);
      const alignRaw = cache.get(alignKey);
      if (alignRaw) {
        try {
          const parsed = JSON.parse(alignRaw) as { glosses?: RawSubtitlePackGloss[] };
          const glosses = normalizeGlossEntries({
            rawGlosses: parsed.glosses,
            cueTranslation: trimmedCueTr,
            sourceLang,
            targetLang,
            localDict,
          });
          const matched = findGlossForToken(glosses, text);
          if (matched) {
            return {
              text,
              translation: matched.meaning,
              pronunciation: matched.pronunciation ?? localHit?.pronunciation ?? null,
              detectedSourceLang:
                localHit?.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
              provider: "subtitle_align",
              matchedTranslationSpan:
                matched.match ?? findBestTranslationSpan(matched.meaning, trimmedCueTr),
              sourcePhrase: matched.phrase ?? null,
              partOfSpeech: localHit?.partOfSpeech ?? null,
              secondaryMeaning: pickSecondaryMeaning(matched.meaning, localHit),
              matchSource: "subtitle_context",
            };
          }
        } catch {
          // Ignore invalid alignment cache
        }
      }

      const ctxKey = makeContextualLookupCacheKey(
        text,
        trimmedContext,
        trimmedCueTr,
        sourceLang,
        targetLang,
      );
      const cachedCtxRaw = cache.get(ctxKey);
      if (cachedCtxRaw) {
        try {
          const parsed = JSON.parse(cachedCtxRaw) as SubtitleLookupResponse;
          if (parsed.translation) {
            return {
              ...parsed,
              pronunciation: parsed.pronunciation ?? localHit?.pronunciation ?? null,
              partOfSpeech: parsed.partOfSpeech ?? localHit?.partOfSpeech ?? null,
              secondaryMeaning:
                parsed.secondaryMeaning ?? pickSecondaryMeaning(parsed.translation, localHit),
            };
          }
        } catch {
          // Ignore invalid cache
        }
      }
    }

    // Direction B (Stage 3): On-demand contextual extraction directly grounded in cueTranslation (fast HTTP LLM)
    const contextualLlm = await fetchLlmLookupFallback({
      text,
      context: trimmedContext,
      cueTranslation: trimmedCueTr,
      sourceLang,
      targetLang,
      timeoutMs: 5000,
    });
    if (contextualLlm) {
      const matchedSpan =
        findExactSubstringInText(trimmedCueTr, contextualLlm.match) ??
        findBestTranslationSpan(contextualLlm.trans, trimmedCueTr);
      const sourcePhrase =
        contextualLlm.phrase &&
        contextualLlm.phrase.toLowerCase() !== text.trim().toLowerCase()
          ? contextualLlm.phrase
          : null;
      const payload: SubtitleLookupResponse = {
        text,
        translation: contextualLlm.trans,
        pronunciation: contextualLlm.translit ?? localHit?.pronunciation ?? null,
        detectedSourceLang:
          localHit?.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
        provider: "subtitle_context_llm",
        matchedTranslationSpan: matchedSpan,
        sourcePhrase,
        partOfSpeech: localHit?.partOfSpeech ?? null,
        secondaryMeaning: pickSecondaryMeaning(contextualLlm.trans, localHit),
        matchSource: matchedSpan ? "subtitle_context" : "online_context",
      };
      if (cache) {
        const ctxKey = makeContextualLookupCacheKey(
          text,
          trimmedContext,
          trimmedCueTr,
          sourceLang,
          targetLang,
        );
        cache.set(ctxKey, JSON.stringify(payload));
      }
      return payload;
    }
  }

  // Direction A (Fallback Stage 1): Local SQLite dictionary direct target-language hit (< 2ms)
  if (localHit?.targetMeaning) {
    const matchedSpan = trimmedCueTr
      ? findBestTranslationSpan(localHit.targetMeaning, trimmedCueTr)
      : null;
    return {
      text,
      translation: localHit.targetMeaning,
      pronunciation: localHit.pronunciation,
      detectedSourceLang: localHit.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
      provider: localHit.provider,
      matchedTranslationSpan: matchedSpan,
      sourcePhrase: null,
      partOfSpeech: localHit.partOfSpeech,
      secondaryMeaning: pickSecondaryMeaning(localHit.targetMeaning, localHit),
      matchSource: "local_dictionary",
    };
  }

  // Generic word lookup cache (< 1ms)
  const cacheKey = makeLineCacheKey("lookup", text, sourceLang, targetLang);
  const cachedRaw = cache?.get(cacheKey);
  if (cachedRaw) {
    try {
      const parsed = JSON.parse(cachedRaw) as SubtitleLookupResponse;
      if (parsed.translation) {
        const matchedSpan =
          parsed.matchedTranslationSpan ??
          (trimmedCueTr ? findBestTranslationSpan(parsed.translation, trimmedCueTr) : null);
        return {
          ...parsed,
          pronunciation: parsed.pronunciation ?? localHit?.pronunciation ?? null,
          matchedTranslationSpan: matchedSpan,
          partOfSpeech: parsed.partOfSpeech ?? localHit?.partOfSpeech ?? null,
          secondaryMeaning:
            parsed.secondaryMeaning ?? pickSecondaryMeaning(parsed.translation, localHit),
          matchSource: parsed.matchSource ?? "online_dictionary",
        };
      }
    } catch {
      // Ignore invalid cache
    }
  }

  // Online fast dictionary/translate fallback -> Direction A local offline safety net -> HTTP LLM -> agy CLI
  let payload: SubtitleLookupResponse;
  try {
    const res = await fetchGoogleTranslateOnce(text, sourceLang, targetLang, 4500);
    const trans = res.trans || text;
    const matchedSpan = trimmedCueTr ? findBestTranslationSpan(trans, trimmedCueTr) : null;
    payload = {
      text,
      translation: trans,
      pronunciation: res.translit || localHit?.pronunciation || null,
      detectedSourceLang: res.detectedSourceLang ?? localHit?.detectedSourceLang ?? null,
      provider: "google_translate_web",
      matchedTranslationSpan: matchedSpan,
      sourcePhrase: null,
      partOfSpeech: localHit?.partOfSpeech ?? null,
      secondaryMeaning: pickSecondaryMeaning(trans, localHit),
      matchSource: "online_dictionary",
    };
    cache?.set(cacheKey, JSON.stringify(payload));
    return payload;
  } catch (err) {
    // Direction A (Fallback Stage 2): Return local dictionary offline definition immediately instead of stalling on slow CLI
    if (localHit?.fallbackMeaning) {
      return {
        text,
        translation: localHit.fallbackMeaning,
        pronunciation: localHit.pronunciation,
        detectedSourceLang:
          localHit.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
        provider: localHit.provider,
        matchedTranslationSpan: null,
        sourcePhrase: null,
        partOfSpeech: localHit.partOfSpeech,
        secondaryMeaning: null,
        matchSource: "local_dictionary",
      };
    }

    const llmFallback = await fetchLlmLookupFallback({
      text,
      context: trimmedContext || undefined,
      cueTranslation: trimmedCueTr || undefined,
      sourceLang,
      targetLang,
    });
    if (llmFallback) {
      const matchedSpan = trimmedCueTr
        ? findExactSubstringInText(trimmedCueTr, llmFallback.match) ??
          findBestTranslationSpan(llmFallback.trans, trimmedCueTr)
        : null;
      payload = {
        text,
        translation: llmFallback.trans,
        pronunciation: llmFallback.translit ?? localHit?.pronunciation ?? null,
        detectedSourceLang:
          localHit?.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
        provider: "llm_fallback",
        matchedTranslationSpan: matchedSpan,
        sourcePhrase:
          llmFallback.phrase && llmFallback.phrase.toLowerCase() !== text.trim().toLowerCase()
            ? llmFallback.phrase
            : null,
        partOfSpeech: localHit?.partOfSpeech ?? null,
        secondaryMeaning: pickSecondaryMeaning(llmFallback.trans, localHit),
        matchSource: hasCueContext ? "online_context" : "online_dictionary",
      };
    } else {
      const agyFallback = await fetchAgyLookupFallback({
        text,
        context: trimmedContext || undefined,
        cueTranslation: trimmedCueTr || undefined,
        sourceLang,
        targetLang,
      });
      if (!agyFallback) throw err;
      const matchedSpan = trimmedCueTr
        ? findExactSubstringInText(trimmedCueTr, agyFallback.match) ??
          findBestTranslationSpan(agyFallback.trans, trimmedCueTr)
        : null;
      payload = {
        text,
        translation: agyFallback.trans,
        pronunciation: agyFallback.translit ?? localHit?.pronunciation ?? null,
        detectedSourceLang:
          localHit?.detectedSourceLang ?? (sourceLang === "auto" ? null : sourceLang),
        provider: "agy_cli",
        matchedTranslationSpan: matchedSpan,
        sourcePhrase:
          agyFallback.phrase && agyFallback.phrase.toLowerCase() !== text.trim().toLowerCase()
            ? agyFallback.phrase
            : null,
        partOfSpeech: localHit?.partOfSpeech ?? null,
        secondaryMeaning: pickSecondaryMeaning(agyFallback.trans, localHit),
        matchSource: hasCueContext ? "online_context" : "online_dictionary",
      };
    }
    if (hasCueContext) {
      const ctxKey = makeContextualLookupCacheKey(
        text,
        trimmedContext,
        trimmedCueTr,
        sourceLang,
        targetLang,
      );
      cache?.set(ctxKey, JSON.stringify(payload));
    } else {
      cache?.set(cacheKey, JSON.stringify(payload));
    }
    return payload;
  }
}
