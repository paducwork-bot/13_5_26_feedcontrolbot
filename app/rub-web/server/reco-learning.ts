import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  LanguageSkillMatrix,
  LearningBadge,
  LearningLanguageCode,
  Platform,
  SkillFocusState,
  UserLearningLanguageProfile,
  VideoArchetype,
} from "../shared/contracts.js";
import {
  classifyVideoArchetype,
  profileVideoPsychology,
  type VideoPsychologyProfile,
} from "./reco-psychology.js";
import type { IndexedVideo, WarehouseStore } from "./warehouse.js";

export const LINGUISTICS_DB_FILENAME = "warehouse_linguistics.sqlite3";
const STAT_CHECK_INTERVAL_MS = 15_000;

export type DurationTier = "micro" | "short" | "medium" | "long";
export type VideoArchetypeHint =
  | "pure_study"
  | "stealth_learning"
  | "motivation_bridge"
  | "pure_relief";

export interface LinguisticVocabItem {
  term: string;
  count: number;
  band: string;
  bandIndex: number;
  cues: number[];
}

export interface LinguisticPatternItem {
  id: string;
  label: string;
  count: number;
  cues: number[];
}

export interface LearningWindowItem {
  startSec: number;
  endSec: number;
  cueStartIdx: number;
  cueEndIdx: number;
  cueCount: number;
  score: number;
}

export interface VideoLinguisticsRow {
  videoKey: string;
  language: "en" | "zh";
  metadataLanguage: string | null;
  secondaryLanguage: string | null;
  isBilingualMixed: boolean;
  scaleId: "en_cefr" | "zh_hsk";
  bandCode: string;
  bandIndex: number;
  difficulty01: number;
  activeSpeechSec: number;
  speechRateSpm: number;
  durationSec: number | null;
  durationTier: DurationTier;
  cueCount: number;
  cleanCueCount: number;
  tokenCount: number;
  uniqueVocabCount: number;
  knownDictRatio: number;
  bandHistogram: Record<string, number>;
  topVocab: LinguisticVocabItem[];
  patterns: LinguisticPatternItem[];
  bestWindows: LearningWindowItem[];
  audioType: string | null;
  clozeEligible: boolean;
  clozeCandidateCount: number;
  profilerConfidence: number;
  profilerVersion: string;
  subPackSha256: string;
  updatedAt: string;
}

export interface ReviewTargetInput {
  term: string;
  urgency?: number;
}

export interface ShadowMatchItem {
  rank: number;
  videoKey: string;
  title: string;
  creator: string;
  platform: Platform;
  primaryTopic: string | null;
  primaryTopicLabel: string | null;
  durationSec: number | null;
  durationTier: DurationTier;
  language: "en" | "zh";
  scaleId: "en_cefr" | "zh_hsk";
  bandCode: string;
  bandIndex: number;
  speechRateSpm: number;
  speechRateUnit: "WPM" | "CPM";
  activeSpeechSec: number;
  profilerConfidence: number;
  clozeEligible: boolean;
  archetypeHint: VideoArchetypeHint;
  learningUtility: number;
  levelFit: number;
  reviewOverlap: number;
  skillFit: number;
  patternRichness: number;
  matchedTerms: Array<{ term: string; count: number; band: string; cues: number[] }>;
  matchedPatterns: Array<{ id: string; label: string; count: number }>;
  skillHintsVi: string[];
  learningBadgeVi: string;
}

export interface SupplyBandBucket {
  bandCode: string;
  bandIndex: number;
  total: number;
  micro: number;
  short: number;
  medium: number;
  long: number;
  clozeEligible: number;
}

export interface SupplyLanguageSummary {
  language: "en" | "zh";
  scaleId: "en_cefr" | "zh_hsk";
  total: number;
  longCount: number;
  clozeEligible: number;
  archetypes: Record<VideoArchetypeHint, number>;
  bands: SupplyBandBucket[];
}

export interface LearningShadowSnapshot {
  available: boolean;
  linguisticsDbPath: string;
  profilerVersion: string | null;
  totalIndexed: number;
  userId: string;
  learningProfiles: UserLearningLanguageProfile[];
  activeLanguage: "en" | "zh" | "all";
  durationFilter: "all" | "long" | "short";
  targetBandByLang: Record<string, { cert: string; level: string; nativeBandIndex: number; nativeBandLabel: string }>;
  reviewTermsUsed: string[];
  topMatches: ShadowMatchItem[];
  supplyMatrix: SupplyLanguageSummary[];
  supplyGapsVi: string[];
  latencyMs: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const EN_BANDS = ["A1", "A2", "B1", "B2", "C1", "C2"] as const;
const ZH_BANDS = ["HSK1", "HSK2", "HSK3", "HSK4", "HSK5", "HSK6"] as const;

/**
 * Resolve a user's declared certification & level into the native band index (1.0..6.0)
 * of THAT language's own scale (`en_cefr` for English, `zh_hsk` for Chinese).
 * Never fabricates a universal cross-language comprehension percentage.
 */
export function resolveNativeTargetBand(profile: {
  code: LearningLanguageCode | string;
  cert: string;
  level: string;
}): { bandIndex: number; bandLabel: string } {
  const code = String(profile.code).toLowerCase();
  const cert = profile.cert.trim().toUpperCase();
  const lvlRaw = profile.level.trim().toUpperCase();

  if (code === "en") {
    const cefrMatch = lvlRaw.match(/\b(A1|A2|B1|B2|C1|C2)\b/);
    if (cefrMatch?.[1]) {
      const idx = EN_BANDS.indexOf(cefrMatch[1] as (typeof EN_BANDS)[number]) + 1;
      return { bandIndex: idx, bandLabel: cefrMatch[1] };
    }
    const numMatch = lvlRaw.match(/(\d+(?:\.\d+)?)/);
    const num = numMatch ? Number(numMatch[1]) : NaN;
    if (Number.isFinite(num)) {
      if (cert.includes("IELTS") || num <= 9.0) {
        // IELTS 4.0..9.0 mapped transparently onto CEFR 1..6 (6.5 -> B2 = 4.0)
        if (num <= 4.0) return { bandIndex: 1.5, bandLabel: "A1–A2" };
        if (num <= 5.0) return { bandIndex: 2.5, bandLabel: "A2–B1" };
        if (num <= 5.5) return { bandIndex: 3.1, bandLabel: "B1" };
        if (num <= 6.0) return { bandIndex: 3.6, bandLabel: "B1–B2" };
        if (num <= 6.5) return { bandIndex: 4.0, bandLabel: "B2" };
        if (num <= 7.0) return { bandIndex: 4.5, bandLabel: "B2+" };
        if (num <= 7.5) return { bandIndex: 5.0, bandLabel: "C1" };
        return { bandIndex: 5.7, bandLabel: "C1–C2" };
      }
      if (cert.includes("TOEIC") || num >= 100) {
        if (num < 350) return { bandIndex: 1.5, bandLabel: "A1–A2" };
        if (num < 550) return { bandIndex: 2.5, bandLabel: "A2–B1" };
        if (num < 785) return { bandIndex: 3.5, bandLabel: "B1+" };
        if (num < 900) return { bandIndex: 4.4, bandLabel: "B2" };
        return { bandIndex: 5.2, bandLabel: "C1" };
      }
    }
    return { bandIndex: 3.0, bandLabel: "B1" };
  }

  if (code === "zh") {
    const numMatch = lvlRaw.match(/(\d+(?:\.\d+)?)/);
    const num = numMatch ? Number(numMatch[1]) : NaN;
    if (Number.isFinite(num)) {
      const clamped = clamp(num >= 7 ? 6.0 : num, 1.0, 6.0);
      const rounded = Math.max(1, Math.min(6, Math.round(clamped)));
      return { bandIndex: Number(clamped.toFixed(2)), bandLabel: ZH_BANDS[rounded - 1]! };
    }
    return { bandIndex: 3.0, bandLabel: "HSK3" };
  }

  return { bandIndex: 3.0, bandLabel: lvlRaw || "Mid" };
}

export interface LiveLearningCandidateScore {
  language: "en" | "zh";
  isBilingualMixed: boolean;
  bandCode: string;
  bandIndex: number;
  durationTier: DurationTier;
  learningUtility: number;
  levelFit: number;
  reviewOverlap: number;
  skillFit: number;
  matchedReviewCount: number;
  isPreferredLang: boolean;
  isEasyConfidenceCandidate: boolean;
  archetype: Exclude<VideoArchetype, "micro_exercise">;
  badge: LearningBadge;
}

export interface LiveLearningContext {
  readonly activeLanguages: ReadonlySet<"en" | "zh">;
  readonly preferredLanguage: "en" | "zh" | null;
  readonly baseTargetBandByLang: Partial<Record<"en" | "zh", number>>;
  readonly bandShift: number;
  scoreCandidate: (
    entry: IndexedVideo,
    psych?: VideoPsychologyProfile,
    overrideBandShift?: number,
  ) => LiveLearningCandidateScore | null;
  getVideoBandIndex: (videoKey: string) => { language: "en" | "zh"; bandIndex: number } | null;
  countEasyCandidates: (
    candidates: readonly IndexedVideo[],
    excludeKeys?: ReadonlySet<string>,
    watchedKeys?: ReadonlySet<string>,
    onlyLanguage?: "en" | "zh" | null,
  ) => number;
}

export function inferVideoArchetypeHint(
  entry: IndexedVideo | undefined,
  ling: VideoLinguisticsRow,
): VideoArchetypeHint {
  if (!entry) {
    return ling.durationTier === "long" ? "pure_study" : "stealth_learning";
  }
  return classifyVideoArchetype(entry, undefined, ling.language);
}

function normalizeReviewTerm(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function scoreLevelAndSpeechFit(params: {
  ling: VideoLinguisticsRow;
  targetBand: number;
  listeningSkill: SkillFocusState;
}): number {
  const { ling, targetBand, listeningSkill } = params;
  // Reconstruct continuous native band (1..6) from difficulty_0_1
  const videoBand = 1 + ling.difficulty01 * 5;
  // Slightly prefer targetBand + 0.15 (gentle challenge), softer penalty on slightly easier than too hard
  const idealBand = clamp(targetBand + 0.15, 1.0, 6.0);
  const diff = videoBand - idealBand;
  const sigma = diff < 0 ? 1.25 : 0.85;
  const lexicalFit = Math.exp(-(diff * diff) / (2 * sigma * sigma));

  // Speech-rate comfort adapted to listening skill strength
  const rate = ling.speechRateSpm;
  const comfortRange: [number, number] =
    ling.language === "en"
      ? listeningSkill === "strong"
        ? [115, 225]
        : listeningSkill === "weak"
          ? [85, 155]
          : [95, 185]
      : listeningSkill === "strong"
        ? [150, 310]
        : listeningSkill === "weak"
          ? [100, 210]
          : [120, 260];
  let speechComfort = 1.0;
  if (rate < comfortRange[0]) {
    speechComfort = clamp(1 - (comfortRange[0] - rate) / 140, 0.55, 1.0);
  } else if (rate > comfortRange[1]) {
    speechComfort = clamp(1 - (rate - comfortRange[1]) / 130, 0.45, 1.0);
  }

  const rawFit = clamp(0.75 * lexicalFit + 0.25 * speechComfort, 0.05, 1.0);
  // Contract 3: shrink toward neutral 0.5 when profiler_confidence is low
  const conf = clamp(ling.profilerConfidence, 0, 1);
  return Number((0.5 + (rawFit - 0.5) * conf).toFixed(4));
}

function scoreSkillAlignment(params: {
  ling: VideoLinguisticsRow;
  skills: LanguageSkillMatrix;
}): { score: number; hintsVi: string[] } {
  const { ling, skills } = params;
  let score = 0.5;
  const hintsVi: string[] = [];
  const patternIds = new Set(ling.patterns.map((p) => p.id));

  if (skills.writing === "weak") {
    const hasWritingPatterns =
      patternIds.has("en:academic_hedging") ||
      patternIds.has("en:connector_contrast") ||
      patternIds.has("en:connector_cause_effect") ||
      patternIds.has("zh:suiran_danshi") ||
      patternIds.has("zh:budan_erqie");
    if (hasWritingPatterns) {
      score += 0.25;
      hintsVi.push("Giàu từ nối & cấu trúc diễn đạt (bù kỹ năng Viết)");
    } else if (ling.patterns.length >= 2) {
      score += 0.12;
      hintsVi.push("Có nhiều mẫu câu học thuật tham khảo cho Viết");
    }
  } else if (skills.writing === "skip") {
    hintsVi.push("Bỏ qua bài tập Viết (chỉ luyện Nghe/Nói/Đọc)");
  }

  if (skills.reading === "weak") {
    if (ling.cleanCueCount >= 6 && ling.knownDictRatio >= 0.7 && ling.clozeEligible) {
      score += 0.22;
      hintsVi.push(
        ling.language === "zh"
          ? "Phụ đề Hán tự rõ & giàu từ (rất hợp luyện Đọc, bật ẩn Pinyin)"
          : "Phụ đề sạch rõ câu (phù hợp luyện Đọc hiểu)",
      );
    }
  }

  if (skills.listening === "weak") {
    const clearSpeech = ling.audioType === "speech";
    const calmRate = ling.language === "en" ? ling.speechRateSpm <= 160 : ling.speechRateSpm <= 215;
    if (clearSpeech && calmRate) {
      score += 0.2;
      hintsVi.push("Giọng nói rõ, tốc độ vừa phải (bù kỹ năng Nghe)");
    }
  } else if (skills.listening === "strong") {
    if (ling.durationTier === "long" || ling.speechRateSpm >= (ling.language === "en" ? 155 : 210)) {
      score += 0.1;
      hintsVi.push("Tốc độ nói tự nhiên khớp thế mạnh Nghe");
    }
  }

  if (skills.speaking === "weak") {
    if (
      patternIds.has("en:phrasal_verb_core") ||
      patternIds.has("en:used_to_habit") ||
      ling.patterns.length >= 1
    ) {
      score += 0.14;
      hintsVi.push("Có cụm từ & mẫu câu khẩu ngữ tự nhiên (bù kỹ năng Nói)");
    }
  }

  return {
    score: Number(clamp(score, 0, 1).toFixed(4)),
    hintsVi: hintsVi.slice(0, 3),
  };
}

export class LearningShadowStore {
  readonly linguisticsDbPath: string;
  private db: DatabaseSync | null = null;
  private lastStatCheckMs = 0;
  private lastSignature = "";
  private profilerVersion: string | null = null;
  private rowsByKey = new Map<string, VideoLinguisticsRow>();
  private rowsByLang: Record<"en" | "zh", VideoLinguisticsRow[]> = { en: [], zh: [] };
  private distractorPoolCache = new Map<string, string[]>();

  constructor(warehouseDir: string, dbPathOverride?: string) {
    this.linguisticsDbPath = dbPathOverride
      ? path.resolve(dbPathOverride)
      : path.join(path.resolve(warehouseDir), LINGUISTICS_DB_FILENAME);
    this.reloadIfChanged(true);
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors
      }
      this.db = null;
    }
  }

  private computeFileSignature(): string | null {
    try {
      const mainStat = fs.statSync(this.linguisticsDbPath);
      let walPart = "0";
      try {
        const walStat = fs.statSync(`${this.linguisticsDbPath}-wal`);
        walPart = `${walStat.size}:${walStat.mtimeMs}`;
      } catch {
        // WAL file may not exist
      }
      return `${mainStat.size}:${mainStat.mtimeMs}:${walPart}`;
    } catch {
      return null;
    }
  }

  reloadIfChanged(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastStatCheckMs < STAT_CHECK_INTERVAL_MS) return;
    this.lastStatCheckMs = now;

    const sig = this.computeFileSignature();
    if (!sig) {
      this.close();
      this.rowsByKey.clear();
      this.rowsByLang = { en: [], zh: [] };
      this.profilerVersion = null;
      this.lastSignature = "";
      return;
    }
    if (!force && sig === this.lastSignature && this.db) return;

    this.close();
    try {
      const db = new DatabaseSync(this.linguisticsDbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 1000;");

      const metaRow = db
        .prepare(`SELECT value FROM profiler_meta WHERE key = 'profiler_version'`)
        .get() as { value?: string } | undefined;
      this.profilerVersion = metaRow?.value ?? null;

      const dbRows = db
        .prepare(
          `SELECT
             video_key, language, metadata_language, secondary_language,
             is_bilingual_mixed, scale_id, band_code, band_index, difficulty_0_1,
             active_speech_sec, speech_rate_spm, duration_sec, duration_tier,
             cue_count, clean_cue_count, token_count, unique_vocab_count,
             known_dict_ratio, band_histogram_json, top_vocab_json, patterns_json,
             best_windows_json, audio_type, cloze_eligible, cloze_candidate_count,
             profiler_confidence, profiler_version, sub_pack_sha256, updated_at
           FROM video_linguistics`,
        )
        .all() as unknown as Array<Record<string, unknown>>;

      const nextMap = new Map<string, VideoLinguisticsRow>();
      const nextByLang: Record<"en" | "zh", VideoLinguisticsRow[]> = { en: [], zh: [] };

      for (const r of dbRows) {
        const lang = r.language === "zh" ? "zh" : r.language === "en" ? "en" : null;
        if (!lang) continue;
        const parsed: VideoLinguisticsRow = {
          videoKey: String(r.video_key),
          language: lang,
          metadataLanguage: r.metadata_language ? String(r.metadata_language) : null,
          secondaryLanguage: r.secondary_language ? String(r.secondary_language) : null,
          isBilingualMixed: Number(r.is_bilingual_mixed ?? 0) === 1,
          scaleId: lang === "en" ? "en_cefr" : "zh_hsk",
          bandCode: String(r.band_code ?? ""),
          bandIndex: Number(r.band_index ?? 3),
          difficulty01: Number(r.difficulty_0_1 ?? 0.4),
          activeSpeechSec: Number(r.active_speech_sec ?? 1),
          speechRateSpm: Number(r.speech_rate_spm ?? 0),
          durationSec: r.duration_sec !== null && r.duration_sec !== undefined ? Number(r.duration_sec) : null,
          durationTier: (String(r.duration_tier || "short") as DurationTier),
          cueCount: Number(r.cue_count ?? 0),
          cleanCueCount: Number(r.clean_cue_count ?? 0),
          tokenCount: Number(r.token_count ?? 0),
          uniqueVocabCount: Number(r.unique_vocab_count ?? 0),
          knownDictRatio: Number(r.known_dict_ratio ?? 0),
          bandHistogram: safeJsonParse<Record<string, number>>(String(r.band_histogram_json ?? "{}"), {}),
          topVocab: safeJsonParse<LinguisticVocabItem[]>(String(r.top_vocab_json ?? "[]"), []),
          patterns: safeJsonParse<LinguisticPatternItem[]>(String(r.patterns_json ?? "[]"), []),
          bestWindows: safeJsonParse<LearningWindowItem[]>(String(r.best_windows_json ?? "[]"), []),
          audioType: r.audio_type ? String(r.audio_type) : null,
          clozeEligible: Number(r.cloze_eligible ?? 0) === 1,
          clozeCandidateCount: Number(r.cloze_candidate_count ?? 0),
          profilerConfidence: Number(r.profiler_confidence ?? 0.5),
          profilerVersion: String(r.profiler_version ?? ""),
          subPackSha256: String(r.sub_pack_sha256 ?? ""),
          updatedAt: String(r.updated_at ?? ""),
        };
        nextMap.set(parsed.videoKey, parsed);
        nextByLang[lang].push(parsed);
      }

      this.db = db;
      this.rowsByKey = nextMap;
      this.rowsByLang = nextByLang;
      this.distractorPoolCache.clear();
      this.lastSignature = sig;
    } catch {
      this.close();
      this.rowsByKey.clear();
      this.rowsByLang = { en: [], zh: [] };
      this.profilerVersion = null;
      this.lastSignature = "";
    }
  }

  isAvailable(): boolean {
    this.reloadIfChanged(false);
    return this.db !== null && this.rowsByKey.size > 0;
  }

  getRow(videoKey: string): VideoLinguisticsRow | undefined {
    this.reloadIfChanged(false);
    return this.rowsByKey.get(videoKey);
  }

  getVideoLinguistics(videoKey: string): VideoLinguisticsRow | null {
    return this.getRow(videoKey) ?? null;
  }

  getVideoVocabTerms(videoKey: string): Array<{
    term: string;
    bandIndex: number;
    bandCode: string;
    count: number;
    cues: number[];
  }> {
    this.reloadIfChanged(false);
    if (!this.db) return [];
    try {
      const rows = this.db
        .prepare(
          `SELECT normalized_term, term_band_index, term_band, occurrence_count, cue_indices_json
           FROM video_vocab_index
           WHERE video_key = ?`,
        )
        .all(videoKey) as unknown as Array<{
        normalized_term: string;
        term_band_index: number;
        term_band: string;
        occurrence_count: number;
        cue_indices_json: string;
      }>;
      return rows.map((r) => ({
        term: String(r.normalized_term),
        bandIndex: Number(r.term_band_index ?? 3),
        bandCode: String(r.term_band ?? ""),
        count: Number(r.occurrence_count ?? 1),
        cues: safeJsonParse<number[]>(r.cue_indices_json, []),
      }));
    } catch {
      return [];
    }
  }

  sampleDistractorCandidates(
    language: "en" | "zh",
    bandIndex: number,
    limit = 160,
  ): string[] {
    this.reloadIfChanged(false);
    if (!this.db) return [];
    const lo = Math.max(1, Math.round(bandIndex) - 1);
    const hi = Math.min(6, Math.round(bandIndex) + 1);
    const cacheKey = `${language}:${lo}:${hi}:${limit}`;
    const cached = this.distractorPoolCache.get(cacheKey);
    if (cached) return cached;
    try {
      // Rank by cross-video document frequency so distractors are real, well-known same-band words
      // rather than alphabetical PK prefix ("a*", "一*") obscure tokens.
      const rows = this.db
        .prepare(
          `SELECT normalized_term, COUNT(*) AS doc_freq
           FROM video_vocab_index
           WHERE language = ? AND term_band_index BETWEEN ? AND ?
           GROUP BY normalized_term
           HAVING doc_freq >= 2
           ORDER BY doc_freq DESC
           LIMIT ?`,
        )
        .all(language, lo, hi, limit) as unknown as Array<{ normalized_term: string }>;
      let result = rows.map((r) => String(r.normalized_term)).filter(Boolean);
      if (result.length < 15) {
        const fallbackRows = this.db
          .prepare(
            `SELECT DISTINCT normalized_term
             FROM video_vocab_index
             WHERE language = ? AND term_band_index BETWEEN ? AND ?
             LIMIT ?`,
          )
          .all(language, lo, hi, limit) as unknown as Array<{ normalized_term: string }>;
        result = fallbackRows.map((r) => String(r.normalized_term)).filter(Boolean);
      }
      this.distractorPoolCache.set(cacheKey, result);
      return result;
    } catch {
      return [];
    }
  }

  /** Query indexed SQLite `video_vocab_index` on demand (zero permanent RAM for 500k+ postings). */
  private lookupReviewTermMatches(
    language: "en" | "zh",
    targets: readonly ReviewTargetInput[],
  ): Map<
    string,
    {
      rawScore: number;
      terms: Array<{ term: string; count: number; band: string; cues: number[] }>;
    }
  > {
    const result = new Map<
      string,
      {
        rawScore: number;
        terms: Array<{ term: string; count: number; band: string; cues: number[] }>;
      }
    >();
    if (!this.db || targets.length === 0) return result;

    const urgencyByTerm = new Map<string, number>();
    for (const item of targets) {
      const clean = normalizeReviewTerm(item.term);
      if (!clean) continue;
      const urg = clamp(item.urgency ?? 0.8, 0.1, 1.0);
      const prev = urgencyByTerm.get(clean);
      if (prev === undefined || urg > prev) {
        urgencyByTerm.set(clean, urg);
      }
    }
    const cleanTerms = [...urgencyByTerm.keys()].slice(0, 200);
    if (cleanTerms.length === 0) return result;

    const placeholders = cleanTerms.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT video_key, normalized_term, occurrence_count, term_band, cue_indices_json
         FROM video_vocab_index
         WHERE language = ? AND normalized_term IN (${placeholders})`,
      )
      .all(language, ...cleanTerms) as unknown as Array<{
      video_key: string;
      normalized_term: string;
      occurrence_count: number;
      term_band: string;
      cue_indices_json: string;
    }>;

    for (const row of rows) {
      const urg = urgencyByTerm.get(row.normalized_term) ?? 0.8;
      const cnt = Math.max(1, Number(row.occurrence_count ?? 1));
      const contrib = urg * (1 + 0.25 * Math.log(cnt));
      const cues = safeJsonParse<number[]>(row.cue_indices_json, []).slice(0, 6);
      const existing = result.get(row.video_key);
      if (existing) {
        existing.rawScore += contrib;
        existing.terms.push({
          term: row.normalized_term,
          count: cnt,
          band: row.term_band,
          cues,
        });
      } else {
        result.set(row.video_key, {
          rawScore: contrib,
          terms: [{ term: row.normalized_term, count: cnt, band: row.term_band, cues }],
        });
      }
    }
    return result;
  }

  /**
   * Build a fast per-request live learning context for `rub-reco-v3.0`.
   * Executes at most 1 SQLite lookup per active target language (`en`/`zh`), then scores
   * thousands of candidates in pure in-memory O(1) lookups (< 5ms total).
   */
  buildLiveLearningContext(params: {
    learningProfiles: readonly UserLearningLanguageProfile[];
    reviewTerms?: readonly ReviewTargetInput[];
    bandShift?: number;
    focusLanguageOverride?: "en" | "zh" | null;
  }): LiveLearningContext | null {
    this.reloadIfChanged(false);
    if (!this.isAvailable()) return null;

    const supportedProfiles = params.learningProfiles.filter(
      (lp): lp is UserLearningLanguageProfile & { code: "en" | "zh" } =>
        lp.code === "en" || lp.code === "zh",
    );
    if (supportedProfiles.length === 0) return null;

    const activeLanguages = new Set<"en" | "zh">();
    const profileByLang = new Map<"en" | "zh", UserLearningLanguageProfile>();
    const baseTargetBandByLang: Partial<Record<"en" | "zh", number>> = {};
    let preferredLanguage: "en" | "zh" | null = null;

    for (const lp of supportedProfiles) {
      activeLanguages.add(lp.code);
      profileByLang.set(lp.code, lp);
      baseTargetBandByLang[lp.code] = resolveNativeTargetBand(lp).bandIndex;
      if (lp.isPreferred) preferredLanguage = lp.code;
    }
    if (params.focusLanguageOverride && activeLanguages.has(params.focusLanguageOverride)) {
      preferredLanguage = params.focusLanguageOverride;
    }
    if (!preferredLanguage) {
      preferredLanguage = supportedProfiles[0]!.code;
    }

    const reviewTargets = params.reviewTerms ?? [];
    const hasReviewInput = reviewTargets.length > 0;
    const reviewMatchesByLang = new Map<
      "en" | "zh",
      ReturnType<LearningShadowStore["lookupReviewTermMatches"]>
    >();
    if (hasReviewInput) {
      for (const lang of activeLanguages) {
        reviewMatchesByLang.set(lang, this.lookupReviewTermMatches(lang, reviewTargets));
      }
    }

    const defaultBandShift = clamp(params.bandShift ?? 0, -1.5, 1.0);

    const scoreCandidate = (
      entry: IndexedVideo,
      psych?: VideoPsychologyProfile,
      overrideBandShift?: number,
    ): LiveLearningCandidateScore | null => {
      const ling = this.rowsByKey.get(entry.video.key);
      if (!ling || !activeLanguages.has(ling.language)) return null;

      const lp = profileByLang.get(ling.language)!;
      const baseTarget = baseTargetBandByLang[ling.language] ?? 3.0;
      const shift = overrideBandShift ?? defaultBandShift;
      const effectiveTarget = clamp(baseTarget + shift, 1.0, 6.0);
      const skills: LanguageSkillMatrix = lp.skills ?? {
        listening: "average",
        speaking: "average",
        reading: "average",
        writing: "average",
      };

      const levelFit = scoreLevelAndSpeechFit({
        ling,
        targetBand: effectiveTarget,
        listeningSkill: skills.listening,
      });

      const revHit = reviewMatchesByLang.get(ling.language)?.get(ling.videoKey);
      const rawReviewScore = revHit?.rawScore ?? 0;
      const durationNormDenom = Math.max(1, Math.sqrt(Math.max(ling.activeSpeechSec, 1) / 45));
      const reviewOverlap =
        rawReviewScore > 0
          ? Number((1 - Math.exp(-0.32 * (rawReviewScore / durationNormDenom))).toFixed(4))
          : 0;

      const { score: skillFit } = scoreSkillAlignment({ ling, skills });
      const patternRichness = Number(
        clamp(1 - Math.exp(-0.45 * ling.patterns.length), 0, 1).toFixed(4),
      );

      const rawUtility = hasReviewInput
        ? 0.4 * levelFit + 0.35 * reviewOverlap + 0.15 * skillFit + 0.1 * patternRichness
        : 0.58 * levelFit + 0.24 * skillFit + 0.18 * patternRichness;
      const confMultiplier = 0.65 + 0.35 * clamp(ling.profilerConfidence, 0, 1);
      const isPreferredLang = ling.language === preferredLanguage;
      const prefNudge = isPreferredLang ? 0.04 : 0;
      const learningUtility = Number(clamp(rawUtility * confMultiplier + prefNudge, 0, 1).toFixed(4));

      const archetype = classifyVideoArchetype(entry, psych, ling.language);
      const matchedReviewCount = revHit?.terms.length ?? 0;
      const durationMinutes =
        ling.durationSec && ling.durationSec >= 120 ? Math.max(2, Math.round(ling.durationSec / 60)) : null;
      const videoBandContinuous = 1 + ling.difficulty01 * 5;
      const isEasyConfidenceCandidate =
        archetype !== "pure_relief" &&
        ling.audioType !== "music_only" &&
        ling.profilerConfidence >= 0.55 &&
        videoBandContinuous <= baseTarget - 0.15 &&
        videoBandContinuous >= Math.max(1.0, baseTarget - 1.8);

      const langLabel = ling.language === "en" ? "EN" : "ZH";
      const badgeParts = [`${langLabel} · ${ling.bandCode}`];
      if (durationMinutes !== null) {
        badgeParts.push(`${durationMinutes}p`);
      }
      if (matchedReviewCount > 0) {
        badgeParts.push(`${matchedReviewCount} từ ôn`);
      } else if (ling.durationTier === "long") {
        badgeParts.push("Nghe sâu");
      } else if (archetype === "stealth_learning") {
        badgeParts.push("Học nhẹ");
      }

      const badge: LearningBadge = {
        language: ling.language,
        bandCode: ling.bandCode,
        archetype,
        matchedReviewCount,
        durationMinutes,
        badgeVi: badgeParts.join(" · "),
      };

      return {
        language: ling.language,
        isBilingualMixed: ling.isBilingualMixed,
        bandCode: ling.bandCode,
        bandIndex: ling.bandIndex,
        durationTier: ling.durationTier,
        learningUtility,
        levelFit,
        reviewOverlap,
        skillFit,
        matchedReviewCount,
        isPreferredLang,
        isEasyConfidenceCandidate,
        archetype,
        badge,
      };
    };

    const getVideoBandIndex = (
      videoKey: string,
    ): { language: "en" | "zh"; bandIndex: number } | null => {
      const ling = this.rowsByKey.get(videoKey);
      if (!ling || !activeLanguages.has(ling.language)) return null;
      return { language: ling.language, bandIndex: 1 + ling.difficulty01 * 5 };
    };

    const countEasyCandidates = (
      candidates: readonly IndexedVideo[],
      excludeKeys?: ReadonlySet<string>,
      watchedKeys?: ReadonlySet<string>,
      onlyLanguage?: "en" | "zh" | null,
    ): number => {
      let count = 0;
      for (const entry of candidates) {
        if (excludeKeys?.has(entry.video.key)) continue;
        if (watchedKeys?.has(entry.video.key)) continue;
        const ling = this.rowsByKey.get(entry.video.key);
        if (!ling || !activeLanguages.has(ling.language)) continue;
        if (onlyLanguage && ling.language !== onlyLanguage) continue;
        if (ling.audioType === "music_only" || ling.profilerConfidence < 0.55) continue;
        const baseTarget = baseTargetBandByLang[ling.language] ?? 3.0;
        const videoBand = 1 + ling.difficulty01 * 5;
        if (videoBand <= baseTarget - 0.15 && videoBand >= Math.max(1.0, baseTarget - 1.8)) {
          count += 1;
          if (count >= 4) return count;
        }
      }
      return count;
    };

    return {
      activeLanguages,
      preferredLanguage,
      baseTargetBandByLang,
      bandShift: defaultBandShift,
      scoreCandidate,
      getVideoBandIndex,
      countEasyCandidates,
    };
  }

  buildSupplyMatrix(warehouseStore: WarehouseStore): SupplyLanguageSummary[] {
    this.reloadIfChanged(false);
    const summaries: SupplyLanguageSummary[] = [];

    for (const lang of ["en", "zh"] as const) {
      const rows = this.rowsByLang[lang];
      const bandLabels = lang === "en" ? EN_BANDS : ZH_BANDS;
      const buckets: SupplyBandBucket[] = bandLabels.map((bandCode, idx) => ({
        bandCode,
        bandIndex: idx + 1,
        total: 0,
        micro: 0,
        short: 0,
        medium: 0,
        long: 0,
        clozeEligible: 0,
      }));
      const archetypes: Record<VideoArchetypeHint, number> = {
        pure_study: 0,
        stealth_learning: 0,
        motivation_bridge: 0,
        pure_relief: 0,
      };
      let longCount = 0;
      let clozeEligible = 0;

      for (const row of rows) {
        const idx = clamp(row.bandIndex, 1, 6) - 1;
        const bucket = buckets[idx]!;
        bucket.total += 1;
        bucket[row.durationTier] += 1;
        if (row.durationTier === "long") longCount += 1;
        if (row.clozeEligible) {
          bucket.clozeEligible += 1;
          clozeEligible += 1;
        }
        const entry = warehouseStore.getIndexedByKey(row.videoKey);
        const arch = inferVideoArchetypeHint(entry ?? undefined, row);
        archetypes[arch] += 1;
      }

      summaries.push({
        language: lang,
        scaleId: lang === "en" ? "en_cefr" : "zh_hsk",
        total: rows.length,
        longCount,
        clozeEligible,
        archetypes,
        bands: buckets,
      });
    }
    return summaries;
  }

  inspectShadow(params: {
    userId: string;
    learningProfiles: readonly UserLearningLanguageProfile[];
    warehouseStore: WarehouseStore;
    languageFilter?: "en" | "zh" | "all";
    durationFilter?: "all" | "long" | "short";
    reviewTerms?: readonly ReviewTargetInput[];
    limit?: number;
  }): LearningShadowSnapshot {
    const t0 = performance.now();
    this.reloadIfChanged(false);

    const limit = clamp(Math.floor(params.limit ?? 20), 1, 50);
    const durationFilter = params.durationFilter ?? "all";
    const profileByLang = new Map<string, UserLearningLanguageProfile>();
    for (const lp of params.learningProfiles) {
      profileByLang.set(lp.code, lp);
    }

    const preferredSupported =
      params.learningProfiles.find((p) => p.isPreferred && (p.code === "en" || p.code === "zh"))
        ?.code ??
      params.learningProfiles.find((p) => p.code === "en" || p.code === "zh")?.code ??
      "all";

    const activeLanguage: "en" | "zh" | "all" =
      params.languageFilter ?? (preferredSupported as "en" | "zh" | "all");

    const targetBandByLang: LearningShadowSnapshot["targetBandByLang"] = {};
    for (const lang of ["en", "zh"] as const) {
      const lp = profileByLang.get(lang);
      const cert = lp?.cert ?? (lang === "en" ? "IELTS" : "HSK");
      const level = lp?.level ?? (lang === "en" ? "6.0" : "3");
      const resolved = resolveNativeTargetBand({ code: lang, cert, level });
      targetBandByLang[lang] = {
        cert,
        level,
        nativeBandIndex: resolved.bandIndex,
        nativeBandLabel: resolved.bandLabel,
      };
    }

    const cleanTermsList = (params.reviewTerms ?? [])
      .map((t) => normalizeReviewTerm(t.term))
      .filter(Boolean);

    if (!this.isAvailable()) {
      return {
        available: false,
        linguisticsDbPath: this.linguisticsDbPath,
        profilerVersion: null,
        totalIndexed: 0,
        userId: params.userId,
        learningProfiles: [...params.learningProfiles],
        activeLanguage,
        durationFilter,
        targetBandByLang,
        reviewTermsUsed: cleanTermsList,
        topMatches: [],
        supplyMatrix: [],
        supplyGapsVi: [
          "Chưa có warehouse_linguistics.sqlite3 — chạy `warehouse profile-scripts` để tạo chỉ mục Stage 7.",
        ],
        latencyMs: Number((performance.now() - t0).toFixed(2)),
      };
    }

    const langsToScore: Array<"en" | "zh"> =
      activeLanguage === "all" ? ["en", "zh"] : [activeLanguage];

    const reviewMatchesByLang = new Map<
      "en" | "zh",
      ReturnType<LearningShadowStore["lookupReviewTermMatches"]>
    >();
    for (const lang of langsToScore) {
      reviewMatchesByLang.set(lang, this.lookupReviewTermMatches(lang, params.reviewTerms ?? []));
    }

    const scored: ShadowMatchItem[] = [];
    for (const lang of langsToScore) {
      const lp = profileByLang.get(lang);
      const targetBand = targetBandByLang[lang]!.nativeBandIndex;
      const skills: LanguageSkillMatrix = lp?.skills ?? {
        listening: "average",
        speaking: "average",
        reading: "average",
        writing: "average",
      };
      const revMap = reviewMatchesByLang.get(lang)!;

      for (const ling of this.rowsByLang[lang]) {
        if (durationFilter === "long" && ling.durationTier !== "long") continue;
        if (durationFilter === "short" && ling.durationTier === "long") continue;

        const entry = params.warehouseStore.getIndexedByKey(ling.videoKey);
        if (!entry) continue;

        const levelFit = scoreLevelAndSpeechFit({
          ling,
          targetBand,
          listeningSkill: skills.listening,
        });

        // Contract 3: explicit duration-normalized reviewOverlap
        const revHit = revMap.get(ling.videoKey);
        const rawReviewScore = revHit?.rawScore ?? 0;
        const durationNormDenom = Math.max(1, Math.sqrt(Math.max(ling.activeSpeechSec, 1) / 45));
        const reviewOverlap =
          rawReviewScore > 0
            ? Number((1 - Math.exp(-0.32 * (rawReviewScore / durationNormDenom))).toFixed(4))
            : 0;

        const { score: skillFit, hintsVi: skillHintsVi } = scoreSkillAlignment({
          ling,
          skills,
        });
        const patternRichness = Number(
          clamp(1 - Math.exp(-0.45 * ling.patterns.length), 0, 1).toFixed(4),
        );

        const hasReviewInput = cleanTermsList.length > 0;
        const learningUtility = hasReviewInput
          ? 0.4 * levelFit + 0.35 * reviewOverlap + 0.15 * skillFit + 0.1 * patternRichness
          : 0.58 * levelFit + 0.24 * skillFit + 0.18 * patternRichness;

        // Modest penalty for music_only or very low confidence in Shadow top list
        const confMultiplier = 0.65 + 0.35 * clamp(ling.profilerConfidence, 0, 1);
        const finalUtility = Number((learningUtility * confMultiplier).toFixed(4));

        const archetypeHint = inferVideoArchetypeHint(entry, ling);
        const matchedTerms = revHit?.terms.slice(0, 8) ?? [];
        const matchedPatterns = ling.patterns.slice(0, 5).map((p) => ({
          id: p.id,
          label: p.label,
          count: p.count,
        }));

        const badgeParts = [`${ling.bandCode}`];
        if (matchedTerms.length > 0) {
          badgeParts.push(`Ôn ${matchedTerms.length} từ`);
        }
        if (ling.durationTier === "long" && ling.durationSec) {
          badgeParts.push(`${Math.round(ling.durationSec / 60)}p`);
        }
        if (ling.patterns.length > 0 && matchedTerms.length === 0) {
          badgeParts.push(`${ling.patterns.length} mẫu câu`);
        }

        scored.push({
          rank: 0,
          videoKey: ling.videoKey,
          title: entry.video.title,
          creator: entry.video.creator,
          platform: entry.video.platform,
          primaryTopic: entry.video.primaryTopic,
          primaryTopicLabel: entry.video.primaryTopicLabel,
          durationSec: entry.video.durationSec,
          durationTier: ling.durationTier,
          language: lang,
          scaleId: ling.scaleId,
          bandCode: ling.bandCode,
          bandIndex: ling.bandIndex,
          speechRateSpm: ling.speechRateSpm,
          speechRateUnit: lang === "en" ? "WPM" : "CPM",
          activeSpeechSec: ling.activeSpeechSec,
          profilerConfidence: ling.profilerConfidence,
          clozeEligible: ling.clozeEligible,
          archetypeHint,
          learningUtility: finalUtility,
          levelFit,
          reviewOverlap,
          skillFit,
          patternRichness,
          matchedTerms,
          matchedPatterns,
          skillHintsVi,
          learningBadgeVi: badgeParts.join(" · "),
        });
      }
    }

    scored.sort((a, b) => {
      if (b.learningUtility !== a.learningUtility) return b.learningUtility - a.learningUtility;
      return b.profilerConfidence - a.profilerConfidence;
    });
    const topMatches = scored.slice(0, limit).map((item, idx) => ({
      ...item,
      rank: idx + 1,
    }));

    const supplyMatrix = this.buildSupplyMatrix(params.warehouseStore);
    const supplyGapsVi: string[] = [];
    for (const sup of supplyMatrix) {
      const target = targetBandByLang[sup.language];
      if (!target) continue;
      const targetIdx = clamp(Math.round(target.nativeBandIndex), 1, 6) - 1;
      const bandBucket = sup.bands[targetIdx];
      const langName = sup.language === "en" ? "Tiếng Anh" : "Tiếng Trung";
      if (bandBucket && bandBucket.long < 10) {
        supplyGapsVi.push(
          `${langName} bậc ${bandBucket.bandCode} (khớp ${target.cert} ${target.level}): mới có ${bandBucket.long} video dài (≥3p) và ${bandBucket.total} tổng video — nên bổ sung kênh dài qua /discovery.`,
        );
      }
      if (sup.archetypes.motivation_bridge < 15) {
        supplyGapsVi.push(
          `${langName}: nguồn video cầu nối động lực (motivation_bridge) hiện ít (${sup.archetypes.motivation_bridge} video).`,
        );
      }
    }

    return {
      available: true,
      linguisticsDbPath: this.linguisticsDbPath,
      profilerVersion: this.profilerVersion,
      totalIndexed: this.rowsByKey.size,
      userId: params.userId,
      learningProfiles: [...params.learningProfiles],
      activeLanguage,
      durationFilter,
      targetBandByLang,
      reviewTermsUsed: cleanTermsList,
      topMatches,
      supplyMatrix,
      supplyGapsVi,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
    };
  }
}
