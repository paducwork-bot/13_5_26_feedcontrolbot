import crypto from "node:crypto";
import path from "node:path";
import type {
  ClozeExerciseCard,
  ClozeOption,
  ExerciseKind,
  ExerciseSurface,
  FeedSlideItem,
  FocusLanguage,
  LearningMode,
  OnlyDictReviewVocabItem,
  UserLearningLanguageProfile,
  WarehouseVideo,
} from "../shared/contracts.js";
import { resolveWarehouseFileAsync } from "./media.js";
import {
  CLOZE_CADENCE_STUDY_VIDEOS,
  CLOZE_EXERCISE_VERSION,
  CLOZE_INSTANCE_TTL_MS,
  CLOZE_LONG_VIDEO_THRESHOLD_SEC,
  countEnglishWords,
  countHanChars,
  EN_CLOZE_STOPWORDS,
  escapeRegExp,
  extractLookupWords,
  findSingleOccurrenceSplit,
  isLinguisticsClozeEligible,
  isSfxNoiseCue,
  matchDistractorCasing,
  pickStrictDistractors,
  shuffleDeterministic,
  type TargetWordCandidate,
} from "./reco-cloze.js";
import {
  type LearningShadowStore,
  resolveNativeTargetBand,
  type VideoLinguisticsRow,
} from "./reco-learning.js";
import type { LearnerSyncCacheRecord, RecoStore } from "./reco-store.js";
import { readSubtitlePackFile } from "./subtitles.js";
import type { IndexedVideo, WarehouseStore } from "./warehouse.js";
import { toSimplifiedChinese } from "./zh-simplified.js";

type RawSubtitlePackFile = NonNullable<Awaited<ReturnType<typeof readSubtitlePackFile>>>;
type SubtitlePackFile = RawSubtitlePackFile & {
  cues: NonNullable<RawSubtitlePackFile["cues"]>;
};

const MID_VIDEO_MIN_DURATION_SEC = 90;
const MID_VIDEO_MIN_FOCUS_SCORE = 55;
const MID_VIDEO_MIN_INTENSITY = 0.25;
const MID_VIDEO_LONG_SPACING_SEC = 180;
const MID_VIDEO_MEDIUM_SPACING_SEC = 95;
const RECALL_PAIR_MIN_FOCUS_SCORE = 65;
const RECALL_PAIR_MIN_INTENSITY = 0.35;

interface PatternMarkerSpec {
  readonly markers: readonly string[];
  readonly distractors: readonly string[];
}

const PATTERN_MARKER_SPECS: Record<string, PatternMarkerSpec> = {
  "en:connector_contrast": {
    markers: ["however", "although", "despite", "whereas", "nevertheless", "even though"],
    distractors: ["therefore", "moreover", "meanwhile", "otherwise", "consequently", "furthermore"],
  },
  "en:connector_cause_effect": {
    markers: ["therefore", "consequently", "as a result", "because of", "due to", "hence", "thus"],
    distractors: ["however", "although", "despite", "whereas", "meanwhile", "nevertheless"],
  },
  "en:phrasal_verb_core": {
    markers: [
      "figure out",
      "come up with",
      "end up",
      "turn out",
      "give up",
      "carry out",
      "break down",
      "find out",
      "point out",
      "take over",
      "put off",
      "work out",
      "run into",
    ],
    distractors: [
      "bring about",
      "set aside",
      "fall apart",
      "call off",
      "look into",
      "stand out",
      "hold back",
      "pass away",
    ],
  },
  "en:academic_hedging": {
    markers: ["tend to", "arguably", "significantly", "suggests that", "presumably", "substantially"],
    distractors: ["rarely", "barely", "randomly", "narrowly", "roughly", "merely"],
  },
  "en:conditional_hypothetical": {
    markers: ["unless", "provided that", "as long as", "even if", "would have"],
    distractors: ["meanwhile", "instead of", "regardless of", "according to", "prior to"],
  },
  "en:used_to_habit": {
    markers: ["used to"],
    distractors: ["supposed to", "about to", "willing to", "likely to"],
  },
  "en:modal_past": {
    markers: ["could have", "should have", "would have", "might have", "must have"],
    distractors: ["could have", "should have", "would have", "might have", "must have"],
  },
  "zh:suiran_danshi": {
    markers: ["虽然", "但是", "可是"],
    distractors: ["因为", "所以", "如果", "只要", "不仅", "而且"],
  },
  "zh:yinwei_suoyi": {
    markers: ["因为", "所以", "因此"],
    distractors: ["虽然", "但是", "如果", "即使", "无论", "不但"],
  },
  "zh:ruguo_jiu": {
    markers: ["如果", "要是", "假如"],
    distractors: ["虽然", "因为", "即使", "无论", "只有", "既然"],
  },
  "zh:zhiyou_cai": {
    markers: ["只有"],
    distractors: ["只要", "如果", "即使", "虽然", "无论", "既然"],
  },
  "zh:zhiyao_jiu": {
    markers: ["只要"],
    distractors: ["只有", "即使", "虽然", "因为", "无论", "既然"],
  },
  "zh:jishi_ye": {
    markers: ["即使", "就算", "哪怕"],
    distractors: ["如果", "因为", "只要", "只有", "虽然", "既然"],
  },
  "zh:wulun_dou": {
    markers: ["无论", "不管"],
    distractors: ["如果", "虽然", "因为", "只有", "即使", "既然"],
  },
  "zh:budan_erqie": {
    markers: ["不但", "不仅", "而且"],
    distractors: ["虽然", "但是", "因为", "所以", "如果", "即使"],
  },
  "zh:yibian_yibian": {
    markers: ["一边"],
    distractors: ["一直", "已经", "一定", "原来", "终于"],
  },
};

interface LoadedVideoExerciseContext {
  ling: VideoLinguisticsRow;
  lang: FocusLanguage;
  pack: SubtitlePackFile;
  viTranslationCues: unknown[];
  scriptVocabLower: Set<string>;
  fullScriptLower: string;
  candidates: TargetWordCandidate[];
  videoMeta: WarehouseVideo;
  getDbDistractors: (bandIndex: number) => string[];
}

interface DraftExercise {
  card: ClozeExerciseCard;
  correctOptionId: string;
  targetWord: string;
  targetLower: string;
  onlydictWordId: string | null;
  onlydictWordStatus: string | null;
  fullSentence: string;
  translationVi: string | null;
  answerPayload?: unknown;
}

function readViTranslation(viTranslationCues: readonly unknown[], cueIdx: number): string | null {
  const viCue = viTranslationCues[cueIdx];
  if (typeof viCue === "string") return viCue.trim() || null;
  if (viCue && typeof viCue === "object" && "text" in viCue) {
    return String((viCue as { text?: unknown }).text ?? "").trim() || null;
  }
  return null;
}

function isCleanCueText(rawText: string, lang: FocusLanguage): boolean {
  if (isSfxNoiseCue(rawText)) return false;
  if (lang === "en") {
    const wc = countEnglishWords(rawText);
    return wc >= 4 && wc <= 16;
  }
  const hc = countHanChars(rawText);
  return hc >= 6 && hc <= 28;
}

function hasCleanCueBoundary(
  pack: SubtitlePackFile,
  cueIdx: number,
  rawText: string,
): boolean {
  if (/[.!?。！？…]["”’)]?$/.test(rawText)) return true;
  const cur = pack.cues[cueIdx];
  const next = pack.cues[cueIdx + 1];
  if (!cur) return false;
  if (!next) return true;
  const gap = Number(next.start ?? 0) - Number(cur.end ?? 0);
  if (Number.isFinite(gap) && gap >= 0.25) return true;
  const curDur = Number(cur.end ?? 0) - Number(cur.start ?? 0);
  return Number.isFinite(curDur) && curDur >= 1.4;
}

async function loadVideoExerciseContext(params: {
  userId: string;
  entry: IndexedVideo;
  learningProfiles: readonly UserLearningLanguageProfile[];
  learnerCache: LearnerSyncCacheRecord | null;
  learningStore: LearningShadowStore;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
  decoratedVideo?: WarehouseVideo;
  requiredLanguage?: FocusLanguage | null;
  surface: ExerciseSurface;
  allowRecentlySeen?: boolean;
}): Promise<{ ctx: LoadedVideoExerciseContext | null; reason: string | null }> {
  const {
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    decoratedVideo,
    requiredLanguage = null,
    surface,
    allowRecentlySeen = false,
  } = params;

  const ling = learningStore.getVideoLinguistics(entry.video.key);
  if (!isLinguisticsClozeEligible(ling)) {
    return { ctx: null, reason: "video_not_cloze_eligible" };
  }
  const lang = ling!.language;
  if (requiredLanguage && lang !== requiredLanguage) {
    return { ctx: null, reason: "language_mismatch" };
  }

  const subPackRel = path.posix.join(
    entry.bundleRelpath.replace(/\\/g, "/"),
    "transcripts",
    "sub_pack.json",
  );
  const resolvedPack = await resolveWarehouseFileAsync(warehouseStore.warehouseDir, subPackRel);
  if (!resolvedPack) {
    return { ctx: null, reason: "sub_pack_missing" };
  }
  const pack = await readSubtitlePackFile(resolvedPack.filePath);
  if (!pack || !Array.isArray(pack.cues) || pack.cues.length === 0) {
    return { ctx: null, reason: "sub_pack_unreadable" };
  }

  const vocabRows = learningStore.getVideoVocabTerms(entry.video.key);
  if (vocabRows.length === 0) {
    return { ctx: null, reason: "vocab_index_empty" };
  }

  const scriptVocabLower = new Set<string>(vocabRows.map((v) => v.term.toLowerCase()));
  const fullScriptLower = pack.cues
    .map((c) => {
      const t = String(c.text ?? "");
      return lang === "zh" ? toSimplifiedChinese(t) : t.toLowerCase();
    })
    .join("\n");

  const langProfile = learningProfiles.find((p) => p.code === lang);
  const targetBandIdx = langProfile
    ? resolveNativeTargetBand(langProfile).bandIndex
    : lang === "zh"
      ? 4
      : 3.5;

  const srsByTerm = new Map<string, OnlyDictReviewVocabItem>();
  for (const item of learnerCache?.reviewVocab ?? []) {
    if (item.language !== lang) continue;
    const key =
      lang === "zh" ? toSimplifiedChinese(item.word.trim()) : item.word.trim().toLowerCase();
    if (key && !srsByTerm.has(key)) srsByTerm.set(key, item);
  }
  const lookupTerms = extractLookupWords(learnerCache, lang);
  const recentTargets = allowRecentlySeen
    ? new Set<string>()
    : recoStore.listRecentExerciseTargetKeys(userId, 30, { language: lang, surface });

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
        priority: 95,
      });
      continue;
    }

    const dist = Math.abs(row.bandIndex - targetBandIdx);
    if (dist <= 1.8) {
      const iPlusOneBonus =
        row.bandIndex >= targetBandIdx && row.bandIndex <= targetBandIdx + 1 ? 8 : 0;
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

  candidates.sort((a, b) => b.priority - a.priority);
  const distractorCache = new Map<number, string[]>();
  const getDbDistractors = (bandIndex: number): string[] => {
    const key = Math.max(1, Math.min(6, Math.round(bandIndex)));
    let list = distractorCache.get(key);
    if (!list) {
      list = learningStore.sampleDistractorCandidates(lang, key, 80);
      distractorCache.set(key, list);
    }
    return list;
  };

  const validatedPack: SubtitlePackFile = { ...pack, cues: pack.cues };
  return {
    ctx: {
      ling: ling!,
      lang,
      pack: validatedPack,
      viTranslationCues: pack.translations?.vi?.cues ?? [],
      scriptVocabLower,
      fullScriptLower,
      candidates,
      videoMeta: decoratedVideo ?? entry.video,
      getDbDistractors,
    },
    reason: null,
  };
}

function buildOptionSet(
  instanceId: string,
  correctText: string,
  distractors: readonly string[],
): { options: ClozeOption[]; correctOptionId: string } {
  const rawOptions = shuffleDeterministic(
    [
      { isCorrect: true, text: correctText },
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
  return { options, correctOptionId };
}

function buildVocabDraftForCue(params: {
  ctx: LoadedVideoExerciseContext;
  cand: TargetWordCandidate;
  cueIdx: number;
  kind: ExerciseKind;
  surface: ExerciseSurface;
  promptTitleVi?: string | null;
  patternLabel?: string | null;
  hidePromptTextBeforeAnswer?: boolean;
  triggerAtSec?: number | null;
  padAudioSec?: number;
}): DraftExercise | null {
  const {
    ctx,
    cand,
    cueIdx,
    kind,
    surface,
    promptTitleVi = null,
    patternLabel = null,
    hidePromptTextBeforeAnswer = false,
    triggerAtSec = null,
    padAudioSec = 0,
  } = params;
  const cue = ctx.pack.cues[cueIdx];
  if (!cue) return null;
  const rawText = String(cue.text ?? "").replace(/\s+/g, " ").trim();
  if (!isCleanCueText(rawText, ctx.lang)) return null;

  const split = findSingleOccurrenceSplit(rawText, cand.term, ctx.lang);
  if (!split) return null;

  const instanceId = `ex_${crypto.randomBytes(12).toString("hex")}`;
  const distractors = pickStrictDistractors({
    language: ctx.lang,
    targetSurface: split.surface,
    targetLower: cand.term,
    bandIndex: cand.bandIndex,
    scriptVocabLower: ctx.scriptVocabLower,
    fullScriptLower: ctx.fullScriptLower,
    dbCandidates: ctx.getDbDistractors(cand.bandIndex),
    seedHex: instanceId.slice(3),
  });
  if (distractors.length < 3) return null;

  const { options, correctOptionId } = buildOptionSet(instanceId, split.surface, distractors);
  const translationVi = readViTranslation(ctx.viTranslationCues, cueIdx);
  const fullSentence = ctx.lang === "zh" ? toSimplifiedChinese(rawText) : rawText;
  const rawStart = Math.max(0, Number(cue.start ?? 0) || 0);
  const rawEnd = Math.max(rawStart + 0.8, Number(cue.end ?? rawStart + 2.5) || rawStart + 2.5);
  const startSec = Math.max(0, rawStart - padAudioSec);
  const endSec = rawEnd + padAudioSec;
  const expiresAt = new Date(Date.now() + CLOZE_INSTANCE_TTL_MS).toISOString();

  const hintParts: string[] = [];
  if (cand.phoneticHint) hintParts.push(cand.phoneticHint);
  if (cand.bandCode) hintParts.push(cand.bandCode);
  const targetWordHint = hintParts.length > 0 ? hintParts.join(" · ") : null;

  const card: ClozeExerciseCard = {
    instanceId,
    exerciseVersion: CLOZE_EXERCISE_VERSION,
    kind,
    surface,
    promptTitleVi,
    patternLabel,
    hidePromptTextBeforeAnswer: hidePromptTextBeforeAnswer || undefined,
    triggerAtSec: triggerAtSec !== null ? Number(triggerAtSec.toFixed(2)) : null,
    language: ctx.lang,
    bandCode: ctx.ling.bandCode,
    sourceVideoKey: ctx.videoMeta.key,
    sourceVideoTitle: ctx.videoMeta.title,
    sourceVideoCreator: ctx.videoMeta.creator,
    sourceVideoPosterUrl: ctx.videoMeta.posterUrl,
    sourceVideoUrl: ctx.videoMeta.videoUrl,
    sourceVideoDurationSec: ctx.videoMeta.durationSec,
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

  return {
    card,
    correctOptionId,
    targetWord: split.surface,
    targetLower: cand.term,
    onlydictWordId: cand.onlydictWordId ?? null,
    onlydictWordStatus: cand.onlydictWordStatus ?? null,
    fullSentence,
    translationVi,
  };
}

function findPhraseSingleOccurrenceSplit(
  cueText: string,
  marker: string,
  language: FocusLanguage,
): { before: string; surface: string; after: string } | null {
  if (language === "en") {
    const escaped = escapeRegExp(marker).replace(/\s+/g, "\\s+");
    const pattern = new RegExp(`\\b(${escaped})\\b`, "gi");
    const matches = Array.from(cueText.matchAll(pattern));
    if (matches.length !== 1) return null;
    const m = matches[0]!;
    const idx = m.index ?? -1;
    if (idx < 0) return null;
    const surface = m[1] ?? marker;
    return {
      before: cueText.slice(0, idx),
      surface,
      after: cueText.slice(idx + surface.length),
    };
  }
  const simpCue = toSimplifiedChinese(cueText);
  const simpMarker = toSimplifiedChinese(marker);
  const firstIdx = simpCue.indexOf(simpMarker);
  if (firstIdx < 0) return null;
  if (simpCue.indexOf(simpMarker, firstIdx + simpMarker.length) >= 0) return null;
  return {
    before: simpCue.slice(0, firstIdx),
    surface: simpMarker,
    after: simpCue.slice(firstIdx + simpMarker.length),
  };
}

function buildPatternClozeDraft(
  ctx: LoadedVideoExerciseContext,
  excludedCueIndex: number,
  excludedTargetLower: string,
): DraftExercise | null {
  const patterns = ctx.ling.patterns ?? [];
  if (patterns.length === 0) return null;

  // Prefer patterns with explicit connector/structure markers first
  const orderedPatterns = [...patterns].sort((a, b) => {
    const aHasSpec = PATTERN_MARKER_SPECS[a.id] ? 1 : 0;
    const bHasSpec = PATTERN_MARKER_SPECS[b.id] ? 1 : 0;
    if (aHasSpec !== bHasSpec) return bHasSpec - aHasSpec;
    return b.count - a.count;
  });

  // Pass 1: explicit grammar/connector marker blanking
  for (const pat of orderedPatterns) {
    const spec = PATTERN_MARKER_SPECS[pat.id];
    if (!spec) continue;
    for (const cueIdx of pat.cues.slice(0, 8)) {
      if (cueIdx === excludedCueIndex) continue;
      const cue = ctx.pack.cues[cueIdx];
      if (!cue) continue;
      const rawText = String(cue.text ?? "").replace(/\s+/g, " ").trim();
      if (!isCleanCueText(rawText, ctx.lang)) continue;
      const lowerCue = ctx.lang === "zh" ? toSimplifiedChinese(rawText) : rawText.toLowerCase();

      for (const marker of spec.markers) {
        const cleanMarker = ctx.lang === "zh" ? toSimplifiedChinese(marker) : marker.toLowerCase();
        if (cleanMarker === excludedTargetLower) continue;
        const split = findPhraseSingleOccurrenceSplit(rawText, marker, ctx.lang);
        if (!split) continue;

        const instanceId = `ex_${crypto.randomBytes(12).toString("hex")}`;
        const distractorPool = shuffleDeterministic(
          spec.distractors.filter((d) => {
            const cleanD = ctx.lang === "zh" ? toSimplifiedChinese(d) : d.toLowerCase();
            if (cleanD === cleanMarker) return false;
            return !lowerCue.includes(cleanD);
          }),
          instanceId.slice(3),
        ).map((d) => matchDistractorCasing(split.surface, d, ctx.lang));

        if (distractorPool.length < 3) continue;

        const { options, correctOptionId } = buildOptionSet(instanceId, split.surface, distractorPool);
        const translationVi = readViTranslation(ctx.viTranslationCues, cueIdx);
        const fullSentence = ctx.lang === "zh" ? toSimplifiedChinese(rawText) : rawText;
        const startSec = Math.max(0, Number(cue.start ?? 0) || 0);
        const endSec = Math.max(startSec + 0.8, Number(cue.end ?? startSec + 2.5) || startSec + 2.5);
        const expiresAt = new Date(Date.now() + CLOZE_INSTANCE_TTL_MS).toISOString();

        const card: ClozeExerciseCard = {
          instanceId,
          exerciseVersion: CLOZE_EXERCISE_VERSION,
          kind: "pattern_cloze",
          surface: "post_video_recall",
          promptTitleVi: "Điền cấu trúc ngữ pháp vừa xuất hiện trong video",
          patternLabel: pat.label,
          language: ctx.lang,
          bandCode: ctx.ling.bandCode,
          sourceVideoKey: ctx.videoMeta.key,
          sourceVideoTitle: ctx.videoMeta.title,
          sourceVideoCreator: ctx.videoMeta.creator,
          sourceVideoPosterUrl: ctx.videoMeta.posterUrl,
          sourceVideoUrl: ctx.videoMeta.videoUrl,
          sourceVideoDurationSec: ctx.videoMeta.durationSec,
          cueIndex: cueIdx,
          cueStartSec: Number(startSec.toFixed(2)),
          cueEndSec: Number(endSec.toFixed(2)),
          sentenceBefore: split.before,
          sentenceAfter: split.after,
          translationVi,
          targetWordHint: pat.label,
          targetSource: "band_match",
          options,
          expiresAt,
        };
        return {
          card,
          correctOptionId,
          targetWord: split.surface,
          targetLower: cleanMarker,
          onlydictWordId: null,
          onlydictWordStatus: null,
          fullSentence,
          translationVi,
        };
      }
    }
  }

  // Pass 2: vocabulary blank inside a pattern-bearing cue (e.g. chengyu_4char, passive_voice, ba_construction)
  const patternCueLabel = new Map<number, string>();
  for (const pat of orderedPatterns) {
    for (const cueIdx of pat.cues) {
      if (cueIdx !== excludedCueIndex && !patternCueLabel.has(cueIdx)) {
        patternCueLabel.set(cueIdx, pat.label);
      }
    }
  }
  for (const cand of ctx.candidates.slice(0, 20)) {
    if (cand.term === excludedTargetLower) continue;
    for (const cueIdx of cand.cues) {
      const label = patternCueLabel.get(cueIdx);
      if (!label) continue;
      const draft = buildVocabDraftForCue({
        ctx,
        cand,
        cueIdx,
        kind: "pattern_cloze",
        surface: "post_video_recall",
        promptTitleVi: "Điền từ khóa trong cấu trúc câu vừa học",
        patternLabel: label,
      });
      if (draft) return draft;
    }
  }
  return null;
}

function buildListeningCheckDraft(
  ctx: LoadedVideoExerciseContext,
  excludedCueIndex: number,
  excludedTargetLower: string,
): DraftExercise | null {
  if (!ctx.videoMeta.videoUrl) return null;
  for (const cand of ctx.candidates.slice(0, 20)) {
    if (cand.term === excludedTargetLower) continue;
    for (const cueIdx of cand.cues.slice(0, 12)) {
      if (cueIdx === excludedCueIndex) continue;
      const draft = buildVocabDraftForCue({
        ctx,
        cand,
        cueIdx,
        kind: "listening_check",
        surface: "post_video_recall",
        promptTitleVi: "Nghe lại đoạn câu và chọn đúng từ bạn nghe được",
        hidePromptTextBeforeAnswer: true,
        padAudioSec: 0.25,
      });
      if (draft) return draft;
    }
  }
  return null;
}

export function splitSentenceIntoChunks(sentence: string, language: FocusLanguage): string[] | null {
  const clean = (language === "zh" ? toSimplifiedChinese(sentence) : sentence)
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;

  if (language === "en") {
    const words = clean.split(" ").filter((w) => w.length > 0);
    if (words.length < 6 || words.length > 15) return null;
    const chunkCount = words.length >= 11 ? 5 : 4;
    const chunks: string[] = [];
    let cursor = 0;
    for (let i = 0; i < chunkCount; i += 1) {
      const remainingWords = words.length - cursor;
      const remainingChunks = chunkCount - i;
      const take = Math.ceil(remainingWords / remainingChunks);
      chunks.push(words.slice(cursor, cursor + take).join(" "));
      cursor += take;
    }
    const unique = new Set(chunks.map((c) => c.toLowerCase()));
    if (chunks.length < 3 || unique.size !== chunks.length) return null;
    return chunks;
  }

  // ZH: split by clauses first, then evenly balance Hanzi segments into 4-5 chunks
  const hanCount = countHanChars(clean);
  if (hanCount < 8 || hanCount > 28) return null;
  const rawClauses = clean
    .split(/(?<=[，,、；;！？!?。])/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let chunks: string[];
  if (rawClauses.length >= 3 && rawClauses.length <= 5 && rawClauses.every((c) => c.length >= 2)) {
    chunks = rawClauses;
  } else {
    const chars = Array.from(clean.replace(/\s+/g, ""));
    const chunkCount = chars.length >= 16 ? 5 : 4;
    chunks = [];
    let cursor = 0;
    for (let i = 0; i < chunkCount; i += 1) {
      const remainingChars = chars.length - cursor;
      const remainingChunks = chunkCount - i;
      const take = Math.ceil(remainingChars / remainingChunks);
      chunks.push(chars.slice(cursor, cursor + take).join(""));
      cursor += take;
    }
  }
  const unique = new Set(chunks);
  if (chunks.length < 3 || unique.size !== chunks.length) return null;
  return chunks;
}

function buildChunkOrderDraft(
  ctx: LoadedVideoExerciseContext,
  excludedCueIndex: number,
  excludedTargetLower: string,
): DraftExercise | null {
  // Prioritize cues containing a target vocab word distinct from Slide 1
  const candidateCues: Array<{ cueIdx: number; targetWord: string; source: TargetWordCandidate["source"] }> = [];
  const seenCues = new Set<number>([excludedCueIndex]);

  for (const cand of ctx.candidates.slice(0, 18)) {
    if (cand.term === excludedTargetLower) continue;
    for (const cueIdx of cand.cues.slice(0, 6)) {
      if (seenCues.has(cueIdx)) continue;
      seenCues.add(cueIdx);
      candidateCues.push({ cueIdx, targetWord: cand.term, source: cand.source });
    }
  }
  // Fallback: scan clean cues from the subtitle pack
  for (let idx = 0; idx < ctx.pack.cues.length && candidateCues.length < 30; idx += 1) {
    if (seenCues.has(idx)) continue;
    seenCues.add(idx);
    candidateCues.push({ cueIdx: idx, targetWord: "sentence_order", source: "band_match" });
  }

  for (const item of candidateCues) {
    const cue = ctx.pack.cues[item.cueIdx];
    if (!cue) continue;
    const rawText = String(cue.text ?? "").replace(/\s+/g, " ").trim();
    if (isSfxNoiseCue(rawText)) continue;
    const parts = splitSentenceIntoChunks(rawText, ctx.lang);
    if (!parts) continue;

    const instanceId = `ex_${crypto.randomBytes(12).toString("hex")}`;
    const orderedChunks: ClozeOption[] = parts.map((text, idx) => ({
      id: `c${idx + 1}`,
      text,
    }));
    const correctOrder = orderedChunks.map((c) => c.id);
    let shuffled = shuffleDeterministic(
      orderedChunks,
      crypto.createHash("sha256").update(instanceId, "utf8").digest("hex"),
    );
    // Guarantee shuffled chunks are NEVER already in exact solved order
    if (shuffled.every((c, idx) => c.id === correctOrder[idx]) && shuffled.length >= 2) {
      shuffled = [...shuffled.slice(1), shuffled[0]!];
    }

    const translationVi = readViTranslation(ctx.viTranslationCues, item.cueIdx);
    const fullSentence = ctx.lang === "zh" ? toSimplifiedChinese(rawText) : rawText;
    const startSec = Math.max(0, Number(cue.start ?? 0) || 0);
    const endSec = Math.max(startSec + 0.8, Number(cue.end ?? startSec + 2.5) || startSec + 2.5);
    const expiresAt = new Date(Date.now() + CLOZE_INSTANCE_TTL_MS).toISOString();

    const card: ClozeExerciseCard = {
      instanceId,
      exerciseVersion: CLOZE_EXERCISE_VERSION,
      kind: "chunk_order",
      surface: "post_video_recall",
      promptTitleVi: "Sắp xếp các cụm từ đúng thứ tự câu trong video",
      language: ctx.lang,
      bandCode: ctx.ling.bandCode,
      sourceVideoKey: ctx.videoMeta.key,
      sourceVideoTitle: ctx.videoMeta.title,
      sourceVideoCreator: ctx.videoMeta.creator,
      sourceVideoPosterUrl: ctx.videoMeta.posterUrl,
      sourceVideoUrl: ctx.videoMeta.videoUrl,
      sourceVideoDurationSec: ctx.videoMeta.durationSec,
      cueIndex: item.cueIdx,
      cueStartSec: Number(startSec.toFixed(2)),
      cueEndSec: Number(endSec.toFixed(2)),
      sentenceBefore: "",
      sentenceAfter: "",
      translationVi,
      targetWordHint: `${parts.length} cụm · ${ctx.ling.bandCode}`,
      targetSource: item.source,
      options: shuffled,
      chunks: shuffled,
      expiresAt,
    };

    return {
      card,
      correctOptionId: correctOrder[0]!,
      targetWord: fullSentence,
      targetLower: item.targetWord.toLowerCase(),
      onlydictWordId: null,
      onlydictWordStatus: null,
      fullSentence,
      translationVi,
      answerPayload: { correctOrder },
    };
  }
  return null;
}

function persistDraftExercise(
  recoStore: RecoStore,
  userId: string,
  draft: DraftExercise,
): ClozeExerciseCard {
  recoStore.createExerciseInstance({
    instanceId: draft.card.instanceId,
    userId,
    exerciseVersion: draft.card.exerciseVersion,
    kind: draft.card.kind,
    surface: draft.card.surface,
    groupId: draft.card.exerciseGroupId ?? null,
    stepIndex: draft.card.stepIndex ?? 1,
    stepTotal: draft.card.stepTotal ?? 1,
    triggerAtSec: draft.card.triggerAtSec ?? null,
    answerPayload: draft.answerPayload,
    language: draft.card.language,
    bandCode: draft.card.bandCode,
    sourceVideoKey: draft.card.sourceVideoKey,
    cueIndex: draft.card.cueIndex,
    targetWord: draft.targetWord,
    onlydictWordId: draft.onlydictWordId,
    onlydictWordStatus: draft.onlydictWordStatus,
    correctOptionId: draft.correctOptionId,
    fullSentence: draft.fullSentence,
    translationVi: draft.translationVi,
    card: draft.card,
    expiresAt: draft.card.expiresAt,
  });
  return draft.card;
}

/**
 * Phase 2 — Task 2.1: Generates bounded, cue-boundary-aligned Mid-Video Quick Checkpoints.
 * Respects Focus score >= 55, duration caps (90-299s: <=1, 300-599s: <=2, >=600s: <=2-3 spaced >=180s),
 * exerciseIntensity modulation, bestWindows alignment, and strict Focus language lock.
 */
export async function generateMidVideoCheckpointsForVideo(params: {
  userId: string;
  entry: IndexedVideo;
  learningProfiles: readonly UserLearningLanguageProfile[];
  learnerCache: LearnerSyncCacheRecord | null;
  learningStore: LearningShadowStore;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
  focusScore: number;
  focusZone: LearningMode;
  focusLanguage: FocusLanguage | null;
  exerciseIntensity: number;
  midVideoMuted: boolean;
  midVideoCheckEnabled: boolean;
  decoratedVideo?: WarehouseVideo;
}): Promise<{ checkpoints: ClozeExerciseCard[]; muted: boolean; reason: string | null }> {
  const {
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    focusScore,
    focusZone,
    focusLanguage,
    exerciseIntensity,
    midVideoMuted,
    midVideoCheckEnabled,
    decoratedVideo,
  } = params;

  if (!midVideoCheckEnabled) {
    return { checkpoints: [], muted: false, reason: "feature_disabled" };
  }
  if (midVideoMuted) {
    return { checkpoints: [], muted: true, reason: "mid_video_muted" };
  }
  if (focusScore < MID_VIDEO_MIN_FOCUS_SCORE) {
    return { checkpoints: [], muted: false, reason: "focus_below_threshold" };
  }
  if (exerciseIntensity < MID_VIDEO_MIN_INTENSITY) {
    return { checkpoints: [], muted: false, reason: "low_exercise_intensity" };
  }

  const durationSec = entry.video.durationSec ?? 0;
  if (durationSec < MID_VIDEO_MIN_DURATION_SEC) {
    return { checkpoints: [], muted: false, reason: "video_too_short" };
  }

  const requiredLanguage = focusZone === "focus" ? focusLanguage : null;
  const loaded = await loadVideoExerciseContext({
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    decoratedVideo,
    requiredLanguage,
    surface: "mid_video_check",
    allowRecentlySeen: false,
  });
  if (!loaded.ctx) {
    return { checkpoints: [], muted: false, reason: loaded.reason };
  }
  const ctx = loaded.ctx;

  const surfaceCooldown = recoStore.isSurfaceExerciseOnCooldown(userId, "mid_video_check", ctx.lang);
  if (surfaceCooldown.active) {
    return {
      checkpoints: [],
      muted: surfaceCooldown.consecutiveSkips >= 2,
      reason: "surface_cooldown",
    };
  }

  // Compute duration-based max cap & spacing, modulated by exerciseIntensity
  let maxByDuration = 1;
  let minSpacingSec = MID_VIDEO_MEDIUM_SPACING_SEC;
  let targetFractions: number[] = [0.5];
  if (durationSec >= 600) {
    maxByDuration = exerciseIntensity >= 0.7 && focusScore >= 75 ? 3 : 2;
    minSpacingSec = MID_VIDEO_LONG_SPACING_SEC;
    targetFractions = maxByDuration === 3 ? [0.25, 0.55, 0.8] : [0.34, 0.7];
  } else if (durationSec >= 300) {
    maxByDuration = 2;
    minSpacingSec = MID_VIDEO_MEDIUM_SPACING_SEC;
    targetFractions = [0.36, 0.72];
  }

  const maxCheckpoints =
    exerciseIntensity < 0.45
      ? 1
      : exerciseIntensity < 0.7
        ? Math.min(maxByDuration, 2)
        : maxByDuration;
  const activeTargets = targetFractions.slice(0, maxCheckpoints);

  const minTriggerSec = Math.max(18, durationSec * 0.14);
  const maxTriggerSec = Math.max(minTriggerSec + 5, durationSec - Math.max(12, durationSec * 0.08));

  const bestWindowCueSet = new Set<number>();
  for (const w of ctx.ling.bestWindows ?? []) {
    const lo = Math.max(0, Math.trunc(w.cueStartIdx));
    const hi = Math.min(ctx.pack.cues.length - 1, Math.trunc(w.cueEndIdx));
    for (let idx = lo; idx <= hi; idx += 1) {
      bestWindowCueSet.add(idx);
    }
  }

  // Gather candidate (cand, cueIdx, triggerSec) pairs that land cleanly on cue ends
  interface CandidateSlot {
    cand: TargetWordCandidate;
    cueIdx: number;
    triggerSec: number;
    inBestWindow: boolean;
    cleanBoundary: boolean;
  }

  const slotPool: CandidateSlot[] = [];
  for (const cand of ctx.candidates.slice(0, 26)) {
    for (const cueIdx of cand.cues.slice(0, 12)) {
      const cue = ctx.pack.cues[cueIdx];
      if (!cue) continue;
      const startSec = Number(cue.start ?? 0);
      const endSec = Number(cue.end ?? 0);
      if (!Number.isFinite(endSec) || endSec < minTriggerSec || endSec > maxTriggerSec) continue;
      if (endSec - startSec < 0.7) continue;
      const rawText = String(cue.text ?? "").replace(/\s+/g, " ").trim();
      if (!isCleanCueText(rawText, ctx.lang)) continue;
      const cleanBoundary = hasCleanCueBoundary(ctx.pack, cueIdx, rawText);
      const inBestWindow = bestWindowCueSet.has(cueIdx);
      if (!cleanBoundary && !inBestWindow) continue;
      slotPool.push({
        cand,
        cueIdx,
        triggerSec: Number(endSec.toFixed(2)),
        inBestWindow,
        cleanBoundary,
      });
    }
  }

  if (slotPool.length === 0) {
    return { checkpoints: [], muted: false, reason: "no_clean_checkpoint_cues" };
  }

  const pickedDrafts: DraftExercise[] = [];
  const usedCues = new Set<number>();
  const usedTargets = new Set<string>();
  const usedTriggerTimes: number[] = [];

  for (const frac of activeTargets) {
    const idealSec = durationSec * frac;
    const ranked = slotPool
      .filter((s) => {
        if (usedCues.has(s.cueIdx) || usedTargets.has(s.cand.term)) return false;
        return usedTriggerTimes.every((t) => Math.abs(t - s.triggerSec) >= minSpacingSec);
      })
      .map((s) => {
        const distRatio = Math.abs(s.triggerSec - idealSec) / Math.max(durationSec, 1);
        const score =
          (s.inBestWindow ? 32 : 0) +
          (s.cleanBoundary ? 16 : 0) +
          s.cand.priority * 0.35 -
          distRatio * 60;
        return { s, score };
      })
      .sort((a, b) => b.score - a.score);

    for (const { s } of ranked.slice(0, 8)) {
      const draft = buildVocabDraftForCue({
        ctx,
        cand: s.cand,
        cueIdx: s.cueIdx,
        kind: "mid_video_check",
        surface: "mid_video_check",
        promptTitleVi: "Kiểm tra nhanh giữa video",
        triggerAtSec: s.triggerSec,
      });
      if (!draft) continue;
      pickedDrafts.push(draft);
      usedCues.add(s.cueIdx);
      usedTargets.add(s.cand.term);
      usedTriggerTimes.push(s.triggerSec);
      break;
    }
  }

  if (pickedDrafts.length === 0) {
    return { checkpoints: [], muted: false, reason: "no_clean_checkpoint_cues" };
  }

  pickedDrafts.sort((a, b) => (a.card.triggerAtSec ?? 0) - (b.card.triggerAtSec ?? 0));
  const total = pickedDrafts.length;
  const persisted = pickedDrafts.map((draft, idx) => {
    draft.card.stepIndex = idx + 1;
    draft.card.stepTotal = total;
    return persistDraftExercise(recoStore, userId, draft);
  });

  return { checkpoints: persisted, muted: false, reason: null };
}

/**
 * Phase 3 — Task 3.1: Generates a 1-slide Cloze OR a 2-slide Rapid Recall Pair
 * (`cloze` + rotating `pattern_cloze` | `listening_check` | `chunk_order`) sharing `exerciseGroupId`.
 * Guarantees strictly distinct `cueIndex` & `targetWord` between Slide 1 and Slide 2,
 * degrading cleanly to a single valid slide whenever Slide 2 cannot meet quality gates.
 */
export async function generateRecallPairForVideo(params: {
  userId: string;
  entry: IndexedVideo;
  learningProfiles: readonly UserLearningLanguageProfile[];
  learnerCache: LearnerSyncCacheRecord | null;
  learningStore: LearningShadowStore;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
  decoratedVideo?: WarehouseVideo;
  desiredCount?: 1 | 2;
  requiredLanguage?: FocusLanguage | null;
  allowRecentlySeen?: boolean;
}): Promise<{ exercises: ClozeExerciseCard[]; reason: string | null }> {
  const {
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    decoratedVideo,
    desiredCount = 1,
    requiredLanguage = null,
    allowRecentlySeen = false,
  } = params;

  const loaded = await loadVideoExerciseContext({
    userId,
    entry,
    learningProfiles,
    learnerCache,
    learningStore,
    recoStore,
    warehouseStore,
    decoratedVideo,
    requiredLanguage,
    surface: "post_video_recall",
    allowRecentlySeen,
  });
  if (!loaded.ctx) {
    return { exercises: [], reason: loaded.reason };
  }
  const ctx = loaded.ctx;

  if (ctx.candidates.length === 0) {
    return { exercises: [], reason: "no_eligible_target_words" };
  }

  // Slide 1: Contextual Vocab Cloze (Lookup -> SRS -> Band match)
  let slide1Draft: DraftExercise | null = null;
  for (const cand of ctx.candidates.slice(0, 18)) {
    for (const cueIdx of cand.cues.slice(0, 12)) {
      const draft = buildVocabDraftForCue({
        ctx,
        cand,
        cueIdx,
        kind: "cloze",
        surface: "post_video_recall",
        promptTitleVi: "Điền từ theo ngữ cảnh video vừa xem",
      });
      if (draft) {
        slide1Draft = draft;
        break;
      }
    }
    if (slide1Draft) break;
  }

  if (!slide1Draft) {
    return { exercises: [], reason: "no_clean_single_occurrence_cue" };
  }

  // Slide 2: Rotating secondary recall type (only when desiredCount >= 2)
  let slide2Draft: DraftExercise | null = null;
  if (desiredCount >= 2) {
    const hashByte = crypto
      .createHash("sha256")
      .update(`${userId}:${entry.video.key}`, "utf8")
      .digest()[0]!;
    const secondaryOrder: Array<"pattern_cloze" | "listening_check" | "chunk_order"> =
      hashByte % 3 === 0
        ? ["pattern_cloze", "listening_check", "chunk_order"]
        : hashByte % 3 === 1
          ? ["pattern_cloze", "chunk_order", "listening_check"]
          : ["listening_check", "pattern_cloze", "chunk_order"];

    for (const strategy of secondaryOrder) {
      if (strategy === "pattern_cloze") {
        slide2Draft = buildPatternClozeDraft(ctx, slide1Draft.card.cueIndex, slide1Draft.targetLower);
      } else if (strategy === "listening_check") {
        slide2Draft = buildListeningCheckDraft(ctx, slide1Draft.card.cueIndex, slide1Draft.targetLower);
      } else {
        slide2Draft = buildChunkOrderDraft(ctx, slide1Draft.card.cueIndex, slide1Draft.targetLower);
      }
      if (slide2Draft) break;
    }
  }

  if (slide2Draft) {
    const groupId = `grp_${crypto.randomBytes(8).toString("hex")}`;
    slide1Draft.card.exerciseGroupId = groupId;
    slide1Draft.card.stepIndex = 1;
    slide1Draft.card.stepTotal = 2;
    slide2Draft.card.exerciseGroupId = groupId;
    slide2Draft.card.stepIndex = 2;
    slide2Draft.card.stepTotal = 2;
    return {
      exercises: [
        persistDraftExercise(recoStore, userId, slide1Draft),
        persistDraftExercise(recoStore, userId, slide2Draft),
      ],
      reason: null,
    };
  }

  slide1Draft.card.exerciseGroupId = null;
  slide1Draft.card.stepIndex = 1;
  slide1Draft.card.stepTotal = 1;
  return {
    exercises: [persistDraftExercise(recoStore, userId, slide1Draft)],
    reason: null,
  };
}

/**
 * Focus v4.0 Feed Exercise Interleaver:
 * - Suppresses exercises in Chill or when exerciseIntensity < 0.2.
 * - Enforces strict focusLanguage purity in Focus mode.
 * - Uses surface-separated & language-separated cooldowns (mid-video skips never poison post-video recall).
 * - Inserts 1-slide Cloze (30-64) or 2-slide Rapid Recall Pair (>=65 when recallPairEnabled & intensity >= 0.35).
 */
export async function interleaveExercisesIntoFeedV4(params: {
  userId: string;
  entries: ReadonlyArray<{ entry: IndexedVideo; video: WarehouseVideo }>;
  learningStore: LearningShadowStore | null;
  recoStore: RecoStore;
  warehouseStore: WarehouseStore;
  focusScore?: number;
  focusZone?: LearningMode;
  focusLanguage?: FocusLanguage | null;
  exerciseIntensity?: number;
  recallPairEnabled?: boolean;
  focusV4Enabled?: boolean;
}): Promise<{ slides: FeedSlideItem[]; cooldownVideos: number }> {
  const {
    userId,
    entries,
    learningStore,
    recoStore,
    warehouseStore,
    focusScore = 50,
    focusZone = "balanced",
    focusLanguage = null,
    exerciseIntensity = 0.5,
    recallPairEnabled = true,
    focusV4Enabled = true,
  } = params;

  const videoSlides: FeedSlideItem[] = entries.map((item) => ({
    kind: "video",
    id: `video:${item.video.key}`,
    video: item.video,
  }));

  if (!learningStore || entries.length < 2) {
    return { slides: videoSlides, cooldownVideos: 0 };
  }

  if (focusV4Enabled) {
    if (focusZone === "chill" || focusScore < 30 || exerciseIntensity < 0.2) {
      return { slides: videoSlides, cooldownVideos: 0 };
    }
  }

  const legacyCooldown = recoStore.isExerciseOnCooldown(userId);
  if (legacyCooldown.active) {
    return { slides: videoSlides, cooldownVideos: legacyCooldown.remainingVideos };
  }

  if (focusV4Enabled && focusZone === "focus" && focusLanguage) {
    const langCooldown = recoStore.isSurfaceExerciseOnCooldown(
      userId,
      "post_video_recall",
      focusLanguage,
    );
    if (langCooldown.active) {
      return { slides: videoSlides, cooldownVideos: langCooldown.remainingVideos };
    }
  }

  const profile = recoStore.ensureProfile(userId);
  const learnerCache = recoStore.getLearnerSyncCache(userId);
  const exerciseState = recoStore.getExerciseState(userId);
  const preferredLangs = new Set<string>(
    profile.learningProfiles
      .filter((p) => p.code === "en" || p.code === "zh")
      .map((p) => p.code),
  );

  const desiredCount: 1 | 2 =
    focusV4Enabled &&
    recallPairEnabled &&
    focusScore >= RECALL_PAIR_MIN_FOCUS_SCORE &&
    exerciseIntensity >= RECALL_PAIR_MIN_INTENSITY
      ? 2
      : 1;

  const cadenceReady =
    exerciseState.videosSinceLastExercise >= CLOZE_CADENCE_STUDY_VIDEOS ||
    (focusV4Enabled && focusZone === "focus" && exerciseIntensity >= 0.6);
  const minIndexForInsert = cadenceReady ? 1 : 2;
  const maxIndexForInsert = Math.min(entries.length - 1, Math.max(minIndexForInsert + 5, 8));

  let chosenIndex = -1;
  let generatedCards: ClozeExerciseCard[] = [];

  for (let i = minIndexForInsert; i <= maxIndexForInsert; i += 1) {
    const item = entries[i]!;
    // Long videos (>= 3 min) trigger post-watch Recall Pair via /api/v1/exercises/for-video
    // after sustained watch, never spoiling mid-scroll before the user watches them!
    if (
      item.video.durationSec !== null &&
      item.video.durationSec >= CLOZE_LONG_VIDEO_THRESHOLD_SEC
    ) {
      continue;
    }
    const ling = learningStore.getVideoLinguistics(item.entry.video.key);
    if (!isLinguisticsClozeEligible(ling)) continue;

    if (focusV4Enabled && focusZone === "focus" && focusLanguage && ling!.language !== focusLanguage) {
      continue;
    }
    if (preferredLangs.size > 0 && !preferredLangs.has(ling!.language)) {
      continue;
    }
    if (focusV4Enabled) {
      const surfaceCd = recoStore.isSurfaceExerciseOnCooldown(
        userId,
        "post_video_recall",
        ling!.language,
      );
      if (surfaceCd.active) continue;
    }

    const gen = await generateRecallPairForVideo({
      userId,
      entry: item.entry,
      learningProfiles: profile.learningProfiles,
      learnerCache,
      learningStore,
      recoStore,
      warehouseStore,
      decoratedVideo: item.video,
      desiredCount,
      requiredLanguage: focusV4Enabled && focusZone === "focus" ? focusLanguage : null,
    });
    if (gen.exercises.length > 0) {
      chosenIndex = i;
      generatedCards = gen.exercises;
      break;
    }
  }

  if (generatedCards.length === 0 || chosenIndex < 0) {
    return { slides: videoSlides, cooldownVideos: 0 };
  }

  const merged: FeedSlideItem[] = [];
  for (let i = 0; i < videoSlides.length; i += 1) {
    merged.push(videoSlides[i]!);
    if (i === chosenIndex) {
      for (const card of generatedCards) {
        merged.push({
          kind: "exercise",
          id: `exercise:${card.instanceId}`,
          exercise: card,
        });
      }
    }
  }
  return { slides: merged, cooldownVideos: 0 };
}
