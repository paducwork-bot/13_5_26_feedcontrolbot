import crypto from "node:crypto";
import path from "node:path";
import type {
  ClozeExerciseCard,
  ClozeOption,
  FeedSlideItem,
  OnlyDictReviewVocabItem,
  UserLearningLanguageProfile,
  WarehouseVideo,
} from "../shared/contracts.js";
import { resolveWarehouseFileAsync } from "./media.js";
import {
  type LearningShadowStore,
  resolveNativeTargetBand,
  type VideoLinguisticsRow,
} from "./reco-learning.js";
import type { LearnerSyncCacheRecord, RecoStore } from "./reco-store.js";
import { readSubtitlePackFile } from "./subtitles.js";
import type { IndexedVideo, WarehouseStore } from "./warehouse.js";
import { toSimplifiedChinese } from "./zh-simplified.js";

export const CLOZE_EXERCISE_VERSION = 1;
export const CLOZE_MIN_CONFIDENCE = 0.75;
export const CLOZE_LONG_VIDEO_THRESHOLD_SEC = 180;
export const CLOZE_CADENCE_STUDY_VIDEOS = 4;
export const CLOZE_INSTANCE_TTL_MS = 24 * 60 * 60_000;

const MUSIC_OR_AMBIENT_AUDIO = new Set(["music_only", "music", "ambient", "no_audio"]);

export const EN_CLOZE_STOPWORDS = new Set([
  "that",
  "this",
  "with",
  "from",
  "have",
  "they",
  "will",
  "would",
  "there",
  "their",
  "what",
  "about",
  "which",
  "when",
  "make",
  "like",
  "time",
  "just",
  "know",
  "take",
  "people",
  "into",
  "year",
  "your",
  "good",
  "some",
  "could",
  "them",
  "other",
  "than",
  "then",
  "look",
  "only",
  "come",
  "over",
  "think",
  "also",
  "back",
  "after",
  "work",
  "first",
  "well",
  "even",
  "want",
  "because",
  "these",
  "give",
  "most",
  "very",
  "really",
  "actually",
  "something",
  "everything",
  "anything",
  "going",
  "doing",
  "being",
]);

const FALLBACK_DISTRACTORS_EN: Record<number, readonly string[]> = {
  1: ["morning", "kitchen", "garden", "window", "market", "teacher", "family", "weather"],
  2: ["decision", "promise", "journey", "opinion", "schedule", "message", "problem", "project"],
  3: [
    "strategy",
    "evidence",
    "context",
    "challenge",
    "approach",
    "solution",
    "feedback",
    "priority",
    "capacity",
    "potential",
  ],
  4: [
    "significant",
    "framework",
    "perspective",
    "compromise",
    "consequence",
    "efficiency",
    "foundation",
    "incentive",
    "constraint",
    "hypothesis",
  ],
  5: [
    "ambiguous",
    "pragmatic",
    "resilience",
    "trajectory",
    "equilibrium",
    "disruption",
    "paradigm",
    "catalyst",
    "precedent",
    "coherence",
  ],
  6: [
    "ubiquitous",
    "ephemeral",
    "idiosyncratic",
    "recalcitrant",
    "dichotomy",
    "equivocal",
    "pernicious",
    "verisimilitude",
  ],
};

const FALLBACK_DISTRACTORS_ZH: Record<number, readonly string[]> = {
  1: ["天气", "朋友", "老师", "时候", "东西", "名字", "地方", "工作"],
  2: ["准备", "意思", "希望", "问题", "办法", "机会", "结果", "变化"],
  3: ["影响", "环境", "决定", "经验", "条件", "关系", "要求", "选择", "比较", "水平"],
  4: ["经济", "发展", "效率", "方向", "基础", "价值", "坚持", "沟通", "特点", "趋势", "观点", "适应"],
  5: ["逻辑", "平衡", "资源", "结构", "突破", "策略", "模式", "机制", "核心", "客观", "本质", "系统"],
  6: ["沉淀", "洞察", "格局", "迭代", "协同", "博弈", "瓶颈", "蜕变", "凝聚", "演绎"],
};

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function countEnglishWords(text: string): number {
  const matches = text.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g);
  return matches ? matches.length : 0;
}

export function countHanChars(text: string): number {
  const matches = text.match(/[\u4e00-\u9fff]/g);
  return matches ? matches.length : 0;
}

export function isSfxNoiseCue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^[[\](♪♫🎵🎶\s-]+$/u.test(trimmed)) return true;
  if (/^\[[^\]]+\]$/.test(trimmed)) return true;
  return false;
}

export function shuffleDeterministic<T>(items: readonly T[], seedHex: string): T[] {
  const copy = [...items];
  let seed = Number.parseInt(seedHex.slice(0, 8), 16) || 1;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

export interface TargetWordCandidate {
  term: string;
  bandIndex: number;
  bandCode: string;
  cues: number[];
  source: "onlydict_srs" | "onlydict_lookup" | "band_match";
  onlydictWordId?: string | null;
  onlydictWordStatus?: string | null;
  meaningHint?: string | null;
  phoneticHint?: string | null;
  priority: number;
}

export function extractLookupWords(cache: LearnerSyncCacheRecord | null, lang: "en" | "zh"): Set<string> {
  const out = new Set<string>();
  if (!cache?.lookupSummary) return out;
  for (const key of ["unsavedFrequentWords", "recentLookups"] as const) {
    const raw = cache.lookupSummary[key];
    if (!Array.isArray(raw)) continue;
    for (const row of raw) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      const rawLang = String(rec.sourceLanguage ?? rec.source_language ?? "")
        .trim()
        .toLowerCase()
        .split("-")[0];
      if (rawLang && rawLang !== lang) continue;
      const word = String(rec.query ?? rec.normalizedQuery ?? rec.word ?? "")
        .trim()
        .toLowerCase();
      if (word) out.add(lang === "zh" ? toSimplifiedChinese(word) : word);
    }
  }
  return out;
}

export function findSingleOccurrenceSplit(
  cueText: string,
  targetTerm: string,
  language: "en" | "zh",
): { before: string; surface: string; after: string } | null {
  if (language === "en") {
    // Allow exact lemma OR simple regular inflection (-s/-es/-ed/-ing) occurring ONCE in the cue.
    const base = escapeRegExp(targetTerm);
    const pattern = new RegExp(`\\b(${base}(?:s|es|ed|ing)?)\\b`, "gi");
    const matches = Array.from(cueText.matchAll(pattern));
    if (matches.length !== 1) return null;
    const m = matches[0]!;
    const idx = m.index ?? -1;
    if (idx < 0) return null;
    const surface = m[1] ?? targetTerm;
    return {
      before: cueText.slice(0, idx),
      surface,
      after: cueText.slice(idx + surface.length),
    };
  }

  // Simplified Chinese exact substring occurrence check
  const simpCue = toSimplifiedChinese(cueText);
  const simpTarget = toSimplifiedChinese(targetTerm);
  if (simpTarget.length < 2) return null;
  const firstIdx = simpCue.indexOf(simpTarget);
  if (firstIdx < 0) return null;
  if (simpCue.indexOf(simpTarget, firstIdx + simpTarget.length) >= 0) return null;
  return {
    before: simpCue.slice(0, firstIdx),
    surface: simpTarget,
    after: simpCue.slice(firstIdx + simpTarget.length),
  };
}

export function matchDistractorCasing(surface: string, candidate: string, language: "en" | "zh"): string {
  if (language !== "en") return candidate;
  if (surface.length > 1 && surface[0] === surface[0]!.toUpperCase() && surface.slice(1) === surface.slice(1).toLowerCase()) {
    return candidate[0]!.toUpperCase() + candidate.slice(1).toLowerCase();
  }
  return candidate.toLowerCase();
}

export function pickStrictDistractors(params: {
  language: "en" | "zh";
  targetSurface: string;
  targetLower: string;
  bandIndex: number;
  scriptVocabLower: ReadonlySet<string>;
  fullScriptLower: string;
  dbCandidates: readonly string[];
  seedHex: string;
}): string[] {
  const {
    language,
    targetSurface,
    targetLower,
    bandIndex,
    scriptVocabLower,
    fullScriptLower,
    dbCandidates,
    seedHex,
  } = params;
  const clampedBand = Math.max(1, Math.min(6, Math.round(bandIndex)));
  const fallbackPool =
    language === "en"
      ? [
          ...(FALLBACK_DISTRACTORS_EN[clampedBand] ?? []),
          ...(FALLBACK_DISTRACTORS_EN[Math.max(1, clampedBand - 1)] ?? []),
          ...(FALLBACK_DISTRACTORS_EN[Math.min(6, clampedBand + 1)] ?? []),
        ]
      : [
          ...(FALLBACK_DISTRACTORS_ZH[clampedBand] ?? []),
          ...(FALLBACK_DISTRACTORS_ZH[Math.max(1, clampedBand - 1)] ?? []),
          ...(FALLBACK_DISTRACTORS_ZH[Math.min(6, clampedBand + 1)] ?? []),
        ];

  const combined = shuffleDeterministic(
    Array.from(new Set([...dbCandidates, ...fallbackPool])),
    seedHex,
  );
  const picked: string[] = [];
  const pickedLower = new Set<string>([targetLower]);

  const isAcceptable = (raw: string, strictLength: boolean): boolean => {
    const clean = language === "zh" ? toSimplifiedChinese(raw.trim()) : raw.trim().toLowerCase();
    if (!clean || pickedLower.has(clean)) return false;
    if (language === "en") {
      if (!/^[a-z]{4,16}$/.test(clean)) return false;
      if (EN_CLOZE_STOPWORDS.has(clean)) return false;
      if (strictLength && Math.abs(clean.length - targetSurface.length) > 4) return false;
    } else {
      if (!/^[\u4e00-\u9fff]{2,4}$/.test(clean)) return false;
      if (strictLength && clean.length !== targetSurface.length) return false;
    }
    // Contract 4.2: Distractors MUST be absent from the entire video script!
    if (scriptVocabLower.has(clean)) return false;
    if (language === "en") {
      const re = new RegExp(`\\b${escapeRegExp(clean)}\\b`, "i");
      if (re.test(fullScriptLower)) return false;
    } else if (fullScriptLower.includes(clean)) {
      return false;
    }
    return true;
  };

  for (const strictLength of [true, false]) {
    for (const cand of combined) {
      if (picked.length >= 3) break;
      if (!isAcceptable(cand, strictLength)) continue;
      const clean = language === "zh" ? toSimplifiedChinese(cand.trim()) : cand.trim().toLowerCase();
      pickedLower.add(clean);
      picked.push(matchDistractorCasing(targetSurface, clean, language));
    }
    if (picked.length >= 3) break;
  }

  return picked;
}

export function isLinguisticsClozeEligible(ling: VideoLinguisticsRow | null): boolean {
  if (!ling) return false;
  if (!ling.clozeEligible) return false;
  if (ling.profilerConfidence < CLOZE_MIN_CONFIDENCE) return false;
  const audioNorm = (ling.audioType ?? "").trim().toLowerCase();
  if (audioNorm && MUSIC_OR_AMBIENT_AUDIO.has(audioNorm)) return false;
  return ling.language === "en" || ling.language === "zh";
}

export async function generateClozeExerciseForVideo(params: {
  userId: string;
  entry: IndexedVideo;
  learningProfiles: readonly UserLearningLanguageProfile[];
  learnerCache: LearnerSyncCacheRecord | null;
  learningStore: LearningShadowStore;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
  decoratedVideo?: WarehouseVideo;
  allowRecentlySeen?: boolean;
}): Promise<{ exercise: ClozeExerciseCard | null; reason: string | null }> {
  const {
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    decoratedVideo,
    allowRecentlySeen = false,
  } = params;

  const ling = learningStore.getVideoLinguistics(entry.video.key);
  if (!isLinguisticsClozeEligible(ling)) {
    return { exercise: null, reason: "video_not_cloze_eligible" };
  }
  const lang = ling!.language;

  // Read sub_pack.json strictly read-only from bundle dir
  const subPackRel = path.posix.join(
    entry.bundleRelpath.replace(/\\/g, "/"),
    "transcripts",
    "sub_pack.json",
  );
  const resolvedPack = await resolveWarehouseFileAsync(warehouseStore.warehouseDir, subPackRel);
  if (!resolvedPack) {
    return { exercise: null, reason: "sub_pack_missing" };
  }
  const pack = await readSubtitlePackFile(resolvedPack.filePath);
  if (!pack || !Array.isArray(pack.cues) || pack.cues.length === 0) {
    return { exercise: null, reason: "sub_pack_unreadable" };
  }

  const vocabRows = learningStore.getVideoVocabTerms(entry.video.key);
  if (vocabRows.length === 0) {
    return { exercise: null, reason: "vocab_index_empty" };
  }

  const scriptVocabLower = new Set<string>(vocabRows.map((v) => v.term.toLowerCase()));
  const fullScriptLower = pack.cues
    .map((c) => {
      const t = String(c.text ?? "");
      return lang === "zh" ? toSimplifiedChinese(t) : t.toLowerCase();
    })
    .join("\n");

  // Map user's target native band for this language
  const langProfile = learningProfiles.find((p) => p.code === lang);
  const targetBandIdx = langProfile
    ? resolveNativeTargetBand(langProfile).bandIndex
    : lang === "zh"
      ? 4
      : 3.5;

  // Build SRS & lookup maps from synced OnlyDict cache
  const srsByTerm = new Map<string, OnlyDictReviewVocabItem>();
  for (const item of learnerCache?.reviewVocab ?? []) {
    if (item.language !== lang) continue;
    const key = lang === "zh" ? toSimplifiedChinese(item.word.trim()) : item.word.trim().toLowerCase();
    if (key && !srsByTerm.has(key)) srsByTerm.set(key, item);
  }
  const lookupTerms = extractLookupWords(learnerCache, lang);
  const recentTargets = allowRecentlySeen
    ? new Set<string>()
    : recoStore.listRecentExerciseTargetKeys(userId, 30);

  const candidates: TargetWordCandidate[] = [];
  for (const row of vocabRows) {
    const cleanTerm = lang === "zh" ? toSimplifiedChinese(row.term) : row.term.toLowerCase();
    if (!cleanTerm || row.cues.length === 0) continue;
    if (lang === "en") {
      if (cleanTerm.length < 4 || !/^[a-z]+$/.test(cleanTerm) || EN_CLOZE_STOPWORDS.has(cleanTerm)) {
        continue;
      }
    } else {
      if (cleanTerm.length < 2 || !/^[\u4e00-\u9fff]{2,4}$/.test(cleanTerm)) continue;
    }

    const dedupeKey = `${entry.video.key}::${cleanTerm}`;
    if (!allowRecentlySeen && (recentTargets.has(dedupeKey) || recentTargets.has(`word::${cleanTerm}`))) {
      continue;
    }

    const srs = srsByTerm.get(cleanTerm);
    if (srs) {
      const statusBoost =
        srs.status === "unsure"
          ? 120
          : srs.status === "unlearned"
            ? 110
            : srs.status === "favorite"
              ? 100
              : 75;
      candidates.push({
        term: cleanTerm,
        bandIndex: row.bandIndex,
        bandCode: row.bandCode,
        cues: row.cues,
        source: "onlydict_srs",
        onlydictWordId: srs.id,
        onlydictWordStatus: srs.status,
        meaningHint: srs.meaning || null,
        phoneticHint: srs.phonetic || null,
        priority: statusBoost - Math.min(20, srs.reviewCount),
      });
      continue;
    }

    if (lookupTerms.has(cleanTerm)) {
      candidates.push({
        term: cleanTerm,
        bandIndex: row.bandIndex,
        bandCode: row.bandCode,
        cues: row.cues,
        source: "onlydict_lookup",
        priority: 90,
      });
      continue;
    }

    // Band-matched target word around the learner's target band (prefers i / i+1!)
    const dist = Math.abs(row.bandIndex - targetBandIdx);
    if (dist <= 1.6) {
      const iPlusOneBonus = row.bandIndex >= targetBandIdx && row.bandIndex <= targetBandIdx + 1 ? 8 : 0;
      candidates.push({
        term: cleanTerm,
        bandIndex: row.bandIndex,
        bandCode: row.bandCode,
        cues: row.cues,
        source: "band_match",
        priority: 55 + iPlusOneBonus - dist * 12 + Math.min(6, row.count),
      });
    }
  }

  if (candidates.length === 0) {
    return { exercise: null, reason: "no_eligible_target_words" };
  }
  candidates.sort((a, b) => b.priority - a.priority);

  const viTranslationCues = pack.translations?.vi?.cues ?? [];

  for (const cand of candidates.slice(0, 18)) {
    for (const cueIdx of cand.cues.slice(0, 12)) {
      const cue = pack.cues[cueIdx];
      if (!cue) continue;
      const rawText = String(cue.text ?? "").replace(/\s+/g, " ").trim();
      if (isSfxNoiseCue(rawText)) continue;

      // Contract 4.2: Clean 4-16 word (EN) / 6-28 Hanzi (ZH) cue gate
      if (lang === "en") {
        const wc = countEnglishWords(rawText);
        if (wc < 4 || wc > 16) continue;
      } else {
        const hc = countHanChars(rawText);
        if (hc < 6 || hc > 28) continue;
      }

      const split = findSingleOccurrenceSplit(rawText, cand.term, lang);
      if (!split) continue;

      const instanceId = `ex_${crypto.randomBytes(12).toString("hex")}`;
      const dbDistractors = learningStore.sampleDistractorCandidates(lang, cand.bandIndex, 80);
      const distractors = pickStrictDistractors({
        language: lang,
        targetSurface: split.surface,
        targetLower: cand.term,
        bandIndex: cand.bandIndex,
        scriptVocabLower,
        fullScriptLower,
        dbCandidates: dbDistractors,
        seedHex: instanceId.slice(3),
      });
      if (distractors.length < 3) continue;

      const rawOptions = shuffleDeterministic(
        [
          { isCorrect: true, text: split.surface },
          ...distractors.slice(0, 3).map((d) => ({ isCorrect: false, text: d })),
        ],
        crypto.createHash("sha256").update(instanceId, "utf8").digest("hex"),
      );
      const optionIds = ["a", "b", "c", "d"] as const;
      let correctOptionId = "a";
      const options: ClozeOption[] = rawOptions.map((opt, idx) => {
        const id = optionIds[idx]!;
        if (opt.isCorrect) correctOptionId = id;
        return { id, text: opt.text };
      });

      const viCue = viTranslationCues[cueIdx];
      const translationVi =
        typeof viCue === "string"
          ? viCue.trim() || null
          : viCue && typeof viCue === "object" && "text" in viCue
            ? String((viCue as { text?: unknown }).text ?? "").trim() || null
            : null;

      const fullSentence = lang === "zh" ? toSimplifiedChinese(rawText) : rawText;
      const startSec = Math.max(0, Number(cue.start ?? 0) || 0);
      const endSec = Math.max(startSec + 0.8, Number(cue.end ?? startSec + 2.5) || startSec + 2.5);
      const expiresAt = new Date(Date.now() + CLOZE_INSTANCE_TTL_MS).toISOString();
      const videoMeta = decoratedVideo ?? entry.video;

      const hintParts: string[] = [];
      if (cand.phoneticHint) hintParts.push(cand.phoneticHint);
      if (cand.bandCode) hintParts.push(cand.bandCode);
      const targetWordHint = hintParts.length > 0 ? hintParts.join(" · ") : null;

      const card: ClozeExerciseCard = {
        instanceId,
        exerciseVersion: CLOZE_EXERCISE_VERSION,
        kind: "cloze",
        language: lang,
        bandCode: ling!.bandCode,
        sourceVideoKey: entry.video.key,
        sourceVideoTitle: videoMeta.title,
        sourceVideoCreator: videoMeta.creator,
        sourceVideoPosterUrl: videoMeta.posterUrl,
        sourceVideoUrl: videoMeta.videoUrl,
        sourceVideoDurationSec: videoMeta.durationSec,
        cueIndex: cueIdx,
        cueStartSec: Number(startSec.toFixed(2)),
        cueEndSec: Number(endSec.toFixed(2)),
        sentenceBefore: split.before,
        sentenceAfter: split.after,
        translationVi,
        targetWordHint,
        targetSource: cand.source,
        options,
        expiresAt,
      };

      recoStore.createExerciseInstance({
        instanceId,
        userId,
        exerciseVersion: CLOZE_EXERCISE_VERSION,
        language: lang,
        bandCode: ling!.bandCode,
        sourceVideoKey: entry.video.key,
        cueIndex: cueIdx,
        targetWord: split.surface,
        onlydictWordId: cand.onlydictWordId ?? null,
        onlydictWordStatus: cand.onlydictWordStatus ?? null,
        correctOptionId,
        fullSentence,
        translationVi,
        card,
        expiresAt,
      });

      return { exercise: card, reason: null };
    }
  }

  return { exercise: null, reason: "no_clean_single_occurrence_cue" };
}

export async function interleaveExercisesIntoFeed(params: {
  userId: string;
  entries: ReadonlyArray<{ entry: IndexedVideo; video: WarehouseVideo }>;
  learningStore: LearningShadowStore | null;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
}): Promise<{ slides: FeedSlideItem[]; cooldownVideos: number }> {
  const { userId, entries, learningStore, recoStore, warehouseStore } = params;
  const videoSlides: FeedSlideItem[] = entries.map((item) => ({
    kind: "video",
    id: `video:${item.video.key}`,
    video: item.video,
  }));

  if (!learningStore || entries.length < 2) {
    return { slides: videoSlides, cooldownVideos: 0 };
  }

  const cooldown = recoStore.isExerciseOnCooldown(userId);
  if (cooldown.active) {
    return { slides: videoSlides, cooldownVideos: cooldown.remainingVideos };
  }

  const profile = recoStore.ensureProfile(userId);
  const learnerCache = recoStore.getLearnerSyncCache(userId);
  const exerciseState = recoStore.getExerciseState(userId);
  const preferredLangs = new Set<string>(
    profile.learningProfiles
      .filter((p) => p.code === "en" || p.code === "zh")
      .map((p) => p.code),
  );

  // MVP cadence: 1 Cloze per 4-5 study videos (insert at most 1 per page, NEVER after a > 3 min video!)
  // Start around index 2-3 on fresh sessions so learners encounter their first card after 3-4 clips.
  const minIndexForInsert =
    exerciseState.videosSinceLastExercise >= CLOZE_CADENCE_STUDY_VIDEOS ? 1 : 2;
  const maxIndexForInsert = Math.min(entries.length - 1, Math.max(minIndexForInsert + 5, 8));

  let chosenIndex = -1;
  let generatedCard: ClozeExerciseCard | null = null;

  for (let i = minIndexForInsert; i <= maxIndexForInsert; i += 1) {
    const item = entries[i]!;
    // Anh Đức's rule: Long videos (> 3 min) only surface Cloze AFTER finishing/pausing, never inline mid-scroll!
    if (
      item.video.durationSec !== null &&
      item.video.durationSec >= CLOZE_LONG_VIDEO_THRESHOLD_SEC
    ) {
      continue;
    }
    const ling = learningStore.getVideoLinguistics(item.entry.video.key);
    if (!isLinguisticsClozeEligible(ling)) continue;
    if (preferredLangs.size > 0 && !preferredLangs.has(ling!.language)) continue;

    const gen = await generateClozeExerciseForVideo({
      userId,
      entry: item.entry,
      learningProfiles: profile.learningProfiles,
      learnerCache,
      learningStore,
      recoStore,
      warehouseStore,
      decoratedVideo: item.video,
    });
    if (gen.exercise) {
      chosenIndex = i;
      generatedCard = gen.exercise;
      break;
    }
  }

  if (!generatedCard || chosenIndex < 0) {
    return { slides: videoSlides, cooldownVideos: 0 };
  }

  const merged: FeedSlideItem[] = [];
  for (let i = 0; i < videoSlides.length; i += 1) {
    merged.push(videoSlides[i]!);
    if (i === chosenIndex) {
      merged.push({
        kind: "exercise",
        id: `exercise:${generatedCard.instanceId}`,
        exercise: generatedCard,
      });
    }
  }
  return { slides: merged, cooldownVideos: 0 };
}
