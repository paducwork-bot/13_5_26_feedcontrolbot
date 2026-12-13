import { z } from "zod";

export interface VideoSubtitleLanguageOption {
  code: string;
  label: string;
}

/**
 * Mirrors `@workspace/shared` (`language-extension/app/packages/shared/src/video-subtitle-languages.ts`)
 * so future merging/linking between `feedcontrolbot` and `language-extension` shares identical language codes.
 */
export const VIDEO_SUBTITLE_LANGUAGE_OPTIONS: readonly VideoSubtitleLanguageOption[] = [
  { code: "vi", label: "Tiếng Việt" },
  { code: "en", label: "Tiếng Anh" },
  { code: "zh", label: "Tiếng Trung" },
  { code: "zh-Hans", label: "Tiếng Trung (Giản thể)" },
  { code: "zh-Hant", label: "Tiếng Trung (Phồn thể)" },
  { code: "ja", label: "Tiếng Nhật" },
  { code: "ko", label: "Tiếng Hàn" },
  { code: "fr", label: "Tiếng Pháp" },
  { code: "de", label: "Tiếng Đức" },
  { code: "es", label: "Tiếng Tây Ban Nha" },
  { code: "ru", label: "Tiếng Nga" },
  { code: "th", label: "Tiếng Thái" },
  { code: "id", label: "Tiếng Indonesia" },
  { code: "pt", label: "Tiếng Bồ Đào Nha" },
  { code: "it", label: "Tiếng Ý" },
  { code: "ar", label: "Tiếng Ả Rập" },
  { code: "hi", label: "Tiếng Hindi" },
  { code: "af", label: "Tiếng Afrikaans" },
  { code: "am", label: "Tiếng Amharic" },
  { code: "az", label: "Tiếng Azerbaijan" },
  { code: "be", label: "Tiếng Belarus" },
  { code: "bg", label: "Tiếng Bulgaria" },
  { code: "bn", label: "Tiếng Bengal" },
  { code: "bs", label: "Tiếng Bosnia" },
  { code: "ca", label: "Tiếng Catalan" },
  { code: "cs", label: "Tiếng Séc" },
  { code: "cy", label: "Tiếng Wales" },
  { code: "da", label: "Tiếng Đan Mạch" },
  { code: "el", label: "Tiếng Hy Lạp" },
  { code: "en-GB", label: "Tiếng Anh (Anh)" },
  { code: "en-US", label: "Tiếng Anh (Mỹ)" },
  { code: "et", label: "Tiếng Estonia" },
  { code: "fa", label: "Tiếng Ba Tư" },
  { code: "fi", label: "Tiếng Phần Lan" },
  { code: "fil", label: "Tiếng Filipino" },
  { code: "he", label: "Tiếng Hebrew" },
  { code: "hr", label: "Tiếng Croatia" },
  { code: "hu", label: "Tiếng Hungary" },
  { code: "hy", label: "Tiếng Armenia" },
  { code: "is", label: "Tiếng Iceland" },
  { code: "ka", label: "Tiếng Gruzia" },
  { code: "kk", label: "Tiếng Kazakhstan" },
  { code: "km", label: "Tiếng Khmer" },
  { code: "lo", label: "Tiếng Lào" },
  { code: "lt", label: "Tiếng Litva" },
  { code: "lv", label: "Tiếng Latvia" },
  { code: "mn", label: "Tiếng Mông Cổ" },
  { code: "ms", label: "Tiếng Mã Lai" },
  { code: "my", label: "Tiếng Myanmar" },
  { code: "ne", label: "Tiếng Nepal" },
  { code: "nl", label: "Tiếng Hà Lan" },
  { code: "no", label: "Tiếng Na Uy" },
  { code: "pl", label: "Tiếng Ba Lan" },
  { code: "ro", label: "Tiếng Romania" },
  { code: "sk", label: "Tiếng Slovakia" },
  { code: "sl", label: "Tiếng Slovenia" },
  { code: "sr", label: "Tiếng Serbia" },
  { code: "sv", label: "Tiếng Thụy Điển" },
  { code: "sw", label: "Tiếng Swahili" },
  { code: "ta", label: "Tiếng Tamil" },
  { code: "te", label: "Tiếng Telugu" },
  { code: "tl", label: "Tiếng Tagalog" },
  { code: "tr", label: "Tiếng Thổ Nhĩ Kỳ" },
  { code: "uk", label: "Tiếng Ukraina" },
  { code: "ur", label: "Tiếng Urdu" },
  { code: "uz", label: "Tiếng Uzbek" },
  { code: "zh-CN", label: "Tiếng Trung (Giản thể)" },
  { code: "zh-TW", label: "Tiếng Trung (Đài Loan)" },
  { code: "zh-HK", label: "Tiếng Trung (Hong Kong)" },
];

const LANGUAGE_LABEL_MAP = new Map<string, string>(
  VIDEO_SUBTITLE_LANGUAGE_OPTIONS.map((item) => [
    normalizeSubtitleLanguageCode(item.code),
    item.label,
  ]),
);

export function normalizeSubtitleLanguageCode(languageCode?: string | null): string {
  if (!languageCode) return "";
  return languageCode
    .trim()
    .replace(/_/g, "-")
    .replace(/-cc$/i, "")
    .toLowerCase();
}

export function getBaseLanguageCode(languageCode?: string | null): string {
  const norm = normalizeSubtitleLanguageCode(languageCode);
  if (!norm || norm === "und" || norm === "unknown" || norm === "auto") return "auto";
  const first = norm.split("/")[0]?.trim() ?? norm;
  if (first === "cmn" || first === "yue" || first === "chinese") return "zh";
  return first.split("-")[0] ?? first;
}

export function getVideoSubtitleLanguageLabel(languageCode?: string | null): string {
  const normalized = normalizeSubtitleLanguageCode(languageCode);
  if (!normalized || normalized === "und" || normalized === "auto") return "Tự phát hiện";
  const direct = LANGUAGE_LABEL_MAP.get(normalized);
  if (direct) return direct;
  const base = getBaseLanguageCode(normalized);
  return LANGUAGE_LABEL_MAP.get(base) ?? normalized.toUpperCase();
}

export const TRANSLITERATION_KIND_LABELS: Record<string, string> = {
  pinyin: "Pinyin",
  romaji: "Romaji",
  romanization: "Phiên âm",
  transliteration: "Cách đọc Latinh",
};

export function getTransliterationDisplayName(kind?: string | null): string {
  if (!kind) return "Pinyin / Cách đọc";
  return TRANSLITERATION_KIND_LABELS[kind] ?? "Pinyin / Cách đọc";
}

/**
 * Exact video subtitle preference schema aligned 1:1 with `language-extension` `UserSettings`.
 * Keeping identical field names enables zero-migration merging later.
 */
export const subtitleSettingsSchema = z.object({
  enableVideoLearning: z.boolean().default(true),
  nativeLanguage: z.string().min(2).max(16).default("vi"),
  videoTargetLanguage: z.string().min(2).max(16).default("auto"),
  videoShowOriginal: z.boolean().default(true),
  videoSpoilSub: z.boolean().default(false),
  videoShowPronunciation: z.boolean().default(true),
  videoShowTranslation: z.boolean().default(true),
  videoSubtitleListShowPronunciation: z.boolean().default(true),
  videoSubtitleListShowTranslation: z.boolean().default(true),
  videoPauseOnHover: z.boolean().default(true),
  videoResumeAfterHover: z.boolean().default(true),
  videoPauseOnClick: z.boolean().default(true),
  videoPauseAfterSubtitle: z.boolean().default(false),
  videoSubtitleFontSize: z.number().min(14).max(34).default(20),
  videoSubtitlePosition: z.number().min(0).max(100).default(20),
  videoSubtitleBackgroundOpacity: z.number().min(0).max(1).default(0.72),
  videoSubtitleOffset: z.number().min(-5).max(5).default(0),
  videoShowMiniDictionary: z.boolean().default(true),
  videoShowSubtitleControls: z.boolean().default(true),
  videoShowSubtitleList: z.boolean().default(true),
});

export type SubtitleSettings = z.infer<typeof subtitleSettingsSchema>;

export const subtitleSettingsPatchSchema = subtitleSettingsSchema.partial();
export type SubtitleSettingsPatch = z.infer<typeof subtitleSettingsPatchSchema>;

export const DEFAULT_SUBTITLE_SETTINGS: SubtitleSettings = subtitleSettingsSchema.parse({});

export function resolveVideoTargetLanguage(
  settings: Pick<SubtitleSettings, "nativeLanguage" | "videoTargetLanguage">,
): string {
  if (settings.videoTargetLanguage && settings.videoTargetLanguage !== "auto") {
    return settings.videoTargetLanguage;
  }
  return settings.nativeLanguage || "vi";
}

export const subtitleWordGlossSchema = z.object({
  source: z.string().min(1),
  meaning: z.string().min(1),
  match: z.string().optional(),
  phrase: z.string().optional(),
  pronunciation: z.string().optional(),
});
export type SubtitleWordGloss = z.infer<typeof subtitleWordGlossSchema>;

export const subtitleCueSchema = z.object({
  id: z.string().min(1),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
  translation: z.string().optional(),
  sourceTransliteration: z.string().optional(),
  glosses: z.array(subtitleWordGlossSchema).optional(),
});
export type SubtitleCue = z.infer<typeof subtitleCueSchema>;

export const subtitleTimelineResponseSchema = z.object({
  videoKey: z.string(),
  trackIndex: z.number().int().nonnegative(),
  sourceLanguage: z.string(),
  sourceLabel: z.string(),
  targetLanguage: z.string(),
  needsTransliteration: z.boolean(),
  transliterationKind: z.string().nullable(),
  availableTranslations: z.array(z.string()),
  hasPretranslated: z.boolean(),
  totalCues: z.number().int().nonnegative().optional(),
  chunkOffset: z.number().int().nonnegative().optional(),
  hasMore: z.boolean().optional(),
  cues: z.array(subtitleCueSchema),
});
export type SubtitleTimelineResponse = z.infer<typeof subtitleTimelineResponseSchema>;

const SUBTITLE_LANG_CODE_RE = /^(?:auto|[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*)$/;
const subtitleLangCodeSchema = z.string().min(2).max(16).regex(SUBTITLE_LANG_CODE_RE);

export const subtitleTranslateRequestSchema = z.object({
  sourceLang: subtitleLangCodeSchema.default("auto"),
  targetLang: subtitleLangCodeSchema.default("vi"),
  includeTransliteration: z.boolean().default(false),
  lines: z.array(z.string().min(1).max(600)).min(1).max(40),
});
export type SubtitleTranslateRequest = z.infer<typeof subtitleTranslateRequestSchema>;

export const subtitleTranslateResponseSchema = z.object({
  sourceLang: z.string(),
  targetLang: z.string(),
  translations: z.array(z.string()),
  transliterations: z.array(z.string().nullable()),
});
export type SubtitleTranslateResponse = z.infer<typeof subtitleTranslateResponseSchema>;

export const subtitleTranslateStreamItemSchema = z.object({
  index: z.number().int().nonnegative(),
  text: z.string().min(1).max(600),
  needTransliteration: z.boolean().optional(),
});
export type SubtitleTranslateStreamItem = z.infer<typeof subtitleTranslateStreamItemSchema>;

export const subtitleTranslateStreamRequestSchema = z.object({
  sourceLang: subtitleLangCodeSchema.default("auto"),
  targetLang: subtitleLangCodeSchema.default("vi"),
  includeTransliteration: z.boolean().default(false),
  items: z.array(subtitleTranslateStreamItemSchema).min(1).max(40),
});
export type SubtitleTranslateStreamRequest = z.infer<typeof subtitleTranslateStreamRequestSchema>;

export const subtitleTranslateStreamEventSchema = z.object({
  index: z.number().int().nonnegative(),
  translation: z.string(),
  transliteration: z.string().nullable().optional(),
  cached: z.boolean().optional(),
});
export type SubtitleTranslateStreamEvent = z.infer<typeof subtitleTranslateStreamEventSchema>;

export const subtitleAlignItemSchema = z.object({
  cueId: z.string().trim().min(1).max(64),
  text: z.string().trim().min(1).max(600),
  translation: z.string().trim().min(1).max(600),
});
export type SubtitleAlignItem = z.infer<typeof subtitleAlignItemSchema>;

export const subtitleAlignRequestSchema = z.object({
  sourceLang: subtitleLangCodeSchema.default("auto"),
  targetLang: subtitleLangCodeSchema.default("vi"),
  items: z.array(subtitleAlignItemSchema).min(1).max(12),
});
export type SubtitleAlignRequest = z.infer<typeof subtitleAlignRequestSchema>;

export const subtitleAlignResponseSchema = z.object({
  sourceLang: z.string(),
  targetLang: z.string(),
  alignments: z.array(
    z.object({
      cueId: z.string(),
      glosses: z.array(subtitleWordGlossSchema),
      provider: z.string(),
    }),
  ),
});
export type SubtitleAlignResponse = z.infer<typeof subtitleAlignResponseSchema>;

export const subtitleLookupRequestSchema = z.object({
  text: z.string().trim().min(1).max(200),
  context: z.string().trim().max(500).optional(),
  cueTranslation: z.string().trim().max(600).optional(),
  sourceLang: subtitleLangCodeSchema.default("auto"),
  targetLang: subtitleLangCodeSchema.default("vi"),
});
export type SubtitleLookupRequest = z.infer<typeof subtitleLookupRequestSchema>;

export const subtitleLookupMatchSourceSchema = z.enum([
  "subtitle_context",
  "local_dictionary",
  "online_context",
  "online_dictionary",
]);
export type SubtitleLookupMatchSource = z.infer<typeof subtitleLookupMatchSourceSchema>;

export const subtitleLookupResponseSchema = z.object({
  text: z.string(),
  translation: z.string(),
  pronunciation: z.string().nullable(),
  detectedSourceLang: z.string().nullable(),
  provider: z.string(),
  matchedTranslationSpan: z.string().nullable().optional(),
  sourcePhrase: z.string().nullable().optional(),
  partOfSpeech: z.string().nullable().optional(),
  secondaryMeaning: z.string().nullable().optional(),
  matchSource: subtitleLookupMatchSourceSchema.optional(),
});
export type SubtitleLookupResponse = z.infer<typeof subtitleLookupResponseSchema>;
