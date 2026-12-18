import crypto from "node:crypto";
import type { FeedDecision } from "./reco-decisions.js";
import type { computeWatchReward } from "./reco.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type ClozeExerciseCard,
  type CognitiveTier,
  type CommentAiStatus,
  type CommentAuthorRole,
  type CommentSource,
  DEFAULT_LANGUAGE_SKILLS,
  DEFAULT_PLAYBACK_PREFERENCES,
  DEFAULT_PROFILE_TASTE_PREFS,
  type ExerciseAttemptResponse,
  type ExerciseKind,
  type ExerciseSurface,
  type FocusLanguage,
  type Gender,
  genderSchema,
  type LearningLanguageCode,
  learningLanguageCodeSchema,
  type LearningMode,
  type OnlyDictExamRecord,
  type OnlyDictReviewVocabItem,
  type PlaybackPreferences,
  type PlaybackPreferencesPatch,
  playbackPreferencesSchema,
  type ProfileTastePrefs,
  profileTastePrefsSchema,
  type ProfileUpdateRequest,
  type TimeBucket,
  type UserLearningLanguageProfile,
  userLearningLanguageProfileSchema,
  type VideoComment,
  type VideoCommentThread,
  type ViewerEventType,
  type WatchMicroSignals,
  watchSignalsSchema,
} from "../shared/contracts.js";
import {
  computeExerciseImpact,
  computeWatchFocusDelta,
  DEFAULT_EXERCISE_INTENSITY,
  DEFAULT_MID_VIDEO_MUTE_MS,
  DEFAULT_SOFT_ANCHOR_TTL_SEC,
  evaluateEffectiveFocus,
  FOCUS_DELTA_MAX,
  FOCUS_DELTA_MIN,
  type FocusZone,
  MODE_ANCHOR_SCORES,
  resolveFocusZone,
  type StoredFocusState,
} from "./focus-state.js";
import {
  DEFAULT_TIMEZONE,
  normalizeTimezone,
  parseValidBirthDate,
  resolveTimeBucket,
} from "./reco-psychology.js";
import {
  DEFAULT_SUBTITLE_SETTINGS,
  type SubtitleSettings,
  type SubtitleSettingsPatch,
  subtitleSettingsSchema,
} from "../shared/subtitle-contracts.js";
import type { SubtitleTranslationCacheAdapter } from "./subtitles.js";

export const DEFAULT_USER_ID = "owner";
export const ONLYDICT_PROVIDER = "onlydict";
const DEFAULT_DISPLAY_NAME = "Anh Đức (Chính)";
const AI_COMMENT_DISPLAY_NAME = "Rub AI";
const DEFAULT_DESCRIPTION = "Hồ sơ xem mặc định trên rub-web (đồng bộ điện thoại & Mac)";
const LONG_TERM_HALF_LIFE_DAYS = 14;
const MAX_EVENTS_PER_USER = 5000;

export function deriveUnlinkedOnlyDictUserId(subjectId: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`onlydict:${subjectId.trim()}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `od_${hash}`;
}

export interface ExternalIdentityLink {
  provider: string;
  subjectId: string;
  canonicalUserId: string;
  externalEmail: string | null;
  externalName: string | null;
  linkedAt: string;
}

export interface LearnerSyncCacheRecord {
  canonicalUserId: string;
  provider: string;
  subjectId: string;
  externalEmail: string | null;
  externalName: string | null;
  tier: string | null;
  tierLabel: string | null;
  nativeLanguage: string;
  preferredLanguage: string;
  learningLanguages: string[];
  onlydictProfiles: Array<{
    code: string;
    cert: string;
    level: string;
    isPreferred: boolean;
  }>;
  reviewVocab: OnlyDictReviewVocabItem[];
  vocabStats: Record<string, number>;
  lookupSummary: Record<string, unknown>;
  streakDays: number;
  recentActivityCount: number;
  examRecords: OnlyDictExamRecord[];
  syncedAt: string;
  syncError: string | null;
}

export interface OnlyDictOutboxEvent {
  eventId: string;
  onlydictSubjectId: string;
  canonicalUserId: string;
  kind: string;
  exerciseVersion: number;
  payloadJson: string;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  nextRetryAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface ViewerExerciseState {
  userId: string;
  consecutiveSkips: number;
  cooldownRemainingVideos: number;
  cooldownUntil: string | null;
  videosSinceLastExercise: number;
  totalCompleted: number;
  totalCorrect: number;
  totalSkipped: number;
  updatedAt: string;
}

export interface ViewerSurfaceExerciseState {
  userId: string;
  surface: ExerciseSurface;
  language: FocusLanguage;
  consecutiveSkips: number;
  cooldownRemainingVideos: number;
  cooldownUntil: string | null;
  videosSinceLast: number;
  totalCompleted: number;
  totalCorrect: number;
  totalSkipped: number;
  updatedAt: string;
}

export interface RecordWatchEventResult {
  idempotentReplay: boolean;
  reward: number;
  focusScore: number;
  focusZone: FocusZone;
  focusLanguage: FocusLanguage | null;
  exerciseIntensity: number;
}

export interface StoredExerciseInstance {
  instanceId: string;
  userId: string;
  exerciseVersion: number;
  kind: ExerciseKind;
  surface: ExerciseSurface;
  groupId: string | null;
  stepIndex: number;
  stepTotal: number;
  triggerAtSec: number | null;
  language: "en" | "zh";
  bandCode: string;
  sourceVideoKey: string;
  cueIndex: number;
  targetWord: string;
  onlydictWordId: string | null;
  onlydictWordStatus: string | null;
  correctOptionId: string;
  fullSentence: string;
  translationVi: string | null;
  card: ClozeExerciseCard;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export type GradeExerciseAtomicResult =
  | {
      ok: true;
      response: ExerciseAttemptResponse;
      outboxEvent: OnlyDictOutboxEvent | null;
      onlydictWordId: string | null;
      onlydictWordStatus: string | null;
    }
  | {
      ok: false;
      statusCode: 404 | 409 | 410;
      code:
        | "EXERCISE_NOT_FOUND"
        | "SUBMISSION_CONFLICT"
        | "VERSION_MISMATCH"
        | "EXERCISE_EXPIRED"
        | "INSTANCE_ALREADY_CONSUMED";
      message: string;
    };

export type LinkExternalIdentityResult =
  | {
      ok: true;
      link: ExternalIdentityLink;
      alreadyLinkedToSame: boolean;
    }
  | {
      ok: false;
      code: "ALREADY_LINKED" | "PROFILE_NOT_EMPTY";
      message: string;
    };

export type FeatureAxis =
  | "creator"
  | "primary_topic"
  | "big_topic"
  | "label"
  | "keyword"
  | "language"
  | "audio_type"
  | "duration_bucket"
  | "platform";

export type TimeAffinityAxis = "big_topic" | "primary_topic" | "cognitive_tier" | "duration_bucket";

export interface VideoFeatureItem {
  axis: FeatureAxis;
  value: string;
}

export interface StoredTimeAffinity {
  userId: string;
  timeBucket: TimeBucket;
  axis: TimeAffinityAxis;
  value: string;
  score: number;
  exposureCount: number;
  positiveCount: number;
  negativeCount: number;
  updatedAt: string;
}

export interface ViewerProfileSummary {
  userId: string;
  displayName: string;
  description: string;
  birthDate: string | null;
  gender: Gender;
  timezone: string;
  tastePrefs: ProfileTastePrefs;
  learningProfiles: UserLearningLanguageProfile[];
  createdAt: string;
  updatedAt: string;
  isActiveDefault: boolean;
  watchedVideos: number;
  likedCount: number;
  savedCount: number;
  eventCount: number;
  totalWatchSec: number;
  lastEventAt: string | null;
}

export interface StoredInteraction {
  userId: string;
  videoKey: string;
  liked: boolean;
  saved: boolean;
  detailsOpened: boolean;
  watchCount: number;
  totalWatchSec: number;
  maxWatchRatio: number;
  replayCount: number;
  lastReward: number;
  lastWatchedAt: string | null;
  updatedAt: string;
}

type WatchOutcome = Pick<ReturnType<typeof computeWatchReward>,
  "signalKind" | "isQuickSkip" | "attentionScore" | "learningIntent">;

export interface StoredEvent {
  outcome?: WatchOutcome;
  id: number;
  userId: string;
  sessionId: string | null;
  videoKey: string;
  eventType: ViewerEventType;
  watchSec: number;
  durationSec: number | null;
  watchRatio: number;
  replays: number;
  reward: number;
  signals: WatchMicroSignals | null;
  createdAt: string;
}

export interface StoredExerciseSubmissionSummary {
  submissionId: string;
  instanceId: string;
  skipped: boolean;
  correct: boolean;
  responseMs: number;
  createdAt: string;
  language?: "en" | "zh" | null;
  surface?: ExerciseSurface | null;
}

export interface StoredAffinity {
  userId: string;
  axis: FeatureAxis;
  value: string;
  score: number;
  exposureCount: number;
  positiveCount: number;
  negativeCount: number;
  updatedAt: string;
}

export const AXIS_LEARNING_RATES: Record<FeatureAxis, number> = {
  creator: 0.32,
  primary_topic: 0.3,
  big_topic: 0.22,
  label: 0.22,
  keyword: 0.16,
  language: 0.14,
  audio_type: 0.18,
  duration_bucket: 0.15,
  platform: 0.08,
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function decayScore(score: number, updatedAtIso: string, nowMs: number): number {
  const prevMs = Date.parse(updatedAtIso);
  if (!Number.isFinite(prevMs) || prevMs >= nowMs) return score;
  const elapsedDays = (nowMs - prevMs) / 86_400_000;
  return score * Math.pow(0.5, elapsedDays / LONG_TERM_HALF_LIFE_DAYS);
}

export function affinityKey(axis: FeatureAxis, value: string): string {
  return `${axis}\0${value}`;
}

export function timeAffinityKey(axis: TimeAffinityAxis, value: string): string {
  return `${axis}\0${value}`;
}

function parseGenderValue(raw: unknown): Gender {
  const parsed = genderSchema.safeParse(raw);
  return parsed.success ? parsed.data : "unspecified";
}

function parseTastePrefsJson(raw: unknown): ProfileTastePrefs {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ...DEFAULT_PROFILE_TASTE_PREFS };
  }
  try {
    const parsed = profileTastePrefsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { ...DEFAULT_PROFILE_TASTE_PREFS };
  } catch {
    return { ...DEFAULT_PROFILE_TASTE_PREFS };
  }
}

export function normalizeLearningProfiles(
  raw: readonly UserLearningLanguageProfile[],
): UserLearningLanguageProfile[] {
  const seen = new Set<string>();
  const out: UserLearningLanguageProfile[] = [];
  for (const item of raw) {
    const parsed = userLearningLanguageProfileSchema.safeParse(item);
    if (!parsed.success) continue;
    if (seen.has(parsed.data.code)) continue;
    seen.add(parsed.data.code);
    out.push(parsed.data);
  }
  if (out.length > 0 && !out.some((p) => p.isPreferred)) {
    out[0] = { ...out[0]!, isPreferred: true };
  } else {
    let foundPref = false;
    for (let i = 0; i < out.length; i += 1) {
      if (out[i]!.isPreferred) {
        if (!foundPref) {
          foundPref = true;
        } else {
          out[i] = { ...out[i]!, isPreferred: false };
        }
      }
    }
  }
  return out;
}

function parseLearningProfilesJson(raw: unknown): UserLearningLanguageProfile[] {
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeLearningProfiles(parsed as UserLearningLanguageProfile[]);
  } catch {
    return [];
  }
}

function parseWatchSignalsJson(raw: unknown): Pick<StoredEvent, "signals" | "outcome"> {
  if (typeof raw === "string" && raw) {
    try {
      const data = JSON.parse(raw);
      const parsed = watchSignalsSchema.safeParse(data);
      if (parsed.success) {
        return {
          signals: Object.keys(parsed.data).length ? parsed.data : null,
          outcome: typeof data.outcome?.isQuickSkip === "boolean" ? data.outcome : undefined,
        };
      }
    } catch {
      // A malformed historical event should not prevent ranking.
    }
  }
  return { signals: null };
}

function serializeWatchSignals(signals?: WatchMicroSignals, outcome?: WatchOutcome, decisionId?: string) {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(signals ?? {})) {
    if (value === undefined || value === false || value === 0) continue;
    cleaned[key] = value;
  }
  if (outcome) {
    const { signalKind, isQuickSkip, attentionScore, learningIntent } = outcome;
    cleaned.outcome = { signalKind, isQuickSkip, attentionScore, learningIntent };
  }
  if (decisionId) cleaned.decisionId = decisionId;
  return Object.keys(cleaned).length ? JSON.stringify(cleaned) : null;
}

export class RecoStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly knownProfileIds = new Set<string>();
  private cachedActiveDefaultUserId: string | null = null;
  private stmtGetProfileById!: ReturnType<DatabaseSync["prepare"]>;
  private stmtGetActiveSetting!: ReturnType<DatabaseSync["prepare"]>;
  private stmtProfileExists!: ReturnType<DatabaseSync["prepare"]>;
  private stmtSubCacheGet!: ReturnType<DatabaseSync["prepare"]>;
  private stmtSubCacheSet!: ReturnType<DatabaseSync["prepare"]>;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA temp_store = MEMORY;");
    this.db.exec("PRAGMA cache_size = -32000;");
    this.initSchema();
    this.prepareHotStatements();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS viewer_profiles (
        user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        birth_date TEXT,
        gender TEXT NOT NULL DEFAULT 'unspecified',
        timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
        taste_prefs_json TEXT NOT NULL DEFAULT '{}',
        learning_profiles_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS viewer_interactions (
        user_id TEXT NOT NULL,
        video_key TEXT NOT NULL,
        liked INTEGER NOT NULL DEFAULT 0,
        saved INTEGER NOT NULL DEFAULT 0,
        details_opened INTEGER NOT NULL DEFAULT 0,
        watch_count INTEGER NOT NULL DEFAULT 0,
        total_watch_sec REAL NOT NULL DEFAULT 0,
        max_watch_ratio REAL NOT NULL DEFAULT 0,
        replay_count INTEGER NOT NULL DEFAULT 0,
        last_reward REAL NOT NULL DEFAULT 0,
        last_watched_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, video_key),
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_viewer_interactions_user_saved
        ON viewer_interactions(user_id, saved, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_viewer_interactions_user_liked
        ON viewer_interactions(user_id, liked, updated_at DESC);

      CREATE TABLE IF NOT EXISTS viewer_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        session_id TEXT,
        video_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        watch_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL,
        watch_ratio REAL NOT NULL DEFAULT 0,
        replays INTEGER NOT NULL DEFAULT 0,
        reward REAL NOT NULL DEFAULT 0,
        signals_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_viewer_events_user_id
        ON viewer_events(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_viewer_events_dedupe
        ON viewer_events(user_id, video_key, event_type, id DESC);

      CREATE TABLE IF NOT EXISTS viewer_impressions (
        id INTEGER PRIMARY KEY,
        decision_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES viewer_profiles(user_id) ON DELETE CASCADE,
        video_key TEXT NOT NULL,
        context_json TEXT NOT NULL,
        shown_at TEXT NOT NULL,
        first_watch_id INTEGER REFERENCES viewer_events(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_impressions_viewer ON viewer_impressions(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_impressions_watch ON viewer_impressions(first_watch_id);

      CREATE TABLE IF NOT EXISTS viewer_feature_affinities (
        user_id TEXT NOT NULL,
        axis TEXT NOT NULL,
        value TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0,
        exposure_count INTEGER NOT NULL DEFAULT 0,
        positive_count INTEGER NOT NULL DEFAULT 0,
        negative_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, axis, value),
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_viewer_aff_user_axis
        ON viewer_feature_affinities(user_id, axis, score DESC);

      CREATE TABLE IF NOT EXISTS viewer_time_affinities (
        user_id TEXT NOT NULL,
        time_bucket TEXT NOT NULL,
        axis TEXT NOT NULL,
        value TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0,
        exposure_count INTEGER NOT NULL DEFAULT 0,
        positive_count INTEGER NOT NULL DEFAULT 0,
        negative_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, time_bucket, axis, value),
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_viewer_time_aff_user_bucket
        ON viewer_time_affinities(user_id, time_bucket, score DESC);

      CREATE TABLE IF NOT EXISTS viewer_subtitle_settings (
        user_id TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS viewer_playback_preferences (
        user_id TEXT PRIMARY KEY,
        preferences_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS subtitle_translation_cache (
        cache_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_subtitle_cache_created_at
        ON subtitle_translation_cache(created_at DESC);

      CREATE TABLE IF NOT EXISTS external_identity_links (
        provider TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        canonical_user_id TEXT NOT NULL,
        external_email TEXT,
        external_name TEXT,
        linked_at TEXT NOT NULL,
        PRIMARY KEY (provider, subject_id),
        UNIQUE (provider, canonical_user_id),
        FOREIGN KEY (canonical_user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS learner_sync_cache (
        canonical_user_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'onlydict',
        subject_id TEXT NOT NULL,
        external_email TEXT,
        external_name TEXT,
        tier TEXT,
        tier_label TEXT,
        native_language TEXT NOT NULL DEFAULT 'vi',
        preferred_language TEXT NOT NULL DEFAULT 'en',
        learning_languages_json TEXT NOT NULL DEFAULT '[]',
        onlydict_profiles_json TEXT NOT NULL DEFAULT '[]',
        review_vocab_json TEXT NOT NULL DEFAULT '[]',
        vocab_stats_json TEXT NOT NULL DEFAULT '{}',
        lookup_summary_json TEXT NOT NULL DEFAULT '{}',
        streak_days INTEGER NOT NULL DEFAULT 0,
        recent_activity_count INTEGER NOT NULL DEFAULT 0,
        exam_records_json TEXT NOT NULL DEFAULT '[]',
        synced_at TEXT NOT NULL,
        sync_error TEXT,
        FOREIGN KEY (canonical_user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS onlydict_sync_outbox (
        event_id TEXT PRIMARY KEY,
        onlydict_subject_id TEXT NOT NULL,
        canonical_user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        exercise_version INTEGER NOT NULL DEFAULT 1,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        FOREIGN KEY (canonical_user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_onlydict_outbox_status_retry
        ON onlydict_sync_outbox(status, next_retry_at);

      CREATE TABLE IF NOT EXISTS viewer_exercise_instances (
        instance_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        exercise_version INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL DEFAULT 'cloze',
        language TEXT NOT NULL,
        band_code TEXT NOT NULL,
        source_video_key TEXT NOT NULL,
        cue_index INTEGER NOT NULL,
        target_word TEXT NOT NULL,
        onlydict_word_id TEXT,
        onlydict_word_status TEXT,
        correct_option_id TEXT NOT NULL,
        full_sentence TEXT NOT NULL,
        translation_vi TEXT,
        card_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_exercise_instances_user_created
        ON viewer_exercise_instances(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS viewer_exercise_submissions (
        submission_id TEXT PRIMARY KEY,
        instance_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        selected_option_id TEXT,
        skipped INTEGER NOT NULL DEFAULT 0,
        correct INTEGER NOT NULL DEFAULT 0,
        response_ms INTEGER NOT NULL DEFAULT 0,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (instance_id) REFERENCES viewer_exercise_instances(instance_id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_exercise_submissions_instance
        ON viewer_exercise_submissions(instance_id);

      CREATE TABLE IF NOT EXISTS viewer_exercise_state (
        user_id TEXT PRIMARY KEY,
        consecutive_skips INTEGER NOT NULL DEFAULT 0,
        cooldown_remaining_videos INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        videos_since_last_exercise INTEGER NOT NULL DEFAULT 0,
        total_completed INTEGER NOT NULL DEFAULT 0,
        total_correct INTEGER NOT NULL DEFAULT 0,
        total_skipped INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS viewer_focus_state (
        user_id TEXT PRIMARY KEY,
        confirmed_score REAL NOT NULL DEFAULT 50,
        resolved_zone TEXT NOT NULL DEFAULT 'balanced',
        exercise_intensity REAL NOT NULL DEFAULT 0.65,
        focus_language TEXT,
        soft_anchor_score REAL,
        soft_anchor_started_at TEXT,
        soft_anchor_ttl_sec INTEGER NOT NULL DEFAULT 900,
        soft_anchor_expires_at TEXT,
        mid_video_muted_until TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS viewer_watch_event_dedupe (
        user_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        video_key TEXT NOT NULL,
        reward REAL NOT NULL,
        focus_score REAL NOT NULL,
        focus_zone TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, event_id),
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_watch_dedupe_created
        ON viewer_watch_event_dedupe(user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS viewer_exercise_surface_state (
        user_id TEXT NOT NULL,
        surface TEXT NOT NULL,
        language TEXT NOT NULL,
        consecutive_skips INTEGER NOT NULL DEFAULT 0,
        cooldown_remaining_videos INTEGER NOT NULL DEFAULT 0,
        cooldown_until TEXT,
        videos_since_last INTEGER NOT NULL DEFAULT 0,
        total_completed INTEGER NOT NULL DEFAULT 0,
        total_correct INTEGER NOT NULL DEFAULT 0,
        total_skipped INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (user_id, surface, language),
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS video_comments (
        id TEXT PRIMARY KEY,
        video_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_id TEXT,
        reply_to_user_id TEXT,
        reply_to_display_name TEXT,
        author_role TEXT NOT NULL DEFAULT 'user',
        body TEXT NOT NULL,
        video_time_sec REAL,
        source TEXT NOT NULL DEFAULT 'feed',
        pinned INTEGER NOT NULL DEFAULT 0,
        ai_status TEXT NOT NULL DEFAULT 'open',
        ai_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE,
        FOREIGN KEY (parent_id) REFERENCES video_comments(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_video_comments_video_parent
        ON video_comments(user_id, video_key, parent_id, pinned DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_video_comments_parent_created
        ON video_comments(parent_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_video_comments_user_created
        ON video_comments(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_video_comments_ai_status
        ON video_comments(ai_status, created_at DESC);

      CREATE TABLE IF NOT EXISTS video_comment_likes (
        comment_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (comment_id, user_id),
        FOREIGN KEY (comment_id) REFERENCES video_comments(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_video_comment_likes_user
        ON video_comment_likes(user_id);
    `);

    this.migrateProfileColumns();
    this.migrateEventColumns();
    this.migrateExerciseInstanceColumns();

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO viewer_profiles (user_id, display_name, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(DEFAULT_USER_ID, DEFAULT_DISPLAY_NAME, DEFAULT_DESCRIPTION, now, now);

    this.db
      .prepare(
        `INSERT OR IGNORE INTO app_settings (key, value, updated_at)
         VALUES ('active_default_user_id', ?, ?)`,
      )
      .run(DEFAULT_USER_ID, now);
  }

  private migrateProfileColumns(): void {
    const cols = this.db.prepare(`PRAGMA table_info(viewer_profiles)`).all() as unknown as Array<{
      name: string;
    }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("birth_date")) {
      this.db.exec(`ALTER TABLE viewer_profiles ADD COLUMN birth_date TEXT`);
    }
    if (!existing.has("gender")) {
      this.db.exec(
        `ALTER TABLE viewer_profiles ADD COLUMN gender TEXT NOT NULL DEFAULT 'unspecified'`,
      );
    }
    if (!existing.has("timezone")) {
      this.db.exec(
        `ALTER TABLE viewer_profiles ADD COLUMN timezone TEXT NOT NULL DEFAULT '${DEFAULT_TIMEZONE}'`,
      );
    }
    if (!existing.has("taste_prefs_json")) {
      this.db.exec(
        `ALTER TABLE viewer_profiles ADD COLUMN taste_prefs_json TEXT NOT NULL DEFAULT '{}'`,
      );
    }
    if (!existing.has("removed_languages_json")) {
      this.db.exec("ALTER TABLE viewer_profiles ADD COLUMN removed_languages_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!existing.has("learning_profiles_json")) {
      this.db.exec(
        `ALTER TABLE viewer_profiles ADD COLUMN learning_profiles_json TEXT NOT NULL DEFAULT '[]'`,
      );
    }
  }

  private migrateEventColumns(): void {
    const cols = this.db.prepare(`PRAGMA table_info(viewer_events)`).all() as unknown as Array<{
      name: string;
    }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("signals_json")) {
      this.db.exec(`ALTER TABLE viewer_events ADD COLUMN signals_json TEXT`);
    }
  }

  private migrateExerciseInstanceColumns(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(viewer_exercise_instances)`)
      .all() as unknown as Array<{ name: string }>;
    const existing = new Set(cols.map((c) => c.name));
    if (!existing.has("surface")) {
      this.db.exec(
        `ALTER TABLE viewer_exercise_instances ADD COLUMN surface TEXT NOT NULL DEFAULT 'post_video_recall'`,
      );
    }
    if (!existing.has("group_id")) {
      this.db.exec(`ALTER TABLE viewer_exercise_instances ADD COLUMN group_id TEXT`);
    }
    if (!existing.has("step_index")) {
      this.db.exec(
        `ALTER TABLE viewer_exercise_instances ADD COLUMN step_index INTEGER NOT NULL DEFAULT 1`,
      );
    }
    if (!existing.has("step_total")) {
      this.db.exec(
        `ALTER TABLE viewer_exercise_instances ADD COLUMN step_total INTEGER NOT NULL DEFAULT 1`,
      );
    }
    if (!existing.has("trigger_at_sec")) {
      this.db.exec(`ALTER TABLE viewer_exercise_instances ADD COLUMN trigger_at_sec REAL`);
    }
    if (!existing.has("answer_payload_json")) {
      this.db.exec(`ALTER TABLE viewer_exercise_instances ADD COLUMN answer_payload_json TEXT`);
    }
  }

  private prepareHotStatements(): void {
    this.stmtGetActiveSetting = this.db.prepare(
      `SELECT value FROM app_settings WHERE key = 'active_default_user_id'`,
    );
    this.stmtProfileExists = this.db.prepare(
      `SELECT user_id FROM viewer_profiles WHERE user_id = ?`,
    );
    this.stmtGetProfileById = this.db.prepare(
      `SELECT
         p.user_id,
         p.display_name,
         p.description,
         p.birth_date,
         p.gender,
         p.timezone,
         p.taste_prefs_json,
         p.learning_profiles_json,
         p.created_at,
         p.updated_at,
         COALESCE(i.watched_videos, 0) AS watched_videos,
         COALESCE(i.liked_count, 0) AS liked_count,
         COALESCE(i.saved_count, 0) AS saved_count,
         COALESCE(i.total_watch_sec, 0) AS total_watch_sec,
         COALESCE(e.event_count, 0) AS event_count,
         e.last_event_at AS last_event_at
       FROM viewer_profiles p
       LEFT JOIN (
         SELECT
           user_id,
           SUM(CASE WHEN watch_count > 0 THEN 1 ELSE 0 END) AS watched_videos,
           SUM(CASE WHEN liked = 1 THEN 1 ELSE 0 END) AS liked_count,
           SUM(CASE WHEN saved = 1 THEN 1 ELSE 0 END) AS saved_count,
           SUM(total_watch_sec) AS total_watch_sec
         FROM viewer_interactions
         WHERE user_id = ?
         GROUP BY user_id
       ) i ON i.user_id = p.user_id
       LEFT JOIN (
         SELECT
           user_id,
           COUNT(*) AS event_count,
           MAX(created_at) AS last_event_at
         FROM viewer_events
         WHERE user_id = ?
         GROUP BY user_id
       ) e ON e.user_id = p.user_id
       WHERE p.user_id = ?`,
    );
    this.stmtSubCacheGet = this.db.prepare(
      `SELECT payload_json FROM subtitle_translation_cache WHERE cache_key = ?`,
    );
    this.stmtSubCacheSet = this.db.prepare(
      `INSERT INTO subtitle_translation_cache (cache_key, payload_json, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         created_at = excluded.created_at`,
    );
  }

  close(): void {
    this.db.close();
  }

  getActiveDefaultUserId(): string {
    if (this.cachedActiveDefaultUserId) {
      return this.cachedActiveDefaultUserId;
    }
    const row = this.stmtGetActiveSetting.get() as { value?: string } | undefined;
    const candidate = row?.value?.trim() || DEFAULT_USER_ID;
    const exists = this.stmtProfileExists.get(candidate) as { user_id?: string } | undefined;
    const resolved = exists?.user_id ?? DEFAULT_USER_ID;
    this.cachedActiveDefaultUserId = resolved;
    this.knownProfileIds.add(resolved);
    return resolved;
  }

  setActiveDefaultUserId(userId: string): ViewerProfileSummary {
    const profile = this.getProfile(userId);
    if (!profile) {
      throw new Error(`PROFILE_NOT_FOUND:${userId}`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('active_default_user_id', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(userId, now);
    this.cachedActiveDefaultUserId = userId;
    return this.getProfile(userId)!;
  }

  /** Fast hot-path existence check avoiding full profile aggregation joins. */
  ensureProfileExists(userId: string, displayName?: string, description?: string): void {
    if (this.knownProfileIds.has(userId)) return;
    const existing = this.stmtProfileExists.get(userId) as { user_id?: string } | undefined;
    if (existing?.user_id) {
      this.knownProfileIds.add(userId);
      return;
    }
    this.createProfile(userId, displayName?.trim() || userId, description?.trim() || "");
  }

  ensureProfile(
    userId: string,
    displayName?: string,
    description?: string,
  ): ViewerProfileSummary {
    const existing = this.getProfile(userId);
    if (existing) return existing;
    return this.createProfile(userId, displayName?.trim() || userId, description?.trim() || "");
  }

  createProfile(
    userId: string,
    displayName: string,
    description = "",
  ): ViewerProfileSummary {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO viewer_profiles (user_id, display_name, description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           display_name = excluded.display_name,
           description = excluded.description,
           updated_at = excluded.updated_at`,
      )
      .run(userId, displayName.trim() || userId, description.trim(), now, now);
    this.knownProfileIds.add(userId);
    return this.getProfile(userId)!;
  }

  private removedLanguages(userId: string): Set<string> {
    const row = this.db.prepare("SELECT removed_languages_json FROM viewer_profiles WHERE user_id = ?")
      .get(userId) as { removed_languages_json: string } | undefined;
    return new Set<string>(JSON.parse(row?.removed_languages_json ?? "[]"));
  }

  updateProfileMetadata(userId: string, patch: ProfileUpdateRequest): ViewerProfileSummary {
    const current = this.ensureProfile(userId);
    const nextDisplayName =
      patch.displayName !== undefined ? patch.displayName.trim() || current.displayName : current.displayName;
    const nextDescription =
      patch.description !== undefined ? patch.description.trim() : current.description;

    let nextBirthDate = current.birthDate;
    if (patch.birthDate !== undefined) {
      if (patch.birthDate === null || patch.birthDate === "") {
        nextBirthDate = null;
      } else {
        const validated = parseValidBirthDate(patch.birthDate);
        if (!validated) {
          throw new Error("INVALID_BIRTH_DATE");
        }
        nextBirthDate = validated.iso;
      }
    }

    const nextGender = patch.gender !== undefined ? parseGenderValue(patch.gender) : current.gender;
    const nextTimezone =
      patch.timezone !== undefined ? normalizeTimezone(patch.timezone) : current.timezone;
    const now = new Date().toISOString();
    const nextTastePrefs =
      patch.tastePrefs !== undefined
        ? profileTastePrefsSchema.parse({
            ...current.tastePrefs,
            ...patch.tastePrefs,
            ...(patch.tastePrefs.learningMode !== undefined &&
            patch.tastePrefs.learningModeNudgedAt === undefined
              ? { learningModeNudgedAt: now }
              : {}),
          })
        : current.tastePrefs;
    const nextLearningProfiles =
      patch.learningProfiles !== undefined
        ? normalizeLearningProfiles(patch.learningProfiles)
        : current.learningProfiles;

    const removed = this.removedLanguages(userId);
    if (patch.learningProfiles !== undefined) {
      for (const profile of current.learningProfiles) removed.add(profile.code);
      for (const profile of nextLearningProfiles) removed.delete(profile.code);
    }

    this.db
      .prepare(
        `UPDATE viewer_profiles
         SET display_name = ?,
             description = ?,
             birth_date = ?,
             gender = ?,
             timezone = ?,
             taste_prefs_json = ?,
             learning_profiles_json = ?,
             removed_languages_json = ?,
             updated_at = ?
         WHERE user_id = ?`,
      )
      .run(
        nextDisplayName,
        nextDescription,
        nextBirthDate,
        nextGender,
        nextTimezone,
        JSON.stringify(nextTastePrefs),
        JSON.stringify(nextLearningProfiles),
        JSON.stringify([...removed]),
        now,
        userId,
      );
    if (patch.tastePrefs?.learningMode !== undefined) {
      const nudgeTs = patch.tastePrefs.learningModeNudgedAt
        ? Date.parse(patch.tastePrefs.learningModeNudgedAt)
        : NaN;
      this.setFocusAnchor({
        userId,
        mode: nextTastePrefs.learningMode,
        nowMs: Number.isFinite(nudgeTs) ? nudgeTs : Date.now(),
      });
    }
    return this.getProfile(userId)!;
  }

  deleteProfile(userId: string): boolean {
    if (userId === DEFAULT_USER_ID) {
      throw new Error("CANNOT_DELETE_DEFAULT_PROFILE");
    }
    const active = this.getActiveDefaultUserId();
    const result = this.db
      .prepare(`DELETE FROM viewer_profiles WHERE user_id = ?`)
      .run(userId);
    this.knownProfileIds.delete(userId);
    if (active === userId) {
      this.cachedActiveDefaultUserId = null;
      this.setActiveDefaultUserId(DEFAULT_USER_ID);
    }
    return Number(result.changes ?? 0) > 0;
  }

  resetProfile(userId: string): void {
    this.ensureProfile(userId);
    const now = new Date().toISOString();
    this.db.exec("BEGIN");
    try {
      this.db.prepare(`DELETE FROM viewer_interactions WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_impressions WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_events WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_watch_event_dedupe WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_focus_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_exercise_surface_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_feature_affinities WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_time_affinities WHERE user_id = ?`).run(userId);
      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(now, userId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Apple App Store Guideline 5.1.1(v): Permanently deletes all Rub-Web personal data
   * owned by `userId` in a single atomic transaction (history, interactions, affinities,
   * subtitle/playback settings, exercises, OnlyDict sync cache/outbox, and external link).
   * Non-default profiles (including OnlyDict SSO `od_*` profiles) are deleted outright;
   * the built-in `owner` profile row is scrubbed of personal demographics & learning profiles.
   */
  deleteUserAccountData(userId: string): {
    deletedProfileRow: boolean;
    unlinkedOnlyDict: boolean;
  } {
    const now = new Date().toISOString();
    const active = this.getActiveDefaultUserId();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const unlinkRes = this.db
        .prepare(`DELETE FROM external_identity_links WHERE canonical_user_id = ?`)
        .run(userId);
      const unlinkedOnlyDict = Number(unlinkRes.changes ?? 0) > 0;

      this.db.prepare(`DELETE FROM viewer_exercise_submissions WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_exercise_instances WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_exercise_surface_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_exercise_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_watch_event_dedupe WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_focus_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM onlydict_sync_outbox WHERE canonical_user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM learner_sync_cache WHERE canonical_user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_subtitle_settings WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_playback_preferences WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_interactions WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_impressions WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_events WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_watch_event_dedupe WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_focus_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_exercise_surface_state WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM video_comment_likes WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM video_comments WHERE user_id = ?`).run(userId);
      this.db
        .prepare(`UPDATE video_comments SET reply_to_user_id = NULL WHERE reply_to_user_id = ?`)
        .run(userId);
      this.db.prepare(`DELETE FROM viewer_feature_affinities WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_time_affinities WHERE user_id = ?`).run(userId);

      let deletedProfileRow = false;
      if (userId !== DEFAULT_USER_ID) {
        const delRes = this.db
          .prepare(`DELETE FROM viewer_profiles WHERE user_id = ?`)
          .run(userId);
        deletedProfileRow = Number(delRes.changes ?? 0) > 0;
        this.knownProfileIds.delete(userId);
      } else {
        this.db
          .prepare(
            `UPDATE viewer_profiles
             SET birth_date = NULL,
                 gender = 'unspecified',
                 taste_prefs_json = '{}',
                 learning_profiles_json = '[]', removed_languages_json = '[]',
                 updated_at = ?
             WHERE user_id = ?`,
          )
          .run(now, userId);
      }

      this.db.exec("COMMIT");

      if (deletedProfileRow && active === userId) {
        this.cachedActiveDefaultUserId = null;
        this.setActiveDefaultUserId(DEFAULT_USER_ID);
      }

      return { deletedProfileRow, unlinkedOnlyDict };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listProfiles(): ViewerProfileSummary[] {
    const activeId = this.getActiveDefaultUserId();
    const rows = this.db
      .prepare(
        `SELECT
           p.user_id,
           p.display_name,
           p.description,
           p.birth_date,
           p.gender,
           p.timezone,
           p.taste_prefs_json,
           p.learning_profiles_json,
           p.created_at,
           p.updated_at,
           COALESCE(i.watched_videos, 0) AS watched_videos,
           COALESCE(i.liked_count, 0) AS liked_count,
           COALESCE(i.saved_count, 0) AS saved_count,
           COALESCE(i.total_watch_sec, 0) AS total_watch_sec,
           COALESCE(e.event_count, 0) AS event_count,
           e.last_event_at AS last_event_at
         FROM viewer_profiles p
         LEFT JOIN (
           SELECT
             user_id,
             SUM(CASE WHEN watch_count > 0 THEN 1 ELSE 0 END) AS watched_videos,
             SUM(CASE WHEN liked = 1 THEN 1 ELSE 0 END) AS liked_count,
             SUM(CASE WHEN saved = 1 THEN 1 ELSE 0 END) AS saved_count,
             SUM(total_watch_sec) AS total_watch_sec
           FROM viewer_interactions
           GROUP BY user_id
         ) i ON i.user_id = p.user_id
         LEFT JOIN (
           SELECT
             user_id,
             COUNT(*) AS event_count,
             MAX(created_at) AS last_event_at
           FROM viewer_events
           GROUP BY user_id
         ) e ON e.user_id = p.user_id
         ORDER BY CASE WHEN p.user_id = ? THEN 0 ELSE 1 END, p.created_at ASC`,
      )
      .all(DEFAULT_USER_ID) as unknown as Array<{
      user_id: string;
      display_name: string;
      description: string;
      birth_date: string | null;
      gender: string | null;
      timezone: string | null;
      taste_prefs_json: string | null;
      learning_profiles_json: string | null;
      created_at: string;
      updated_at: string;
      watched_videos: number;
      liked_count: number;
      saved_count: number;
      total_watch_sec: number;
      event_count: number;
      last_event_at: string | null;
    }>;

    return rows.map((row) => ({
      userId: row.user_id,
      displayName: row.display_name,
      description: row.description,
      birthDate: row.birth_date ?? null,
      gender: parseGenderValue(row.gender),
      timezone: normalizeTimezone(row.timezone),
      tastePrefs: parseTastePrefsJson(row.taste_prefs_json),
      learningProfiles: parseLearningProfilesJson(row.learning_profiles_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      isActiveDefault: row.user_id === activeId,
      watchedVideos: Number(row.watched_videos ?? 0),
      likedCount: Number(row.liked_count ?? 0),
      savedCount: Number(row.saved_count ?? 0),
      eventCount: Number(row.event_count ?? 0),
      totalWatchSec: Number((row.total_watch_sec ?? 0).toFixed(1)),
      lastEventAt: row.last_event_at ?? null,
    }));
  }

  getProfile(userId: string): ViewerProfileSummary | null {
    const activeId = this.getActiveDefaultUserId();
    const row = this.stmtGetProfileById.get(userId, userId, userId) as
      | {
          user_id: string;
          display_name: string;
          description: string;
          birth_date: string | null;
          gender: string | null;
          timezone: string | null;
          taste_prefs_json: string | null;
          learning_profiles_json: string | null;
          created_at: string;
          updated_at: string;
          watched_videos: number;
          liked_count: number;
          saved_count: number;
          total_watch_sec: number;
          event_count: number;
          last_event_at: string | null;
        }
      | undefined;
    if (!row) return null;
    this.knownProfileIds.add(row.user_id);
    return {
      userId: row.user_id,
      displayName: row.display_name,
      description: row.description,
      birthDate: row.birth_date ?? null,
      gender: parseGenderValue(row.gender),
      timezone: normalizeTimezone(row.timezone),
      tastePrefs: parseTastePrefsJson(row.taste_prefs_json),
      learningProfiles: parseLearningProfilesJson(row.learning_profiles_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      isActiveDefault: row.user_id === activeId,
      watchedVideos: Number(row.watched_videos ?? 0),
      likedCount: Number(row.liked_count ?? 0),
      savedCount: Number(row.saved_count ?? 0),
      eventCount: Number(row.event_count ?? 0),
      totalWatchSec: Number((row.total_watch_sec ?? 0).toFixed(1)),
      lastEventAt: row.last_event_at ?? null,
    };
  }

  getInteractionState(userId: string): {
    userId: string;
    displayName: string;
    likedKeys: string[];
    savedKeys: string[];
    commentCounts: Record<string, number>;
  } {
    const profile = this.ensureProfile(userId);
    const likedRows = this.db
      .prepare(
        `SELECT video_key FROM viewer_interactions
         WHERE user_id = ? AND liked = 1
         ORDER BY updated_at DESC`,
      )
      .all(userId) as unknown as Array<{ video_key: string }>;
    const savedRows = this.db
      .prepare(
        `SELECT video_key FROM viewer_interactions
         WHERE user_id = ? AND saved = 1
         ORDER BY updated_at DESC`,
      )
      .all(userId) as unknown as Array<{ video_key: string }>;
    return {
      userId: profile.userId,
      displayName: profile.displayName,
      likedKeys: likedRows.map((r) => r.video_key),
      savedKeys: savedRows.map((r) => r.video_key),
      commentCounts: this.getCommentCounts(userId),
    };
  }

  getInteraction(userId: string, videoKey: string): StoredInteraction | null {
    const row = this.db
      .prepare(
        `SELECT * FROM viewer_interactions WHERE user_id = ? AND video_key = ?`,
      )
      .get(userId, videoKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapInteractionRow(row);
  }

  getAllInteractionsMap(userId: string): Map<string, StoredInteraction> {
    const rows = this.db
      .prepare(`SELECT * FROM viewer_interactions WHERE user_id = ?`)
      .all(userId) as unknown as Array<Record<string, unknown>>;
    const map = new Map<string, StoredInteraction>();
    for (const row of rows) {
      const mapped = this.mapInteractionRow(row);
      map.set(mapped.videoKey, mapped);
    }
    return map;
  }

  private mapInteractionRow(row: Record<string, unknown>): StoredInteraction {
    return {
      userId: String(row.user_id),
      videoKey: String(row.video_key),
      liked: Number(row.liked) === 1,
      saved: Number(row.saved) === 1,
      detailsOpened: Number(row.details_opened) === 1,
      watchCount: Number(row.watch_count ?? 0),
      totalWatchSec: Number(row.total_watch_sec ?? 0),
      maxWatchRatio: Number(row.max_watch_ratio ?? 0),
      replayCount: Number(row.replay_count ?? 0),
      lastReward: Number(row.last_reward ?? 0),
      lastWatchedAt: typeof row.last_watched_at === "string" ? row.last_watched_at : null,
      updatedAt: String(row.updated_at),
    };
  }

  getAffinityMap(userId: string): Map<string, StoredAffinity> {
    const rows = this.db
      .prepare(`SELECT * FROM viewer_feature_affinities WHERE user_id = ?`)
      .all(userId) as unknown as Array<{
      user_id: string;
      axis: FeatureAxis;
      value: string;
      score: number;
      exposure_count: number;
      positive_count: number;
      negative_count: number;
      updated_at: string;
    }>;
    const map = new Map<string, StoredAffinity>();
    for (const row of rows) {
      map.set(affinityKey(row.axis, row.value), {
        userId: row.user_id,
        axis: row.axis,
        value: row.value,
        score: Number(row.score),
        exposureCount: Number(row.exposure_count),
        positiveCount: Number(row.positive_count),
        negativeCount: Number(row.negative_count),
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  getAllTimeAffinities(userId: string): StoredTimeAffinity[] {
    const rows = this.db
      .prepare(`SELECT * FROM viewer_time_affinities WHERE user_id = ?`)
      .all(userId) as unknown as Array<{
      user_id: string;
      time_bucket: TimeBucket;
      axis: TimeAffinityAxis;
      value: string;
      score: number;
      exposure_count: number;
      positive_count: number;
      negative_count: number;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      userId: row.user_id,
      timeBucket: row.time_bucket,
      axis: row.axis,
      value: row.value,
      score: Number(row.score),
      exposureCount: Number(row.exposure_count),
      positiveCount: Number(row.positive_count),
      negativeCount: Number(row.negative_count),
      updatedAt: row.updated_at,
    }));
  }

  getTimeAffinityMap(userId: string, timeBucket: TimeBucket): Map<string, StoredTimeAffinity> {
    const rows = this.db
      .prepare(
        `SELECT * FROM viewer_time_affinities WHERE user_id = ? AND time_bucket = ?`,
      )
      .all(userId, timeBucket) as unknown as Array<{
      user_id: string;
      time_bucket: TimeBucket;
      axis: TimeAffinityAxis;
      value: string;
      score: number;
      exposure_count: number;
      positive_count: number;
      negative_count: number;
      updated_at: string;
    }>;
    const map = new Map<string, StoredTimeAffinity>();
    for (const row of rows) {
      map.set(timeAffinityKey(row.axis, row.value), {
        userId: row.user_id,
        timeBucket: row.time_bucket,
        axis: row.axis,
        value: row.value,
        score: Number(row.score),
        exposureCount: Number(row.exposure_count),
        positiveCount: Number(row.positive_count),
        negativeCount: Number(row.negative_count),
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  getRecentEvents(userId: string, limit = 30): StoredEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, user_id, session_id, video_key, event_type, watch_sec,
                duration_sec, watch_ratio, replays, reward, signals_json, created_at
         FROM viewer_events
         WHERE user_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(userId, Math.max(1, Math.min(200, limit))) as unknown as Array<{
      id: number;
      user_id: string;
      session_id: string | null;
      video_key: string;
      event_type: StoredEvent["eventType"];
      watch_sec: number;
      duration_sec: number | null;
      watch_ratio: number;
      replays: number;
      reward: number;
      signals_json: string | null;
      created_at: string;
    }>;

    return rows.map((row) => ({
      id: Number(row.id),
      userId: row.user_id,
      sessionId: row.session_id ?? null,
      videoKey: row.video_key,
      eventType: row.event_type,
      watchSec: Number(row.watch_sec ?? 0),
      durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
      watchRatio: Number(row.watch_ratio ?? 0),
      replays: Number(row.replays ?? 0),
      reward: Number(row.reward ?? 0),
      ...parseWatchSignalsJson(row.signals_json),
      createdAt: row.created_at,
    }));
  }

  private countRecentQuickSkips(userId: string, nowMs: number, windowMs = 2 * 60_000): number {
    const rows = this.db
      .prepare(
        `SELECT reward, watch_ratio, signals_json, created_at
         FROM viewer_events
         WHERE user_id = ? AND event_type = 'watch'
         ORDER BY id DESC
         LIMIT 6`,
      )
      .all(userId) as Array<{
      reward: number;
      watch_ratio: number;
      signals_json: string | null;
      created_at: string;
    }>;
    let count = 0;
    for (const row of rows) {
      const ts = Date.parse(row.created_at);
      if (!Number.isFinite(ts) || nowMs - ts > windowMs) break;
      const { signals: sig, outcome } = parseWatchSignalsJson(row.signals_json);
      if (sig?.exitDirection === "prev" && (sig.dwellSec ?? 0) < 2.2) continue;
      if (outcome?.isQuickSkip ??
          (Number(row.reward) <= -0.35 || (Number(row.watch_ratio) < 0.25 && Number(row.reward) < 0))) {
        count += 1;
      } else {
        break;
      }
    }
    return count;
  }

  private applyAffinityUpdates(
    userId: string,
    features: readonly VideoFeatureItem[],
    reward: number,
    countExposure: boolean,
    nowIso: string,
    nowMs: number,
    axisMultipliers?: Partial<Record<FeatureAxis, number>>,
    options?: {
      longTermScale?: number;
      isQuickSkip?: boolean;
      recentBurstSkips?: number;
    },
  ): void {
    const selectStmt = this.db.prepare(
      `SELECT score, exposure_count, positive_count, negative_count, updated_at
       FROM viewer_feature_affinities
       WHERE user_id = ? AND axis = ? AND value = ?`,
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO viewer_feature_affinities (
         user_id, axis, value, score, exposure_count, positive_count, negative_count, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, axis, value) DO UPDATE SET
         score = excluded.score,
         exposure_count = excluded.exposure_count,
         positive_count = excluded.positive_count,
         negative_count = excluded.negative_count,
         updated_at = excluded.updated_at`,
    );

    const baseLongTermScale = clamp(options?.longTermScale ?? 1, 0, 1.2);
    const isQuickSkip = Boolean(options?.isQuickSkip);
    const recentBurstSkips = Math.max(0, options?.recentBurstSkips ?? 0);

    const seenPairs = new Set<string>();
    for (const feat of features) {
      const k = affinityKey(feat.axis, feat.value);
      if (seenPairs.has(k)) continue;
      seenPairs.add(k);

      const existing = selectStmt.get(userId, feat.axis, feat.value) as
        | {
            score: number;
            exposure_count: number;
            positive_count: number;
            negative_count: number;
            updated_at: string;
          }
        | undefined;

      const oldScore = existing ? decayScore(Number(existing.score), existing.updated_at, nowMs) : 0;
      const prevExposure = Number(existing?.exposure_count ?? 0);
      const prevPos = Number(existing?.positive_count ?? 0);
      const prevNeg = Number(existing?.negative_count ?? 0);
      const earlyBoost = prevExposure < 2 ? 1.35 : prevExposure < 5 ? 1.15 : 1.0;
      const baseLr = AXIS_LEARNING_RATES[feat.axis] ?? 0.14;
      const mult = axisMultipliers?.[feat.axis] ?? 1;
      const lr = clamp(baseLr * earlyBoost * mult, 0.05, 0.52);

      // Two-speed asymmetric long-term update:
      // A quick skip usually signals "not right now" (context/mood mismatch), NOT permanent taste rejection.
      // Protect established taste & swipe bursts; only reduce long-term affinity when rejection persists across sessions.
      let effectiveScale = baseLongTermScale;
      if (reward < 0 && isQuickSkip) {
        effectiveScale = Math.min(effectiveScale, 0.28);
        const isEstablishedTaste =
          oldScore >= 0.15 || (prevPos >= 2 && prevPos >= prevNeg);
        const lastUpdatedMs = existing ? Date.parse(existing.updated_at) : NaN;
        const hoursSinceLast = Number.isFinite(lastUpdatedMs)
          ? Math.max(0, (nowMs - lastUpdatedMs) / 3_600_000)
          : 0;
        const isCrossSessionPersistentRejection =
          prevNeg >= 2 && prevNeg > prevPos && hoursSinceLast >= 4;

        if (recentBurstSkips >= 2 && !isCrossSessionPersistentRejection) {
          effectiveScale = Math.min(effectiveScale, 0.08);
        } else if (isEstablishedTaste && !isCrossSessionPersistentRejection) {
          effectiveScale = Math.min(effectiveScale, 0.12);
        } else if (isCrossSessionPersistentRejection) {
          effectiveScale = Math.max(effectiveScale, 0.6);
        }
      }

      const rawStep = lr * (reward - 0.45 * oldScore);
      const nextScore = clamp(oldScore + rawStep * effectiveScale, -1.5, 1.5);
      const nextExposure = prevExposure + (countExposure ? 1 : 0);
      const nextPos = prevPos + (reward >= 0.2 ? 1 : 0);
      const nextNeg = prevNeg + (reward <= -0.25 ? 1 : 0);

      upsertStmt.run(
        userId,
        feat.axis,
        feat.value,
        Number(nextScore.toFixed(4)),
        nextExposure,
        nextPos,
        nextNeg,
        nowIso,
      );
    }
  }

  private applyTimeAffinityUpdates(
    userId: string,
    timezone: string,
    features: readonly VideoFeatureItem[],
    cognitiveTier: CognitiveTier | undefined,
    reward: number,
    countExposure: boolean,
    nowIso: string,
    nowMs: number,
  ): void {
    const timeBucket = resolveTimeBucket(nowMs, timezone);
    const timeItems: Array<{ axis: TimeAffinityAxis; value: string; lr: number }> = [];

    for (const feat of features) {
      if (feat.axis === "big_topic") {
        timeItems.push({ axis: "big_topic", value: feat.value, lr: 0.24 });
      } else if (feat.axis === "primary_topic") {
        timeItems.push({ axis: "primary_topic", value: feat.value, lr: 0.26 });
      } else if (feat.axis === "duration_bucket") {
        timeItems.push({ axis: "duration_bucket", value: feat.value, lr: 0.16 });
      }
    }
    if (cognitiveTier) {
      timeItems.push({ axis: "cognitive_tier", value: cognitiveTier, lr: 0.28 });
    }
    if (timeItems.length === 0) return;

    const selectStmt = this.db.prepare(
      `SELECT score, exposure_count, positive_count, negative_count, updated_at
       FROM viewer_time_affinities
       WHERE user_id = ? AND time_bucket = ? AND axis = ? AND value = ?`,
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO viewer_time_affinities (
         user_id, time_bucket, axis, value, score, exposure_count, positive_count, negative_count, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, time_bucket, axis, value) DO UPDATE SET
         score = excluded.score,
         exposure_count = excluded.exposure_count,
         positive_count = excluded.positive_count,
         negative_count = excluded.negative_count,
         updated_at = excluded.updated_at`,
    );

    const seen = new Set<string>();
    for (const item of timeItems) {
      const k = timeAffinityKey(item.axis, item.value);
      if (seen.has(k)) continue;
      seen.add(k);

      const existing = selectStmt.get(userId, timeBucket, item.axis, item.value) as
        | {
            score: number;
            exposure_count: number;
            positive_count: number;
            negative_count: number;
            updated_at: string;
          }
        | undefined;
      const oldScore = existing ? decayScore(Number(existing.score), existing.updated_at, nowMs) : 0;
      const prevExposure = Number(existing?.exposure_count ?? 0);
      const earlyBoost = prevExposure < 2 ? 1.25 : 1.0;
      const lr = clamp(item.lr * earlyBoost, 0.08, 0.42);
      const nextScore = clamp(oldScore + lr * (reward - 0.42 * oldScore), -1.5, 1.5);
      const nextExposure = prevExposure + (countExposure ? 1 : 0);
      const nextPos = Number(existing?.positive_count ?? 0) + (reward >= 0.2 ? 1 : 0);
      const nextNeg = Number(existing?.negative_count ?? 0) + (reward <= -0.25 ? 1 : 0);

      upsertStmt.run(
        userId,
        timeBucket,
        item.axis,
        item.value,
        Number(nextScore.toFixed(4)),
        nextExposure,
        nextPos,
        nextNeg,
        nowIso,
      );
    }
  }

  private pruneEvents(userId: string): void {
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM viewer_events WHERE user_id = ?`)
      .get(userId) as { cnt?: number } | undefined;
    if ((countRow?.cnt ?? 0) <= MAX_EVENTS_PER_USER) return;
    this.db
      .prepare(
        `DELETE FROM viewer_events
         WHERE user_id = ?
           AND id NOT IN (
             SELECT id FROM viewer_events
             WHERE user_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
      )
      .run(userId, userId, MAX_EVENTS_PER_USER);
  }

  recordImpression(decision: FeedDecision, firstWatchId: number | bigint | null = null) {
    const { id, userId, videoKey, ...context } = decision;
    const inserted = this.db.prepare(
      `INSERT INTO viewer_impressions(decision_id,user_id,video_key,context_json,shown_at,first_watch_id)
       VALUES (?,?,?,?,?,?) ON CONFLICT(decision_id) DO NOTHING`,
    ).run(id, userId, videoKey, JSON.stringify(context), new Date().toISOString(), firstWatchId);
    if (!inserted.changes && firstWatchId !== null) {
      this.db.prepare(
        `UPDATE viewer_impressions SET first_watch_id = ?
         WHERE decision_id = ? AND user_id = ? AND video_key = ? AND first_watch_id IS NULL`,
      ).run(firstWatchId, id, userId, videoKey);
    }
    if (inserted.changes) {
      this.db.prepare(
        `DELETE FROM viewer_impressions WHERE user_id = ? AND id <= (
          SELECT id FROM viewer_impressions WHERE user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?
        )`,
      ).run(userId, userId, MAX_EVENTS_PER_USER);
    }
  }

  getDeliveryMetrics(userId: string) {
    const rows = this.db.prepare(
      `SELECT i.context_json, e.signals_json, e.duration_sec
       FROM viewer_impressions i LEFT JOIN viewer_events e
         ON e.id = i.first_watch_id AND e.user_id = i.user_id
       WHERE i.user_id = ? ORDER BY i.id DESC LIMIT 200`,
    ).all(userId) as unknown as Array<{
      context_json: string; signals_json: string | null; duration_sec: number | null;
    }>;
    const counts = () => ({ shown: 0, watched: 0, skips: 0, complete: 0, study: 0 });
    const total = counts();
    const slots = { exploit: counts(), explore: counts(), relief: counts(), fresh: counts() };
    const modes = { chill: counts(), balanced: counts(), focus: counts() };
    const durations = { short: counts(), medium: counts(), long: counts(), unknown: counts() };
    for (const row of rows) {
      const context = JSON.parse(row.context_json) as FeedDecision;
      const { outcome } = parseWatchSignalsJson(row.signals_json);
      const seconds = row.duration_sec;
      const duration = !seconds ? "unknown" : seconds < 60 ? "short" : seconds < 180 ? "medium" : "long";
      const groups = [total, slots[context.slot], modes[context.activeMode]];
      if (outcome) groups.push(durations[duration]);
      for (const group of groups) {
        if (!group) continue;
        group.shown++;
        if (!outcome) continue;
        group.watched++;
        if (outcome.isQuickSkip) group.skips++;
        if (outcome.signalKind === "clean_complete") group.complete++;
        if (outcome.learningIntent) group.study++;
      }
    }
    const exercises = this.getRecentExerciseSubmissions(userId, 30);
    return {
      total, slots, modes, durations,
      cloze: { submitted: exercises.length, skipped: exercises.filter((e) => e.skipped).length },
    };
  }

  resolveDefaultFocusLanguage(profile: ViewerProfileSummary): FocusLanguage | null {
    const preferred = profile.learningProfiles.find(
      (p) => p.isPreferred && (p.code === "en" || p.code === "zh"),
    );
    if (preferred) return preferred.code as FocusLanguage;
    const firstSupported = profile.learningProfiles.find(
      (p) => p.code === "en" || p.code === "zh",
    );
    return firstSupported ? (firstSupported.code as FocusLanguage) : null;
  }

  /** Strictly read-only query for viewer_focus_state (NEVER mutates storage). */
  getFocusState(userId: string): StoredFocusState | null {
    const row = this.db
      .prepare(`SELECT * FROM viewer_focus_state WHERE user_id = ?`)
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const rawZone = String(row.resolved_zone ?? "balanced");
    const resolvedZone: FocusZone =
      rawZone === "chill" || rawZone === "focus" || rawZone === "balanced"
        ? rawZone
        : "balanced";
    const rawLang = typeof row.focus_language === "string" ? row.focus_language.trim().toLowerCase() : "";
    const focusLanguage: FocusLanguage | null =
      rawLang === "en" || rawLang === "zh" ? rawLang : null;
    return {
      userId: String(row.user_id),
      confirmedScore: Number(row.confirmed_score ?? 50),
      resolvedZone,
      exerciseIntensity: Number(row.exercise_intensity ?? DEFAULT_EXERCISE_INTENSITY),
      focusLanguage,
      softAnchorScore:
        row.soft_anchor_score === null || row.soft_anchor_score === undefined
          ? null
          : Number(row.soft_anchor_score),
      softAnchorStartedAt:
        typeof row.soft_anchor_started_at === "string" ? row.soft_anchor_started_at : null,
      softAnchorTtlSec: Math.max(
        60,
        Number(row.soft_anchor_ttl_sec ?? DEFAULT_SOFT_ANCHOR_TTL_SEC),
      ),
      softAnchorExpiresAt:
        typeof row.soft_anchor_expires_at === "string" ? row.soft_anchor_expires_at : null,
      midVideoMutedUntil:
        typeof row.mid_video_muted_until === "string" ? row.mid_video_muted_until : null,
      updatedAt: String(row.updated_at ?? new Date().toISOString()),
    };
  }

  private upsertFocusStateInTransaction(state: StoredFocusState): void {
    this.db
      .prepare(
        `INSERT INTO viewer_focus_state (
           user_id, confirmed_score, resolved_zone, exercise_intensity, focus_language,
           soft_anchor_score, soft_anchor_started_at, soft_anchor_ttl_sec, soft_anchor_expires_at,
           mid_video_muted_until, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           confirmed_score = excluded.confirmed_score,
           resolved_zone = excluded.resolved_zone,
           exercise_intensity = excluded.exercise_intensity,
           focus_language = excluded.focus_language,
           soft_anchor_score = excluded.soft_anchor_score,
           soft_anchor_started_at = excluded.soft_anchor_started_at,
           soft_anchor_ttl_sec = excluded.soft_anchor_ttl_sec,
           soft_anchor_expires_at = excluded.soft_anchor_expires_at,
           mid_video_muted_until = excluded.mid_video_muted_until,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.userId,
        Number(clamp(state.confirmedScore, 0, 100).toFixed(1)),
        state.resolvedZone,
        Number(clamp(state.exerciseIntensity, 0, 1).toFixed(3)),
        state.focusLanguage,
        state.softAnchorScore === null ? null : Number(clamp(state.softAnchorScore, 0, 100).toFixed(1)),
        state.softAnchorStartedAt,
        Math.max(60, Math.trunc(state.softAnchorTtlSec || DEFAULT_SOFT_ANCHOR_TTL_SEC)),
        state.softAnchorExpiresAt,
        state.midVideoMutedUntil,
        state.updatedAt,
      );
  }

  /**
   * Must be called inside an active BEGIN IMMEDIATE transaction.
   * Evaluates decayed (preScore, preZone) BEFORE applying bounded delta, then resolves postZone
   * exclusively via resolveFocusZone(postScore, preZone).
   */
  private applyFocusDeltaInTransaction(params: {
    profile: ViewerProfileSummary;
    focusDelta: number;
    intensityDelta?: number;
    midVideoMutedUntil?: string | null | undefined;
    nowMs: number;
    nowIso: string;
  }): {
    score: number;
    zone: FocusZone;
    exerciseIntensity: number;
    focusLanguage: FocusLanguage | null;
    midVideoMuted: boolean;
  } {
    const dbState = this.getFocusState(params.profile.userId);
    const defaultLang = this.resolveDefaultFocusLanguage(params.profile);
    const learningActive = params.profile.learningProfiles.some(
      (p) => p.code === "en" || p.code === "zh",
    );
    const pre = evaluateEffectiveFocus(dbState, {
      nowMs: params.nowMs,
      timezone: params.profile.timezone,
      learnVsFunSlider: params.profile.tastePrefs.learnVsFun,
      learningActive,
      defaultFocusLanguage: defaultLang,
    });

    const boundedDelta = clamp(params.focusDelta, FOCUS_DELTA_MIN, FOCUS_DELTA_MAX);
    const postScore = Number(clamp(pre.score + boundedDelta, 0, 100).toFixed(1));
    const postZone = resolveFocusZone(postScore, pre.zone);
    const postIntensity = Number(
      clamp(pre.exerciseIntensity + (params.intensityDelta ?? 0), 0, 1).toFixed(3),
    );
    const activeAnchor =
      dbState &&
      dbState.softAnchorScore !== null &&
      dbState.softAnchorExpiresAt &&
      Date.parse(dbState.softAnchorExpiresAt) > params.nowMs;
    const nextMutedUntil =
      params.midVideoMutedUntil !== undefined
        ? params.midVideoMutedUntil
        : pre.midVideoMutedUntil;
    const focusLanguage = dbState?.focusLanguage ?? defaultLang;

    // When real behavioral delta arrives, advance the softAnchor with postScore so live actions
    // are never rubber-banded backwards while preserving idle linear anchor decay w(t).
    const nextAnchorScore = activeAnchor
      ? boundedDelta !== 0
        ? postScore
        : dbState!.softAnchorScore
      : null;

    this.upsertFocusStateInTransaction({
      userId: params.profile.userId,
      confirmedScore: postScore,
      resolvedZone: postZone,
      exerciseIntensity: postIntensity,
      focusLanguage,
      softAnchorScore: nextAnchorScore,
      softAnchorStartedAt: activeAnchor ? dbState!.softAnchorStartedAt : null,
      softAnchorTtlSec: activeAnchor ? dbState!.softAnchorTtlSec : DEFAULT_SOFT_ANCHOR_TTL_SEC,
      softAnchorExpiresAt: activeAnchor ? dbState!.softAnchorExpiresAt : null,
      midVideoMutedUntil: nextMutedUntil,
      updatedAt: params.nowIso,
    });

    return {
      score: postScore,
      zone: postZone,
      exerciseIntensity: postIntensity,
      focusLanguage,
      midVideoMuted: Boolean(nextMutedUntil && Date.parse(nextMutedUntil) > params.nowMs),
    };
  }

  /**
   * Explicitly updates user Focus controls (mode preset, 0-100 target score, focusLanguage, or mid-video mute)
   * atomically inside one BEGIN IMMEDIATE transaction. Takes effect immediately and decays smoothly via softAnchor.
   */
  setFocusAnchor(params: {
    userId: string;
    mode?: LearningMode;
    targetScore?: number;
    focusLanguage?: FocusLanguage;
    muteMidVideoForSession?: boolean;
    resetAnchor?: boolean;
    ttlSec?: number;
    nowMs?: number;
  }): StoredFocusState {
    const profile = this.ensureProfile(params.userId);
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const defaultLang = this.resolveDefaultFocusLanguage(profile);
    const learningActive = profile.learningProfiles.some(
      (p) => p.code === "en" || p.code === "zh",
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const dbState = this.getFocusState(params.userId);
      const pre = evaluateEffectiveFocus(dbState, {
        nowMs,
        timezone: profile.timezone,
        learnVsFunSlider: profile.tastePrefs.learnVsFun,
        learningActive,
        defaultFocusLanguage: defaultLang,
      });

      const resolvedTargetScore =
        params.targetScore !== undefined
          ? Number(clamp(params.targetScore, 0, 100).toFixed(1))
          : params.mode !== undefined
            ? MODE_ANCHOR_SCORES[params.mode]
            : null;

      let nextScore = pre.score;
      let nextZone = pre.zone;
      let nextAnchorScore =
        dbState &&
        dbState.softAnchorScore !== null &&
        dbState.softAnchorExpiresAt &&
        Date.parse(dbState.softAnchorExpiresAt) > nowMs
          ? dbState.softAnchorScore
          : null;
      let nextAnchorStart = nextAnchorScore !== null ? dbState?.softAnchorStartedAt ?? null : null;
      let nextAnchorTtl = nextAnchorScore !== null ? dbState?.softAnchorTtlSec ?? DEFAULT_SOFT_ANCHOR_TTL_SEC : DEFAULT_SOFT_ANCHOR_TTL_SEC;
      let nextAnchorExpires = nextAnchorScore !== null ? dbState?.softAnchorExpiresAt ?? null : null;

      if (params.resetAnchor) {
        nextAnchorScore = null;
        nextAnchorStart = null;
        nextAnchorExpires = null;
      } else if (resolvedTargetScore !== null) {
        const ttlSec = Math.max(60, Math.min(3600, Math.trunc(params.ttlSec ?? DEFAULT_SOFT_ANCHOR_TTL_SEC)));
        nextScore = resolvedTargetScore;
        nextZone = resolveFocusZone(resolvedTargetScore, pre.zone);
        nextAnchorScore = resolvedTargetScore;
        nextAnchorStart = nowIso;
        nextAnchorTtl = ttlSec;
        nextAnchorExpires = new Date(nowMs + ttlSec * 1000).toISOString();
      }

      const nextFocusLanguage: FocusLanguage | null =
        params.focusLanguage !== undefined ? params.focusLanguage : (dbState?.focusLanguage ?? defaultLang);

      let nextMutedUntil = pre.midVideoMutedUntil;
      if (params.muteMidVideoForSession === true) {
        nextMutedUntil = new Date(nowMs + DEFAULT_MID_VIDEO_MUTE_MS).toISOString();
      } else if (params.muteMidVideoForSession === false) {
        nextMutedUntil = null;
      }

      const nextState: StoredFocusState = {
        userId: params.userId,
        confirmedScore: nextScore,
        resolvedZone: nextZone,
        exerciseIntensity: pre.exerciseIntensity,
        focusLanguage: nextFocusLanguage,
        softAnchorScore: nextAnchorScore,
        softAnchorStartedAt: nextAnchorStart,
        softAnchorTtlSec: nextAnchorTtl,
        softAnchorExpiresAt: nextAnchorExpires,
        midVideoMutedUntil: nextMutedUntil,
        updatedAt: nowIso,
      };
      this.upsertFocusStateInTransaction(nextState);

      // Keep legacy tastePrefs.learningMode mirrored when user picks a mode/score
      if (resolvedTargetScore !== null) {
        const mirroredTaste = profileTastePrefsSchema.parse({
          ...profile.tastePrefs,
          learningMode: nextZone,
          learningModeNudgedAt: nowIso,
        });
        this.db
          .prepare(`UPDATE viewer_profiles SET taste_prefs_json = ?, updated_at = ? WHERE user_id = ?`)
          .run(JSON.stringify(mirroredTaste), nowIso, params.userId);
      }

      this.db.exec("COMMIT");
      return nextState;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  private noteVideoWatchedForPacingInTransaction(
    userId: string,
    language: FocusLanguage | null,
    nowMs: number,
    nowIso: string,
  ): void {
    // 1. Legacy viewer_exercise_state
    const cur = this.getExerciseState(userId);
    const nextCooldownVideos = Math.max(0, cur.cooldownRemainingVideos - 1);
    let nextCooldownUntil = cur.cooldownUntil;
    if (nextCooldownUntil && Date.parse(nextCooldownUntil) <= nowMs) {
      nextCooldownUntil = null;
    }
    this.db
      .prepare(
        `INSERT INTO viewer_exercise_state (
           user_id, consecutive_skips, cooldown_remaining_videos, cooldown_until,
           videos_since_last_exercise, total_completed, total_correct, total_skipped, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           cooldown_remaining_videos = excluded.cooldown_remaining_videos,
           cooldown_until = excluded.cooldown_until,
           videos_since_last_exercise = excluded.videos_since_last_exercise,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        cur.consecutiveSkips,
        nextCooldownVideos,
        nextCooldownUntil,
        cur.videosSinceLastExercise + 1,
        cur.totalCompleted,
        cur.totalCorrect,
        cur.totalSkipped,
        nowIso,
      );

    // 2. Surface-separated & language-separated viewer_exercise_surface_state
    if (language) {
      for (const surface of ["post_video_recall", "mid_video_check"] as const) {
        const s = this.getSurfaceExerciseState(userId, surface, language);
        const sNextCooldown = Math.max(0, s.cooldownRemainingVideos - 1);
        const sNextUntil =
          s.cooldownUntil && Date.parse(s.cooldownUntil) > nowMs ? s.cooldownUntil : null;
        this.db
          .prepare(
            `INSERT INTO viewer_exercise_surface_state (
               user_id, surface, language, consecutive_skips, cooldown_remaining_videos,
               cooldown_until, videos_since_last, total_completed, total_correct, total_skipped, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(user_id, surface, language) DO UPDATE SET
               cooldown_remaining_videos = excluded.cooldown_remaining_videos,
               cooldown_until = excluded.cooldown_until,
               videos_since_last = excluded.videos_since_last,
               updated_at = excluded.updated_at`,
          )
          .run(
            userId,
            surface,
            language,
            s.consecutiveSkips,
            sNextCooldown,
            sNextUntil,
            s.videosSinceLast + 1,
            s.totalCompleted,
            s.totalCorrect,
            s.totalSkipped,
            nowIso,
          );
      }
    }
  }

  recordWatchEvent(params: {
    eventId?: string | null;
    decision?: FeedDecision;
    outcome?: WatchOutcome;
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    watchSec: number;
    durationSec: number | null;
    watchRatio: number;
    replays: number;
    detailsOpened?: boolean;
    signals?: WatchMicroSignals;
    axisMultipliers?: Partial<Record<FeatureAxis, number>>;
    longTermScale?: number;
    isQuickSkip?: boolean;
    reward: number;
    features: readonly VideoFeatureItem[];
    cognitiveTier?: CognitiveTier;
    focusDelta?: number;
    skipFocusUpdate?: boolean;
    videoLanguage?: FocusLanguage | null;
    countForExercisePacing?: boolean;
    nowIso?: string;
  }): RecordWatchEventResult {
    const profile = this.ensureProfile(params.userId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const cleanEventId = params.eventId?.trim() || null;
    const signalsJson = serializeWatchSignals(params.signals, params.outcome, params.decision?.id);
    const inferredQuickSkip =
      params.isQuickSkip ??
      (params.reward <= -0.35 &&
        params.signals?.exitDirection !== "prev" &&
        params.watchRatio < 0.3);
    const defaultLang = this.resolveDefaultFocusLanguage(profile);
    const learningActive = profile.learningProfiles.some(
      (p) => p.code === "en" || p.code === "zh",
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Idempotency FIRST inside transaction: retries NEVER double-count score, watch_count, cooldowns, or updated_at!
      if (cleanEventId) {
        const dup = this.db
          .prepare(
            `SELECT reward, focus_score, focus_zone
             FROM viewer_watch_event_dedupe
             WHERE user_id = ? AND event_id = ?`,
          )
          .get(params.userId, cleanEventId) as
          | { reward: number; focus_score: number; focus_zone: string }
          | undefined;
        if (dup) {
          const curFocus = evaluateEffectiveFocus(this.getFocusState(params.userId), {
            nowMs,
            timezone: profile.timezone,
            learnVsFunSlider: profile.tastePrefs.learnVsFun,
            learningActive,
            defaultFocusLanguage: defaultLang,
          });
          this.db.exec("COMMIT");
          return {
            idempotentReplay: true,
            reward: Number(dup.reward),
            focusScore: Number(dup.focus_score),
            focusZone: (dup.focus_zone === "chill" || dup.focus_zone === "focus" || dup.focus_zone === "balanced"
              ? dup.focus_zone
              : curFocus.zone) as FocusZone,
            focusLanguage: curFocus.focusLanguage,
            exerciseIntensity: curFocus.exerciseIntensity,
          };
        }
      }

      const recentBurstSkips = inferredQuickSkip
        ? this.countRecentQuickSkips(params.userId, nowMs)
        : 0;

      const existing = this.getInteraction(params.userId, params.videoKey);
      this.db
        .prepare(
          `INSERT INTO viewer_interactions (
             user_id, video_key, liked, saved, details_opened, watch_count,
             total_watch_sec, max_watch_ratio, replay_count, last_reward,
             last_watched_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, video_key) DO UPDATE SET
             details_opened = CASE WHEN excluded.details_opened = 1 THEN 1 ELSE viewer_interactions.details_opened END,
             watch_count = viewer_interactions.watch_count + 1,
             total_watch_sec = viewer_interactions.total_watch_sec + excluded.total_watch_sec,
             max_watch_ratio = MAX(viewer_interactions.max_watch_ratio, excluded.max_watch_ratio),
             replay_count = viewer_interactions.replay_count + excluded.replay_count,
             last_reward = excluded.last_reward,
             last_watched_at = excluded.last_watched_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.userId,
          params.videoKey,
          existing?.liked ? 1 : 0,
          existing?.saved ? 1 : 0,
          params.detailsOpened ? 1 : existing?.detailsOpened ? 1 : 0,
          1,
          Number(params.watchSec.toFixed(2)),
          Number(params.watchRatio.toFixed(4)),
          params.replays,
          Number(params.reward.toFixed(4)),
          nowIso,
          nowIso,
        );

      const watch = this.db
        .prepare(
          `INSERT INTO viewer_events (
             user_id, session_id, video_key, event_type, watch_sec,
             duration_sec, watch_ratio, replays, reward, signals_json, created_at
           ) VALUES (?, ?, ?, 'watch', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.userId,
          params.sessionId ?? null,
          params.videoKey,
          Number(params.watchSec.toFixed(2)),
          params.durationSec,
          Number(params.watchRatio.toFixed(4)),
          params.replays,
          Number(params.reward.toFixed(4)),
          signalsJson,
          nowIso,
        );

      if (params.decision) this.recordImpression(params.decision, watch.lastInsertRowid);

      this.applyAffinityUpdates(
        params.userId,
        params.features,
        params.reward,
        true,
        nowIso,
        nowMs,
        params.axisMultipliers,
        {
          longTermScale: params.longTermScale,
          isQuickSkip: inferredQuickSkip,
          recentBurstSkips,
        },
      );
      this.applyTimeAffinityUpdates(
        params.userId,
        profile.timezone,
        params.features,
        params.cognitiveTier,
        inferredQuickSkip ? Number((params.reward * 0.7).toFixed(4)) : params.reward,
        true,
        nowIso,
        nowMs,
      );

      // Update Focus state atomically inside the SAME transaction (decay-before-delta!)
      let focusOut: {
        score: number;
        zone: FocusZone;
        exerciseIntensity: number;
        focusLanguage: FocusLanguage | null;
      };
      if (!params.skipFocusUpdate) {
        const effectiveFocusDelta =
          params.focusDelta !== undefined
            ? params.focusDelta
            : computeWatchFocusDelta({
                archetype:
                  params.cognitiveTier === "high"
                    ? "pure_study"
                    : params.cognitiveTier === "low"
                      ? "pure_relief"
                      : "stealth_learning",
                cognitiveTier: params.cognitiveTier ?? "medium",
                durationSec: params.durationSec,
                watchRatio: params.watchRatio,
                dwellSec: params.signals?.dwellSec ?? params.watchSec,
                reward: params.reward,
                replays: params.replays,
                isQuickSkip: inferredQuickSkip,
                exitDirection: params.signals?.exitDirection,
                hasStudyMicro: Boolean(
                  params.outcome?.learningIntent ||
                    (params.signals?.subtitleInteractions ?? 0) > 0 ||
                    (params.signals?.seekBackCount ?? 0) > 0 ||
                    params.signals?.slowdownUsed,
                ),
                consecutiveStudySkips: recentBurstSkips,
              });
        focusOut = this.applyFocusDeltaInTransaction({
          profile,
          focusDelta: effectiveFocusDelta,
          nowMs,
          nowIso,
        });
      } else {
        const evaluated = evaluateEffectiveFocus(this.getFocusState(params.userId), {
          nowMs,
          timezone: profile.timezone,
          learnVsFunSlider: profile.tastePrefs.learnVsFun,
          learningActive,
          defaultFocusLanguage: defaultLang,
        });
        focusOut = {
          score: evaluated.score,
          zone: evaluated.zone,
          exerciseIntensity: evaluated.exerciseIntensity,
          focusLanguage: evaluated.focusLanguage,
        };
      }

      if (params.countForExercisePacing) {
        this.noteVideoWatchedForPacingInTransaction(
          params.userId,
          params.videoLanguage ?? null,
          nowMs,
          nowIso,
        );
      }

      if (cleanEventId) {
        this.db
          .prepare(
            `INSERT INTO viewer_watch_event_dedupe (
               user_id, event_id, video_key, reward, focus_score, focus_zone, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            params.userId,
            cleanEventId,
            params.videoKey,
            Number(params.reward.toFixed(4)),
            focusOut.score,
            focusOut.zone,
            nowIso,
          );
        // Prune dedupe table per user beyond 2,000 rows
        this.db
          .prepare(
            `DELETE FROM viewer_watch_event_dedupe
             WHERE user_id = ?
               AND rowid NOT IN (
                 SELECT rowid FROM viewer_watch_event_dedupe
                 WHERE user_id = ?
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 2000
               )`,
          )
          .run(params.userId, params.userId);
      }

      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(nowIso, params.userId);
      this.pruneEvents(params.userId);
      this.db.exec("COMMIT");

      return {
        idempotentReplay: false,
        reward: Number(params.reward.toFixed(4)),
        focusScore: focusOut.score,
        focusZone: focusOut.zone,
        focusLanguage: focusOut.focusLanguage,
        exerciseIntensity: focusOut.exerciseIntensity,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  }

  recordToggleInteraction(params: {
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    kind: "like" | "save";
    value: boolean;
    features: readonly VideoFeatureItem[];
    cognitiveTier?: CognitiveTier;
    nowIso?: string;
  }): { changed: boolean; reward: number } {
    const profile = this.ensureProfile(params.userId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const existing = this.getInteraction(params.userId, params.videoKey);
    const prevValue = params.kind === "like" ? Boolean(existing?.liked) : Boolean(existing?.saved);
    if (prevValue === params.value) {
      return { changed: false, reward: 0 };
    }

    const reward =
      params.kind === "like"
        ? params.value
          ? 0.68
          : -0.48
        : params.value
          ? 0.9
          : -0.55;
    const eventType: StoredEvent["eventType"] =
      params.kind === "like"
        ? params.value
          ? "like"
          : "unlike"
        : params.value
          ? "save"
          : "unsave";

    this.db.exec("BEGIN");
    try {
      const nextLiked = params.kind === "like" ? (params.value ? 1 : 0) : existing?.liked ? 1 : 0;
      const nextSaved = params.kind === "save" ? (params.value ? 1 : 0) : existing?.saved ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO viewer_interactions (
             user_id, video_key, liked, saved, details_opened, watch_count,
             total_watch_sec, max_watch_ratio, replay_count, last_reward,
             last_watched_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, video_key) DO UPDATE SET
             liked = excluded.liked,
             saved = excluded.saved,
             last_reward = excluded.last_reward,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.userId,
          params.videoKey,
          nextLiked,
          nextSaved,
          existing?.detailsOpened ? 1 : 0,
          existing?.watchCount ?? 0,
          existing?.totalWatchSec ?? 0,
          existing?.maxWatchRatio ?? 0,
          existing?.replayCount ?? 0,
          Number(reward.toFixed(4)),
          existing?.lastWatchedAt ?? null,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO viewer_events (
             user_id, session_id, video_key, event_type, watch_sec,
             duration_sec, watch_ratio, replays, reward, created_at
           ) VALUES (?, ?, ?, ?, 0, NULL, 0, 0, ?, ?)`,
        )
        .run(params.userId, params.sessionId ?? null, params.videoKey, eventType, reward, nowIso);

      this.applyAffinityUpdates(params.userId, params.features, reward, false, nowIso, nowMs);
      this.applyTimeAffinityUpdates(
        params.userId,
        profile.timezone,
        params.features,
        params.cognitiveTier,
        reward,
        false,
        nowIso,
        nowMs,
      );
      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(nowIso, params.userId);
      this.pruneEvents(params.userId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { changed: true, reward };
  }

  recordDetailsOpen(params: {
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    features: readonly VideoFeatureItem[];
    cognitiveTier?: CognitiveTier;
    nowIso?: string;
  }): { changed: boolean; reward: number } {
    const profile = this.ensureProfile(params.userId);
    const existing = this.getInteraction(params.userId, params.videoKey);
    if (existing?.detailsOpened) {
      return { changed: false, reward: 0 };
    }
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const reward = 0.28;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO viewer_interactions (
             user_id, video_key, liked, saved, details_opened, watch_count,
             total_watch_sec, max_watch_ratio, replay_count, last_reward,
             last_watched_at, updated_at
           ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, video_key) DO UPDATE SET
             details_opened = 1,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.userId,
          params.videoKey,
          existing?.liked ? 1 : 0,
          existing?.saved ? 1 : 0,
          existing?.watchCount ?? 0,
          existing?.totalWatchSec ?? 0,
          existing?.maxWatchRatio ?? 0,
          existing?.replayCount ?? 0,
          existing?.lastReward ?? reward,
          existing?.lastWatchedAt ?? null,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO viewer_events (
             user_id, session_id, video_key, event_type, watch_sec,
             duration_sec, watch_ratio, replays, reward, created_at
           ) VALUES (?, ?, ?, 'details', 0, NULL, 0, 0, ?, ?)`,
        )
        .run(params.userId, params.sessionId ?? null, params.videoKey, reward, nowIso);

      this.applyAffinityUpdates(params.userId, params.features, reward, false, nowIso, nowMs);
      this.applyTimeAffinityUpdates(
        params.userId,
        profile.timezone,
        params.features,
        params.cognitiveTier,
        reward,
        false,
        nowIso,
        nowMs,
      );
      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(nowIso, params.userId);
      this.pruneEvents(params.userId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { changed: true, reward };
  }

  recordMicroAction(params: {
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    action: "creator_visit" | "external_open";
    features: readonly VideoFeatureItem[];
    cognitiveTier?: CognitiveTier;
    nowIso?: string;
  }): { changed: boolean; reward: number } {
    const profile = this.ensureProfile(params.userId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();

    // Dedupe repeated clicks on the same video+action within 30 minutes
    const recentDup = this.db
      .prepare(
        `SELECT created_at FROM viewer_events
         WHERE user_id = ? AND video_key = ? AND event_type = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(params.userId, params.videoKey, params.action) as { created_at?: string } | undefined;
    if (recentDup?.created_at) {
      const prevMs = Date.parse(recentDup.created_at);
      if (Number.isFinite(prevMs) && nowMs - prevMs < 30 * 60_000) {
        return { changed: false, reward: 0 };
      }
    }

    const reward = params.action === "creator_visit" ? 0.5 : 0.38;
    const axisMultipliers: Partial<Record<FeatureAxis, number>> | undefined =
      params.action === "creator_visit" ? { creator: 1.6 } : undefined;
    const existing = this.getInteraction(params.userId, params.videoKey);

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO viewer_interactions (
             user_id, video_key, liked, saved, details_opened, watch_count,
             total_watch_sec, max_watch_ratio, replay_count, last_reward,
             last_watched_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, video_key) DO UPDATE SET
             updated_at = excluded.updated_at`,
        )
        .run(
          params.userId,
          params.videoKey,
          existing?.liked ? 1 : 0,
          existing?.saved ? 1 : 0,
          existing?.detailsOpened ? 1 : 0,
          existing?.watchCount ?? 0,
          existing?.totalWatchSec ?? 0,
          existing?.maxWatchRatio ?? 0,
          existing?.replayCount ?? 0,
          existing?.lastReward ?? reward,
          existing?.lastWatchedAt ?? null,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO viewer_events (
             user_id, session_id, video_key, event_type, watch_sec,
             duration_sec, watch_ratio, replays, reward, created_at
           ) VALUES (?, ?, ?, ?, 0, NULL, 0, 0, ?, ?)`,
        )
        .run(
          params.userId,
          params.sessionId ?? null,
          params.videoKey,
          params.action,
          reward,
          nowIso,
        );

      this.applyAffinityUpdates(
        params.userId,
        params.features,
        reward,
        false,
        nowIso,
        nowMs,
        axisMultipliers,
      );
      this.applyTimeAffinityUpdates(
        params.userId,
        profile.timezone,
        params.features,
        params.cognitiveTier,
        reward,
        false,
        nowIso,
        nowMs,
      );
      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(nowIso, params.userId);
      this.pruneEvents(params.userId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { changed: true, reward };
  }

  getSubtitleSettings(userId: string): SubtitleSettings {
    this.ensureProfile(userId);
    const row = this.db
      .prepare(`SELECT settings_json FROM viewer_subtitle_settings WHERE user_id = ?`)
      .get(userId) as { settings_json?: string } | undefined;
    if (!row?.settings_json) {
      return { ...DEFAULT_SUBTITLE_SETTINGS };
    }
    try {
      const parsed = subtitleSettingsSchema.safeParse(JSON.parse(row.settings_json));
      return parsed.success ? parsed.data : { ...DEFAULT_SUBTITLE_SETTINGS };
    } catch {
      return { ...DEFAULT_SUBTITLE_SETTINGS };
    }
  }

  upsertSubtitleSettings(userId: string, patch: SubtitleSettingsPatch): SubtitleSettings {
    const current = this.getSubtitleSettings(userId);
    const merged = subtitleSettingsSchema.parse({ ...current, ...patch });
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO viewer_subtitle_settings (user_id, settings_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           settings_json = excluded.settings_json,
           updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(merged), now);
    return merged;
  }

  getPlaybackPreferences(userId: string): PlaybackPreferences {
    this.ensureProfile(userId);
    const row = this.db
      .prepare(`SELECT preferences_json FROM viewer_playback_preferences WHERE user_id = ?`)
      .get(userId) as { preferences_json?: string } | undefined;
    if (!row?.preferences_json) {
      return { ...DEFAULT_PLAYBACK_PREFERENCES };
    }
    try {
      const parsed = playbackPreferencesSchema.safeParse(JSON.parse(row.preferences_json));
      return parsed.success ? parsed.data : { ...DEFAULT_PLAYBACK_PREFERENCES };
    } catch {
      return { ...DEFAULT_PLAYBACK_PREFERENCES };
    }
  }

  upsertPlaybackPreferences(
    userId: string,
    patch: PlaybackPreferencesPatch,
  ): PlaybackPreferences {
    const current = this.getPlaybackPreferences(userId);
    const merged = playbackPreferencesSchema.parse({ ...current, ...patch });
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO viewer_playback_preferences (user_id, preferences_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           preferences_json = excluded.preferences_json,
           updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(merged), now);
    return merged;
  }

  getSubtitleCacheAdapter(): SubtitleTranslationCacheAdapter {
    const MAX_CACHE_ENTRIES = 25000;
    let insertsSincePrune = 0;
    return {
      get: (key: string): string | null => {
        const row = this.stmtSubCacheGet.get(key) as { payload_json?: string } | undefined;
        return typeof row?.payload_json === "string" ? row.payload_json : null;
      },
      getMany: (keys: readonly string[]): Map<string, string> => {
        const result = new Map<string, string>();
        const unique = Array.from(new Set(keys));
        const CHUNK = 400;
        for (let i = 0; i < unique.length; i += CHUNK) {
          const slice = unique.slice(i, i + CHUNK);
          const placeholders = slice.map(() => "?").join(",");
          const rows = this.db
            .prepare(
              `SELECT cache_key, payload_json FROM subtitle_translation_cache WHERE cache_key IN (${placeholders})`,
            )
            .all(...slice) as unknown as Array<{ cache_key?: string; payload_json?: string }>;
          for (const row of rows) {
            if (typeof row.cache_key === "string" && typeof row.payload_json === "string") {
              result.set(row.cache_key, row.payload_json);
            }
          }
        }
        return result;
      },
      set: (key: string, payloadJson: string): void => {
        const now = new Date().toISOString();
        this.stmtSubCacheSet.run(key, payloadJson, now);
        insertsSincePrune += 1;
        if (insertsSincePrune >= 200) {
          insertsSincePrune = 0;
          const cutoffRow = this.db
            .prepare(
              `SELECT created_at FROM subtitle_translation_cache
               ORDER BY created_at DESC
               LIMIT 1 OFFSET ?`,
            )
            .get(MAX_CACHE_ENTRIES) as { created_at?: string } | undefined;
          if (cutoffRow?.created_at) {
            this.db
              .prepare(`DELETE FROM subtitle_translation_cache WHERE created_at <= ?`)
              .run(cutoffRow.created_at);
          }
        }
      },
    };
  }

  findExternalLinkBySubject(
    provider: string,
    subjectId: string,
  ): ExternalIdentityLink | null {
    const cleanSubject = subjectId.trim();
    if (!cleanSubject) return null;
    const row = this.db
      .prepare(
        `SELECT provider, subject_id, canonical_user_id, external_email, external_name, linked_at
         FROM external_identity_links
         WHERE provider = ? AND subject_id = ?`,
      )
      .get(provider, cleanSubject) as
      | {
          provider: string;
          subject_id: string;
          canonical_user_id: string;
          external_email: string | null;
          external_name: string | null;
          linked_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      provider: row.provider,
      subjectId: row.subject_id,
      canonicalUserId: row.canonical_user_id,
      externalEmail: row.external_email,
      externalName: row.external_name,
      linkedAt: row.linked_at,
    };
  }

  findExternalLinkByCanonicalUserId(
    provider: string,
    canonicalUserId: string,
  ): ExternalIdentityLink | null {
    const row = this.db
      .prepare(
        `SELECT provider, subject_id, canonical_user_id, external_email, external_name, linked_at
         FROM external_identity_links
         WHERE provider = ? AND canonical_user_id = ?`,
      )
      .get(provider, canonicalUserId) as
      | {
          provider: string;
          subject_id: string;
          canonical_user_id: string;
          external_email: string | null;
          external_name: string | null;
          linked_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      provider: row.provider,
      subjectId: row.subject_id,
      canonicalUserId: row.canonical_user_id,
      externalEmail: row.external_email,
      externalName: row.external_name,
      linkedAt: row.linked_at,
    };
  }

  linkExternalIdentityAtomic(input: {
    provider: string;
    subjectId: string;
    canonicalUserId: string;
    externalEmail?: string | null;
    externalName?: string | null;
  }): LinkExternalIdentityResult {
    const provider = input.provider.trim();
    const subjectId = input.subjectId.trim();
    const canonicalUserId = input.canonicalUserId.trim();
    const externalEmail = input.externalEmail?.trim() || null;
    const externalName = input.externalName?.trim() || null;
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingBySubject = this.findExternalLinkBySubject(provider, subjectId);
      if (existingBySubject) {
        if (existingBySubject.canonicalUserId === canonicalUserId) {
          this.db
            .prepare(
              `UPDATE external_identity_links
               SET external_email = COALESCE(?, external_email),
                   external_name = COALESCE(?, external_name)
               WHERE provider = ? AND subject_id = ?`,
            )
            .run(externalEmail, externalName, provider, subjectId);
          const refreshed = this.findExternalLinkBySubject(provider, subjectId)!;
          this.db.exec("COMMIT");
          return { ok: true, link: refreshed, alreadyLinkedToSame: true };
        }
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          code: "ALREADY_LINKED",
          message:
            "Tài khoản OnlyDict này đã được liên kết với một hồ sơ Rub-Web khác.",
        };
      }

      const existingByCanonical = this.findExternalLinkByCanonicalUserId(
        provider,
        canonicalUserId,
      );
      if (existingByCanonical && existingByCanonical.subjectId !== subjectId) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          code: "ALREADY_LINKED",
          message:
            "Hồ sơ Rub-Web này đã liên kết với một tài khoản OnlyDict khác. Hãy hủy liên kết trước nếu muốn đổi.",
        };
      }

      // Contract 1.4: reject linking when the deterministic temporary od_* profile already holds non-empty data.
      const tempUserId = deriveUnlinkedOnlyDictUserId(subjectId);
      if (tempUserId !== canonicalUserId) {
        const tempProfile = this.getProfile(tempUserId);
        if (tempProfile) {
          const hasComments = Boolean(
            this.db
              .prepare(`SELECT 1 FROM video_comments WHERE user_id = ? LIMIT 1`)
              .get(tempUserId),
          );
          const hasData =
            tempProfile.eventCount > 0 ||
            tempProfile.watchedVideos > 0 ||
            tempProfile.likedCount > 0 ||
            tempProfile.savedCount > 0 ||
            tempProfile.learningProfiles.length > 0 ||
            hasComments;
          if (hasData) {
            this.db.exec("ROLLBACK");
            return {
              ok: false,
              code: "PROFILE_NOT_EMPTY",
              message:
                "Tài khoản OnlyDict này đã có dữ liệu xem hoặc học riêng trên Rub-Web nên không tự động gộp đè.",
            };
          }
          // Empty placeholder temporary profile can be safely cleaned up before linking.
          this.db.prepare(`DELETE FROM viewer_profiles WHERE user_id = ?`).run(tempUserId);
          this.knownProfileIds.delete(tempUserId);
        }
      }

      this.ensureProfileExists(canonicalUserId);
      this.db
        .prepare(
          `INSERT INTO external_identity_links (
             provider, subject_id, canonical_user_id, external_email, external_name, linked_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(provider, subjectId, canonicalUserId, externalEmail, externalName, now);

      const created = this.findExternalLinkBySubject(provider, subjectId)!;
      this.db.exec("COMMIT");
      return { ok: true, link: created, alreadyLinkedToSame: false };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction already closed
      }
      throw err;
    }
  }

  unlinkExternalIdentity(provider: string, canonicalUserId: string): boolean {
    const info = this.db
      .prepare(
        `DELETE FROM external_identity_links WHERE provider = ? AND canonical_user_id = ?`,
      )
      .run(provider, canonicalUserId);
    return Number(info.changes ?? 0) > 0;
  }

  getLearnerSyncCache(canonicalUserId: string): LearnerSyncCacheRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM learner_sync_cache WHERE canonical_user_id = ?`,
      )
      .get(canonicalUserId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const parseJson = <T>(raw: unknown, fallback: T): T => {
      if (typeof raw !== "string" || !raw.trim()) return fallback;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };
    return {
      canonicalUserId: String(row.canonical_user_id),
      provider: String(row.provider ?? ONLYDICT_PROVIDER),
      subjectId: String(row.subject_id ?? ""),
      externalEmail: typeof row.external_email === "string" ? row.external_email : null,
      externalName: typeof row.external_name === "string" ? row.external_name : null,
      tier: typeof row.tier === "string" ? row.tier : null,
      tierLabel: typeof row.tier_label === "string" ? row.tier_label : null,
      nativeLanguage: String(row.native_language ?? "vi"),
      preferredLanguage: String(row.preferred_language ?? "en"),
      learningLanguages: parseJson<string[]>(row.learning_languages_json, []),
      onlydictProfiles: parseJson<LearnerSyncCacheRecord["onlydictProfiles"]>(
        row.onlydict_profiles_json,
        [],
      ),
      reviewVocab: parseJson<OnlyDictReviewVocabItem[]>(row.review_vocab_json, []),
      vocabStats: parseJson<Record<string, number>>(row.vocab_stats_json, {}),
      lookupSummary: parseJson<Record<string, unknown>>(row.lookup_summary_json, {}),
      streakDays: Number(row.streak_days ?? 0),
      recentActivityCount: Number(row.recent_activity_count ?? 0),
      examRecords: parseJson<OnlyDictExamRecord[]>(row.exam_records_json, []),
      syncedAt: String(row.synced_at ?? ""),
      syncError: typeof row.sync_error === "string" ? row.sync_error : null,
    };
  }

  upsertLearnerSyncCache(record: LearnerSyncCacheRecord): LearnerSyncCacheRecord {
    this.ensureProfileExists(record.canonicalUserId);
    this.db
      .prepare(
        `INSERT INTO learner_sync_cache (
           canonical_user_id, provider, subject_id, external_email, external_name,
           tier, tier_label, native_language, preferred_language,
           learning_languages_json, onlydict_profiles_json, review_vocab_json,
           vocab_stats_json, lookup_summary_json, streak_days, recent_activity_count,
           exam_records_json, synced_at, sync_error
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(canonical_user_id) DO UPDATE SET
           provider = excluded.provider,
           subject_id = excluded.subject_id,
           external_email = excluded.external_email,
           external_name = excluded.external_name,
           tier = excluded.tier,
           tier_label = excluded.tier_label,
           native_language = excluded.native_language,
           preferred_language = excluded.preferred_language,
           learning_languages_json = excluded.learning_languages_json,
           onlydict_profiles_json = excluded.onlydict_profiles_json,
           review_vocab_json = excluded.review_vocab_json,
           vocab_stats_json = excluded.vocab_stats_json,
           lookup_summary_json = excluded.lookup_summary_json,
           streak_days = excluded.streak_days,
           recent_activity_count = excluded.recent_activity_count,
           exam_records_json = excluded.exam_records_json,
           synced_at = excluded.synced_at,
           sync_error = excluded.sync_error`,
      )
      .run(
        record.canonicalUserId,
        record.provider,
        record.subjectId,
        record.externalEmail,
        record.externalName,
        record.tier,
        record.tierLabel,
        record.nativeLanguage,
        record.preferredLanguage,
        JSON.stringify(record.learningLanguages),
        JSON.stringify(record.onlydictProfiles),
        JSON.stringify(record.reviewVocab.slice(0, 250)),
        JSON.stringify(record.vocabStats),
        JSON.stringify(record.lookupSummary),
        Math.max(0, Math.trunc(record.streakDays)),
        Math.max(0, Math.trunc(record.recentActivityCount)),
        JSON.stringify(record.examRecords.slice(0, 40)),
        record.syncedAt,
        record.syncError,
      );
    return this.getLearnerSyncCache(record.canonicalUserId)!;
  }

  mergeOnlyDictProfilesIntoViewer(
    canonicalUserId: string,
    onlydictProfiles: ReadonlyArray<{
      code: string;
      cert: string;
      level: string;
      isPreferred: boolean;
    }>,
  ): UserLearningLanguageProfile[] {
    const profile = this.ensureProfile(canonicalUserId);
    const existingByCode = new Map<string, UserLearningLanguageProfile>(
      profile.learningProfiles.map((p) => [p.code, p]),
    );
    const merged: UserLearningLanguageProfile[] = [];
    const seen = new Set<string>();

    const removed = this.removedLanguages(canonicalUserId);
    for (const remote of onlydictProfiles) {
      const codeParsed = learningLanguageCodeSchema.safeParse(
        remote.code.trim().toLowerCase().split("-")[0],
      );
      if (!codeParsed.success) continue;
      const code: LearningLanguageCode = codeParsed.data;
      if (removed.has(code) || seen.has(code)) continue;
      seen.add(code);
      const local = existingByCode.get(code);
      // Normalize OnlyDict level strings like "Cấp 4" -> "4" while preserving rub-web's 4-skill focus & notes.
      const cleanLevel = remote.level
        .trim()
        .replace(/^(?:cấp|cap|hsk|level)\s*/i, "")
        .trim() || remote.level.trim() || "4";
      merged.push({
        code,
        cert: (remote.cert.trim() || local?.cert || (code === "zh" ? "HSK" : "IELTS")).slice(
          0,
          32,
        ),
        level: cleanLevel.slice(0, 32),
        isPreferred: Boolean(remote.isPreferred),
        skills: local?.skills ?? { ...DEFAULT_LANGUAGE_SKILLS },
        notes: local?.notes ?? "",
      });
    }

    // Preserve any additional local languages not present in OnlyDict (e.g. if user hit OnlyDict tier limit).
    for (const local of profile.learningProfiles) {
      if (!seen.has(local.code)) {
        seen.add(local.code);
        merged.push({
          ...local,
          isPreferred: merged.some((m) => m.isPreferred) ? false : local.isPreferred,
        });
      }
    }

    const normalized = normalizeLearningProfiles(merged);
    this.updateProfileMetadata(canonicalUserId, { learningProfiles: normalized });
    return normalized;
  }

  enqueueOnlyDictOutboxEvent(input: {
    eventId: string;
    onlydictSubjectId: string;
    canonicalUserId: string;
    kind: string;
    exerciseVersion?: number;
    payload: unknown;
  }): OnlyDictOutboxEvent {
    const now = new Date().toISOString();
    const payloadJson = JSON.stringify(input.payload);
    this.ensureProfileExists(input.canonicalUserId);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO onlydict_sync_outbox (
           event_id, onlydict_subject_id, canonical_user_id, kind,
           exercise_version, payload_json, status, attempts, next_retry_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(
        input.eventId,
        input.onlydictSubjectId,
        input.canonicalUserId,
        input.kind,
        Math.max(1, Math.trunc(input.exerciseVersion ?? 1)),
        payloadJson,
        now,
        now,
      );
    const row = this.db
      .prepare(`SELECT * FROM onlydict_sync_outbox WHERE event_id = ?`)
      .get(input.eventId) as Record<string, unknown>;
    return {
      eventId: String(row.event_id),
      onlydictSubjectId: String(row.onlydict_subject_id),
      canonicalUserId: String(row.canonical_user_id),
      kind: String(row.kind),
      exerciseVersion: Number(row.exercise_version ?? 1),
      payloadJson: String(row.payload_json),
      status: (row.status as OnlyDictOutboxEvent["status"]) ?? "pending",
      attempts: Number(row.attempts ?? 0),
      nextRetryAt: String(row.next_retry_at),
      lastError: typeof row.last_error === "string" ? row.last_error : null,
      createdAt: String(row.created_at),
      deliveredAt: typeof row.delivered_at === "string" ? row.delivered_at : null,
    };
  }

  // Claim before network I/O. Legacy or uncertain writes must never be
  // replayed to a receiver without confirmed idempotency support.
  claimClozeEvents(userId: string, subjectId: string, allowRetry: boolean, eventId?: string) {
    const now = new Date().toISOString();
    const lease = new Date(Date.now() + 60_000).toISOString();
    return this.db.prepare(
      `UPDATE onlydict_sync_outbox SET next_retry_at = ?, last_error = 'in_flight'
       WHERE event_id IN (
         SELECT event_id FROM onlydict_sync_outbox
         WHERE canonical_user_id = ? AND onlydict_subject_id = ?
           AND kind = 'cloze_review' AND status = 'pending' AND next_retry_at <= ?
           AND json_extract(payload_json, '$.deliveryProtocol') = 1
           AND (last_error IS NULL OR ? = 1)
           AND (? IS NULL OR event_id = ?)
         ORDER BY created_at, event_id LIMIT 5
       ) RETURNING event_id, payload_json`
    ).all(lease, userId, subjectId, now, Number(allowRetry), eventId ?? null, eventId ?? null) as unknown as Array<{ event_id: string; payload_json: string }>;
  }

  countPendingOutboxEvents(canonicalUserId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM onlydict_sync_outbox
         WHERE canonical_user_id = ? AND status = 'pending'`,
      )
      .get(canonicalUserId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  markOutboxEventDelivered(eventId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE onlydict_sync_outbox
         SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL
         WHERE event_id = ?`,
      )
      .run(now, eventId);
  }

  recordOutboxDeliveryFailure(eventId: string, errorMsg: string, retryDelaySec = 120): void {
    const nextRetry = new Date(Date.now() + retryDelaySec * 1000).toISOString();
    this.db
      .prepare(
        `UPDATE onlydict_sync_outbox
         SET attempts = attempts + 1, next_retry_at = ?, last_error = ?
         WHERE event_id = ? AND status = 'pending'`,
      )
      .run(nextRetry, errorMsg.slice(0, 300), eventId);
  }

  getExerciseState(userId: string): ViewerExerciseState {
    const row = this.db
      .prepare(`SELECT * FROM viewer_exercise_state WHERE user_id = ?`)
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        userId,
        consecutiveSkips: 0,
        cooldownRemainingVideos: 0,
        cooldownUntil: null,
        videosSinceLastExercise: 0,
        totalCompleted: 0,
        totalCorrect: 0,
        totalSkipped: 0,
        updatedAt: new Date().toISOString(),
      };
    }
    return {
      userId: String(row.user_id),
      consecutiveSkips: Number(row.consecutive_skips ?? 0),
      cooldownRemainingVideos: Number(row.cooldown_remaining_videos ?? 0),
      cooldownUntil: typeof row.cooldown_until === "string" ? row.cooldown_until : null,
      videosSinceLastExercise: Number(row.videos_since_last_exercise ?? 0),
      totalCompleted: Number(row.total_completed ?? 0),
      totalCorrect: Number(row.total_correct ?? 0),
      totalSkipped: Number(row.total_skipped ?? 0),
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  noteVideoWatchedForExercisePacing(userId: string, nowMs = Date.now()): ViewerExerciseState {
    this.ensureProfileExists(userId);
    const cur = this.getExerciseState(userId);
    let nextCooldownVideos = Math.max(0, cur.cooldownRemainingVideos - 1);
    let nextCooldownUntil = cur.cooldownUntil;
    if (nextCooldownUntil && Date.parse(nextCooldownUntil) <= nowMs) {
      nextCooldownUntil = null;
    }
    const nowIso = new Date(nowMs).toISOString();
    this.db
      .prepare(
        `INSERT INTO viewer_exercise_state (
           user_id, consecutive_skips, cooldown_remaining_videos, cooldown_until,
           videos_since_last_exercise, total_completed, total_correct, total_skipped, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           cooldown_remaining_videos = excluded.cooldown_remaining_videos,
           cooldown_until = excluded.cooldown_until,
           videos_since_last_exercise = excluded.videos_since_last_exercise,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        cur.consecutiveSkips,
        nextCooldownVideos,
        nextCooldownUntil,
        cur.videosSinceLastExercise + 1,
        cur.totalCompleted,
        cur.totalCorrect,
        cur.totalSkipped,
        nowIso,
      );
    return this.getExerciseState(userId);
  }

  isExerciseOnCooldown(userId: string, nowMs = Date.now()): { active: boolean; remainingVideos: number } {
    const state = this.getExerciseState(userId);
    const timeActive = Boolean(state.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs);
    const videoActive = state.cooldownRemainingVideos > 0;
    return {
      active: timeActive || videoActive,
      remainingVideos: Math.max(state.cooldownRemainingVideos, timeActive ? 1 : 0),
    };
  }

  getSurfaceExerciseState(
    userId: string,
    surface: ExerciseSurface,
    language: FocusLanguage,
  ): ViewerSurfaceExerciseState {
    const row = this.db
      .prepare(
        `SELECT * FROM viewer_exercise_surface_state
         WHERE user_id = ? AND surface = ? AND language = ?`,
      )
      .get(userId, surface, language) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        userId,
        surface,
        language,
        consecutiveSkips: 0,
        cooldownRemainingVideos: 0,
        cooldownUntil: null,
        videosSinceLast: 0,
        totalCompleted: 0,
        totalCorrect: 0,
        totalSkipped: 0,
        updatedAt: new Date().toISOString(),
      };
    }
    return {
      userId: String(row.user_id),
      surface: String(row.surface) as ExerciseSurface,
      language: String(row.language) as FocusLanguage,
      consecutiveSkips: Number(row.consecutive_skips ?? 0),
      cooldownRemainingVideos: Number(row.cooldown_remaining_videos ?? 0),
      cooldownUntil: typeof row.cooldown_until === "string" ? row.cooldown_until : null,
      videosSinceLast: Number(row.videos_since_last ?? 0),
      totalCompleted: Number(row.total_completed ?? 0),
      totalCorrect: Number(row.total_correct ?? 0),
      totalSkipped: Number(row.total_skipped ?? 0),
      updatedAt: String(row.updated_at ?? ""),
    };
  }

  isSurfaceExerciseOnCooldown(
    userId: string,
    surface: ExerciseSurface,
    language: FocusLanguage,
    nowMs = Date.now(),
  ): { active: boolean; remainingVideos: number; consecutiveSkips: number } {
    const state = this.getSurfaceExerciseState(userId, surface, language);
    const timeActive = Boolean(state.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs);
    const videoActive = state.cooldownRemainingVideos > 0;
    return {
      active: timeActive || videoActive,
      remainingVideos: Math.max(state.cooldownRemainingVideos, timeActive ? 1 : 0),
      consecutiveSkips: state.consecutiveSkips,
    };
  }

  listRecentExerciseTargetKeys(
    userId: string,
    limit = 30,
    options?: { language?: FocusLanguage; surface?: ExerciseSurface },
  ): Set<string> {
    const clauses = ["user_id = ?"];
    const args: Array<string | number> = [userId];
    if (options?.language) {
      clauses.push("language = ?");
      args.push(options.language);
    }
    if (options?.surface) {
      clauses.push("surface = ?");
      args.push(options.surface);
    }
    args.push(limit);
    const rows = this.db
      .prepare(
        `SELECT source_video_key, target_word
         FROM viewer_exercise_instances
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(...args) as unknown as Array<{ source_video_key: string; target_word: string }>;
    const set = new Set<string>();
    for (const r of rows) {
      set.add(`${r.source_video_key}::${r.target_word.toLowerCase()}`);
      set.add(`word::${r.target_word.toLowerCase()}`);
    }
    return set;
  }

  createExerciseInstance(input: {
    instanceId: string;
    userId: string;
    exerciseVersion: number;
    kind?: ExerciseKind;
    surface?: ExerciseSurface;
    groupId?: string | null;
    stepIndex?: number;
    stepTotal?: number;
    triggerAtSec?: number | null;
    answerPayload?: unknown;
    language: "en" | "zh";
    bandCode: string;
    sourceVideoKey: string;
    cueIndex: number;
    targetWord: string;
    onlydictWordId?: string | null;
    onlydictWordStatus?: string | null;
    correctOptionId: string;
    fullSentence: string;
    translationVi: string | null;
    card: ClozeExerciseCard;
    expiresAt: string;
  }): void {
    this.ensureProfileExists(input.userId);
    const now = new Date().toISOString();
    const kind: ExerciseKind = input.kind ?? input.card.kind ?? "cloze";
    const surface: ExerciseSurface =
      input.surface ??
      input.card.surface ??
      (kind === "mid_video_check" ? "mid_video_check" : "post_video_recall");
    this.db
      .prepare(
        `INSERT INTO viewer_exercise_instances (
           instance_id, user_id, exercise_version, kind, surface, group_id,
           step_index, step_total, trigger_at_sec, answer_payload_json,
           language, band_code, source_video_key, cue_index, target_word,
           onlydict_word_id, onlydict_word_status, correct_option_id,
           full_sentence, translation_vi, card_json, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.instanceId,
        input.userId,
        input.exerciseVersion,
        kind,
        surface,
        input.groupId ?? input.card.exerciseGroupId ?? null,
        Math.max(1, Math.trunc(input.stepIndex ?? input.card.stepIndex ?? 1)),
        Math.max(1, Math.trunc(input.stepTotal ?? input.card.stepTotal ?? 1)),
        input.triggerAtSec ?? input.card.triggerAtSec ?? null,
        input.answerPayload !== undefined ? JSON.stringify(input.answerPayload) : null,
        input.language,
        input.bandCode,
        input.sourceVideoKey,
        input.cueIndex,
        input.targetWord,
        input.onlydictWordId ?? null,
        input.onlydictWordStatus ?? null,
        input.correctOptionId,
        input.fullSentence,
        input.translationVi,
        JSON.stringify(input.card),
        input.expiresAt,
        now,
      );
  }

  /**
   * Contract 2.1 + ADR-0014: Atomic server-side grading inside ONE SQLite `BEGIN IMMEDIATE` transaction.
   * Exact execution order:
   * 1. Verify ownership of viewer_exercise_instances.
   * 2. Look up submission_id FIRST (before expiry or version checks) for true idempotency.
   * 3. For new submissions only: verify exercise_version, unexpired, and used_at IS NULL,
   *    then grade (option or chunk_order), update surface-separated & language-separated cooldowns,
   *    apply decoupled Focus/exerciseIntensity delta (skipping lowers intensity, NOT Focus),
   *    store submission, and enqueue outbox atomically.
   */
  gradeExerciseSubmissionAtomic(input: {
    userId: string;
    instanceId: string;
    submissionId: string;
    exerciseVersion: number;
    selectedOptionId: string | null;
    selectedOrder?: string[] | null;
    skipped: boolean;
    responseMs: number;
    onlydictSubjectId?: string | null;
    nowMs?: number;
  }): GradeExerciseAtomicResult {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const normalizedOrder =
      !input.skipped && Array.isArray(input.selectedOrder) && input.selectedOrder.length > 0
        ? input.selectedOrder.map((s) => String(s))
        : null;
    const payloadHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          instanceId: input.instanceId,
          selectedOptionId: input.skipped ? null : input.selectedOptionId,
          ...(normalizedOrder ? { selectedOrder: normalizedOrder } : {}),
          skipped: input.skipped,
        }),
        "utf8",
      )
      .digest("hex");

    const profile = this.ensureProfile(input.userId);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Step 1: Verify instance exists and belongs to current canonical user
      const inst = this.db
        .prepare(`SELECT * FROM viewer_exercise_instances WHERE instance_id = ?`)
        .get(input.instanceId) as Record<string, unknown> | undefined;
      if (!inst || String(inst.user_id) !== input.userId) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 404,
          code: "EXERCISE_NOT_FOUND",
          message: "Không tìm thấy bài tập này cho tài khoản hiện tại.",
        };
      }

      // Step 2: Look up submission_id FIRST (before expiry / version checks!)
      const existingSub = this.db
        .prepare(`SELECT * FROM viewer_exercise_submissions WHERE submission_id = ?`)
        .get(input.submissionId) as Record<string, unknown> | undefined;
      if (existingSub) {
        if (
          String(existingSub.user_id) !== input.userId ||
          String(existingSub.instance_id) !== input.instanceId ||
          String(existingSub.payload_hash) !== payloadHash
        ) {
          this.db.exec("ROLLBACK");
          return {
            ok: false,
            statusCode: 409,
            code: "SUBMISSION_CONFLICT",
            message: "Mã nộp bài trùng lặp với nội dung hoặc phiên khác.",
          };
        }
        const stored = JSON.parse(String(existingSub.response_json)) as ExerciseAttemptResponse;
        const delivered =
          stored.outboxEnqueued &&
          this.db
            .prepare(
              `SELECT 1 FROM onlydict_sync_outbox
               WHERE canonical_user_id = ? AND event_id = ? AND status = 'delivered'`,
            )
            .get(input.userId, `cloze:${input.submissionId}`);
        this.db.exec("COMMIT");
        return {
          ok: true,
          response: { ...stored, idempotentReplay: true, outboxDelivered: Boolean(delivered) },
          outboxEvent: null,
          onlydictWordId: typeof inst.onlydict_word_id === "string" ? inst.onlydict_word_id : null,
          onlydictWordStatus:
            typeof inst.onlydict_word_status === "string" ? inst.onlydict_word_status : null,
        };
      }

      // Step 3: New submission checks: version -> expiry -> unused
      const instVersion = Number(inst.exercise_version ?? 1);
      if (input.exerciseVersion !== instVersion) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 409,
          code: "VERSION_MISMATCH",
          message: "Phiên bản bài tập đã thay đổi. Vui lòng thử bài tập mới.",
        };
      }

      const expiresAtMs = Date.parse(String(inst.expires_at ?? ""));
      if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 410,
          code: "EXERCISE_EXPIRED",
          message: "Bài tập này đã hết hạn.",
        };
      }

      if (inst.used_at !== null && inst.used_at !== undefined) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 409,
          code: "INSTANCE_ALREADY_CONSUMED",
          message: "Bài tập này đã được nộp trước đó.",
        };
      }

      const kind = (String(inst.kind ?? "cloze") as ExerciseKind) || "cloze";
      const rawSurface = String(inst.surface ?? "post_video_recall");
      const surface: ExerciseSurface =
        rawSurface === "mid_video_check" ||
        rawSurface === "post_video_recall" ||
        rawSurface === "deep_practice"
          ? rawSurface
          : kind === "mid_video_check"
            ? "mid_video_check"
            : "post_video_recall";
      const language: FocusLanguage = String(inst.language) === "zh" ? "zh" : "en";
      const correctOptionId = String(inst.correct_option_id);
      const targetWord = String(inst.target_word);
      const fullSentence = String(inst.full_sentence);
      const translationVi = typeof inst.translation_vi === "string" ? inst.translation_vi : null;

      let correctOrder: string[] | undefined;
      if (kind === "chunk_order" && typeof inst.answer_payload_json === "string") {
        try {
          const parsedPayload = JSON.parse(inst.answer_payload_json) as { correctOrder?: string[] };
          if (Array.isArray(parsedPayload.correctOrder)) {
            correctOrder = parsedPayload.correctOrder.map((x) => String(x));
          }
        } catch {
          // Ignore malformed payload
        }
      }

      const correct = input.skipped
        ? false
        : kind === "chunk_order" && correctOrder
          ? Boolean(
              normalizedOrder &&
                normalizedOrder.length === correctOrder.length &&
                normalizedOrder.every((id, idx) => id === correctOrder![idx]),
            )
          : input.selectedOptionId === correctOptionId;

      // Update surface-separated & language-separated cooldown state
      const curSurface = this.getSurfaceExerciseState(input.userId, surface, language);
      let sConsecutiveSkips = 0;
      let sCooldownVideos = 0;
      let sCooldownUntil: string | null = null;
      let sCompleted = curSurface.totalCompleted;
      let sCorrect = curSurface.totalCorrect;
      let sSkipped = curSurface.totalSkipped;
      let nextMidVideoMutedUntil: string | null | undefined = undefined;

      if (input.skipped) {
        sConsecutiveSkips = curSurface.consecutiveSkips + 1;
        if (surface === "mid_video_check") {
          // 2 consecutive mid-video skips mute mid-video checks for this session (45m)
          // without poisoning post_video_recall cooldown!
          if (sConsecutiveSkips >= 2) {
            sCooldownVideos = 8;
            sCooldownUntil = new Date(nowMs + DEFAULT_MID_VIDEO_MUTE_MS).toISOString();
            nextMidVideoMutedUntil = sCooldownUntil;
          } else {
            sCooldownVideos = 1;
            sCooldownUntil = null;
          }
        } else if (sConsecutiveSkips >= 2) {
          // Contract 4.3: 1 skip -> 6 videos; >= 2 consecutive skips -> 15 videos & 20 minutes
          sCooldownVideos = 15;
          sCooldownUntil = new Date(nowMs + 20 * 60_000).toISOString();
        } else {
          sCooldownVideos = 6;
          sCooldownUntil = null;
        }
        sSkipped += 1;
      } else {
        sConsecutiveSkips = 0;
        sCooldownVideos = 0;
        sCooldownUntil = null;
        sCompleted += 1;
        if (correct) sCorrect += 1;
      }

      this.db
        .prepare(
          `INSERT INTO viewer_exercise_surface_state (
             user_id, surface, language, consecutive_skips, cooldown_remaining_videos,
             cooldown_until, videos_since_last, total_completed, total_correct, total_skipped, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
           ON CONFLICT(user_id, surface, language) DO UPDATE SET
             consecutive_skips = excluded.consecutive_skips,
             cooldown_remaining_videos = excluded.cooldown_remaining_videos,
             cooldown_until = excluded.cooldown_until,
             videos_since_last = 0,
             total_completed = excluded.total_completed,
             total_correct = excluded.total_correct,
             total_skipped = excluded.total_skipped,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.userId,
          surface,
          language,
          sConsecutiveSkips,
          sCooldownVideos,
          sCooldownUntil,
          sCompleted,
          sCorrect,
          sSkipped,
          nowIso,
        );

      // Update legacy viewer_exercise_state ONLY for post_video_recall so mid-video skips never poison post-video Cloze
      let legacyCooldownVideos = sCooldownVideos;
      let legacyConsecutiveSkips = sConsecutiveSkips;
      if (surface === "post_video_recall") {
        const curLegacy = this.getExerciseState(input.userId);
        let nextConsecutiveSkips = 0;
        let nextCooldownVideos = 0;
        let nextCooldownUntil: string | null = null;
        let nextCompleted = curLegacy.totalCompleted;
        let nextCorrect = curLegacy.totalCorrect;
        let nextSkipped = curLegacy.totalSkipped;
        if (input.skipped) {
          nextConsecutiveSkips = curLegacy.consecutiveSkips + 1;
          if (nextConsecutiveSkips >= 2) {
            nextCooldownVideos = 15;
            nextCooldownUntil = new Date(nowMs + 20 * 60_000).toISOString();
          } else {
            nextCooldownVideos = 6;
            nextCooldownUntil = null;
          }
          nextSkipped += 1;
        } else {
          nextCompleted += 1;
          if (correct) nextCorrect += 1;
        }
        legacyCooldownVideos = nextCooldownVideos;
        legacyConsecutiveSkips = nextConsecutiveSkips;
        this.db
          .prepare(
            `INSERT INTO viewer_exercise_state (
               user_id, consecutive_skips, cooldown_remaining_videos, cooldown_until,
               videos_since_last_exercise, total_completed, total_correct, total_skipped, updated_at
             ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
               consecutive_skips = excluded.consecutive_skips,
               cooldown_remaining_videos = excluded.cooldown_remaining_videos,
               cooldown_until = excluded.cooldown_until,
               videos_since_last_exercise = 0,
               total_completed = excluded.total_completed,
               total_correct = excluded.total_correct,
               total_skipped = excluded.total_skipped,
               updated_at = excluded.updated_at`,
          )
          .run(
            input.userId,
            nextConsecutiveSkips,
            nextCooldownVideos,
            nextCooldownUntil,
            nextCompleted,
            nextCorrect,
            nextSkipped,
            nowIso,
          );
      }

      // Mark instance consumed
      this.db
        .prepare(`UPDATE viewer_exercise_instances SET used_at = ? WHERE instance_id = ?`)
        .run(nowIso, input.instanceId);

      // Apply decoupled Focus + exerciseIntensity delta inside the SAME atomic transaction!
      const impact = computeExerciseImpact({ surface, skipped: input.skipped, correct });
      const focusOut = this.applyFocusDeltaInTransaction({
        profile,
        focusDelta: impact.focusDelta,
        intensityDelta: impact.intensityDelta,
        midVideoMutedUntil: nextMidVideoMutedUntil,
        nowMs,
        nowIso,
      });

      // Enqueue frozen outbox event atomically for answered attempts when linked to OnlyDict
      const link = this.findExternalLinkByCanonicalUserId(ONLYDICT_PROVIDER, input.userId);
      const frozenSubjectId = input.onlydictSubjectId ?? link?.subjectId ?? null;
      const onlydictWordId =
        typeof inst.onlydict_word_id === "string" ? inst.onlydict_word_id : null;
      const onlydictWordStatus =
        typeof inst.onlydict_word_status === "string" ? inst.onlydict_word_status : null;

      let outboxEvent: OnlyDictOutboxEvent | null = null;
      if (!input.skipped && frozenSubjectId) {
        // Contract 2.1: A single correct MCQ sends a light review signal; NEVER auto-promotes unlearned/unsure -> learned!
        const nextStatusForOnlyDict =
          onlydictWordStatus === "learned" || onlydictWordStatus === "favorite"
            ? onlydictWordStatus
            : "unsure";
        const eventId = `cloze:${input.submissionId}`;
        const payload = {
          deliveryProtocol: 1,
          instanceId: input.instanceId,
          submissionId: input.submissionId,
          sourceVideoKey: String(inst.source_video_key),
          language,
          surface,
          kind,
          targetWord,
          onlydictWordId,
          nextStatusForOnlyDict,
          correct,
          activityDate: nowIso.slice(0, 10),
        };
        this.db
          .prepare(
            `INSERT OR IGNORE INTO onlydict_sync_outbox (
               event_id, onlydict_subject_id, canonical_user_id, kind,
               exercise_version, payload_json, status, attempts, next_retry_at, created_at
             ) VALUES (?, ?, ?, 'cloze_review', ?, ?, 'pending', 0, ?, ?)`,
          )
          .run(
            eventId,
            frozenSubjectId,
            input.userId,
            instVersion,
            JSON.stringify(payload),
            nowIso,
            nowIso,
          );
        outboxEvent = {
          eventId,
          onlydictSubjectId: frozenSubjectId,
          canonicalUserId: input.userId,
          kind: "cloze_review",
          exerciseVersion: instVersion,
          payloadJson: JSON.stringify(payload),
          status: "pending",
          attempts: 0,
          nextRetryAt: nowIso,
          lastError: null,
          createdAt: nowIso,
          deliveredAt: null,
        };
      }

      const explanationVi = input.skipped
        ? surface === "mid_video_check"
          ? sConsecutiveSkips >= 2
            ? "Đã tạm tắt câu hỏi giữa video trong phiên này để bạn xem liền mạch."
            : "Đã bỏ qua câu hỏi giữa video — tiếp tục xem nhé."
          : legacyConsecutiveSkips >= 2
            ? "Đã tạm dừng bài tập trong 15 video / 20 phút để bạn xem thoải mái."
            : "Đã bỏ qua — tạm nghỉ bài tập trong 6 video tiếp theo."
        : correct
          ? kind === "chunk_order"
            ? "Chuẩn xác! Bạn đã ghép đúng trật tự câu vừa nghe."
            : `Chính xác! "${targetWord}" khớp hoàn hảo với ngữ cảnh câu vừa nghe.`
          : kind === "chunk_order"
            ? `Thứ tự đúng: "${fullSentence}". Nghe lại một lần để nhớ nhịp câu nhé!`
            : `Đáp án đúng là "${targetWord}". Nghe lại câu để nhớ ngữ cảnh nhé!`;

      const response: ExerciseAttemptResponse = {
        ok: true,
        idempotentReplay: false,
        skipped: input.skipped,
        correct,
        selectedOptionId: input.skipped ? null : input.selectedOptionId,
        correctOptionId,
        ...(correctOrder ? { correctOrder } : {}),
        correctWord: targetWord,
        fullSentence,
        translationVi,
        explanationVi,
        surface,
        cooldownVideos: surface === "post_video_recall" ? legacyCooldownVideos : sCooldownVideos,
        consecutiveSkips:
          surface === "post_video_recall" ? legacyConsecutiveSkips : sConsecutiveSkips,
        midVideoMuted: focusOut.midVideoMuted,
        focusScore: focusOut.score,
        focusZone: focusOut.zone,
        exerciseIntensity: focusOut.exerciseIntensity,
        outboxEnqueued: outboxEvent !== null,
        outboxDelivered: false,
      };

      this.db
        .prepare(
          `INSERT INTO viewer_exercise_submissions (
             submission_id, instance_id, user_id, payload_hash,
             selected_option_id, skipped, correct, response_ms, response_json, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.submissionId,
          input.instanceId,
          input.userId,
          payloadHash,
          input.skipped ? null : input.selectedOptionId,
          input.skipped ? 1 : 0,
          correct ? 1 : 0,
          Math.max(0, Math.trunc(input.responseMs)),
          JSON.stringify(response),
          nowIso,
        );

      this.db.exec("COMMIT");
      return {
        ok: true,
        response,
        outboxEvent,
        onlydictWordId,
        onlydictWordStatus,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  }

  getRecentExerciseSubmissions(
    userId: string,
    limit = 8,
    options?: { language?: FocusLanguage | null; surface?: ExerciseSurface | null },
  ): StoredExerciseSubmissionSummary[] {
    const safeLimit = Math.max(1, Math.min(30, Math.trunc(limit)));
    const clauses = ["s.user_id = ?"];
    const args: Array<string | number> = [userId];
    if (options?.language) {
      clauses.push("i.language = ?");
      args.push(options.language);
    }
    if (options?.surface) {
      clauses.push("i.surface = ?");
      args.push(options.surface);
    }
    args.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT s.submission_id, s.instance_id, s.skipped, s.correct, s.response_ms, s.created_at,
                i.language, i.surface
         FROM viewer_exercise_submissions s
         LEFT JOIN viewer_exercise_instances i ON i.instance_id = s.instance_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY s.created_at DESC
         LIMIT ?`,
      )
      .all(...args) as unknown as Array<{
      submission_id: string;
      instance_id: string;
      skipped: number;
      correct: number;
      response_ms: number;
      created_at: string;
      language: string | null;
      surface: string | null;
    }>;
    return rows.map((r) => ({
      submissionId: String(r.submission_id),
      instanceId: String(r.instance_id),
      skipped: Number(r.skipped ?? 0) === 1,
      correct: Number(r.correct ?? 0) === 1,
      responseMs: Number(r.response_ms ?? 0),
      createdAt: String(r.created_at),
      language: r.language === "en" || r.language === "zh" ? r.language : null,
      surface:
        r.surface === "mid_video_check" ||
        r.surface === "post_video_recall" ||
        r.surface === "deep_practice"
          ? r.surface
          : null,
    }));
  }

  private mapCommentRow(
    row: {
      id: string;
      video_key: string;
      user_id: string;
      parent_id: string | null;
      reply_to_display_name: string | null;
      author_role: string;
      body: string;
      video_time_sec: number | null;
      source: string;
      pinned: number;
      ai_status: string;
      ai_note: string | null;
      created_at: string;
      updated_at: string;
      profile_display_name: string | null;
      like_count: number;
      liked: number;
    },
    viewerUserId?: string,
  ): VideoComment & { source: CommentSource; aiNote: string | null } {
    const authorRole: CommentAuthorRole = row.author_role === "ai" ? "ai" : "user";
    const aiStatus: CommentAiStatus = row.ai_status === "resolved" ? "resolved" : "open";
    const source: CommentSource = row.source === "creator" ? "creator" : "feed";
    const isEditableOwner =
      viewerUserId !== undefined && row.user_id === viewerUserId && authorRole === "user";
    const authorDisplayName =
      authorRole === "ai"
        ? AI_COMMENT_DISPLAY_NAME
        : row.profile_display_name?.trim() || row.user_id;
    return {
      id: String(row.id),
      videoKey: String(row.video_key),
      parentId: row.parent_id ? String(row.parent_id) : null,
      replyToDisplayName: row.reply_to_display_name ? String(row.reply_to_display_name) : null,
      userId: String(row.user_id),
      authorDisplayName,
      authorRole,
      body: String(row.body),
      videoTimeSec:
        typeof row.video_time_sec === "number" && Number.isFinite(row.video_time_sec)
          ? row.video_time_sec
          : null,
      likeCount: Number(row.like_count ?? 0),
      liked: Number(row.liked ?? 0) === 1,
      pinned: Number(row.pinned ?? 0) === 1,
      aiStatus,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      canEdit: isEditableOwner,
      canDelete: isEditableOwner,
      source,
      aiNote: row.ai_note !== null && row.ai_note !== undefined ? String(row.ai_note) : null,
    };
  }

  private toPublicComment(
    item: VideoComment & { source: CommentSource; aiNote: string | null },
  ): VideoComment {
    const { source: _source, aiNote: _aiNote, ...publicComment } = item;
    return publicComment;
  }

  private getCommentRowById(commentId: string, viewerUserId: string) {
    return this.db
      .prepare(
        `SELECT
           c.id,
           c.video_key,
           c.user_id,
           c.parent_id,
           c.reply_to_display_name,
           c.author_role,
           c.body,
           c.video_time_sec,
           c.source,
           c.pinned,
           c.ai_status,
           c.ai_note,
           c.created_at,
           c.updated_at,
           p.display_name AS profile_display_name,
           (SELECT COUNT(*) FROM video_comment_likes l WHERE l.comment_id = c.id) AS like_count,
           EXISTS(
             SELECT 1 FROM video_comment_likes l WHERE l.comment_id = c.id AND l.user_id = ?
           ) AS liked
         FROM video_comments c
         LEFT JOIN viewer_profiles p ON p.user_id = c.user_id
         WHERE c.id = ?`,
      )
      .get(viewerUserId, commentId) as
      | Parameters<RecoStore["mapCommentRow"]>[0]
      | undefined;
  }

  getCommentCounts(userId: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT video_key, COUNT(*) AS cnt
         FROM video_comments
         WHERE user_id = ?
         GROUP BY video_key`,
      )
      .all(userId) as unknown as Array<{ video_key: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0);
      if (cnt > 0) counts[String(row.video_key)] = cnt;
    }
    return counts;
  }

  getVideoCommentCountSummary(
    userId: string,
    videoKey: string,
  ): { totalCount: number; rootCount: number } {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_count,
           COALESCE(SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END), 0) AS root_count
         FROM video_comments
         WHERE user_id = ? AND video_key = ?`,
      )
      .get(userId, videoKey) as { total_count?: number; root_count?: number } | undefined;
    return {
      totalCount: Number(row?.total_count ?? 0),
      rootCount: Number(row?.root_count ?? 0),
    };
  }

  listVideoComments(input: {
    userId: string;
    videoKey: string;
    cursor?: number;
    limit?: number;
  }): {
    totalCount: number;
    rootCount: number;
    items: VideoCommentThread[];
    nextCursor: number | null;
  } {
    const cursor = Math.max(0, Math.floor(input.cursor ?? 0));
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 30)));
    const { totalCount, rootCount } = this.getVideoCommentCountSummary(
      input.userId,
      input.videoKey,
    );
    if (rootCount === 0 || cursor >= rootCount) {
      return { totalCount, rootCount, items: [], nextCursor: null };
    }

    const rootRows = this.db
      .prepare(
        `SELECT
           c.id, c.video_key, c.user_id, c.parent_id, c.reply_to_display_name,
           c.author_role, c.body, c.video_time_sec, c.source, c.pinned,
           c.ai_status, c.ai_note, c.created_at, c.updated_at,
           p.display_name AS profile_display_name,
           (SELECT COUNT(*) FROM video_comment_likes l WHERE l.comment_id = c.id) AS like_count,
           EXISTS(
             SELECT 1 FROM video_comment_likes l WHERE l.comment_id = c.id AND l.user_id = ?
           ) AS liked
         FROM video_comments c
         LEFT JOIN viewer_profiles p ON p.user_id = c.user_id
         WHERE c.user_id = ? AND c.video_key = ? AND c.parent_id IS NULL
         ORDER BY c.pinned DESC, c.created_at DESC, c.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(input.userId, input.userId, input.videoKey, limit, cursor) as unknown as Array<
      Parameters<RecoStore["mapCommentRow"]>[0]
    >;

    const rootIds = rootRows.map((row) => String(row.id));
    const repliesByParent = new Map<string, VideoComment[]>();
    if (rootIds.length > 0) {
      const placeholders = rootIds.map(() => "?").join(", ");
      const replyRows = this.db
        .prepare(
          `SELECT
             c.id, c.video_key, c.user_id, c.parent_id, c.reply_to_display_name,
             c.author_role, c.body, c.video_time_sec, c.source, c.pinned,
             c.ai_status, c.ai_note, c.created_at, c.updated_at,
             p.display_name AS profile_display_name,
             (SELECT COUNT(*) FROM video_comment_likes l WHERE l.comment_id = c.id) AS like_count,
             EXISTS(
               SELECT 1 FROM video_comment_likes l WHERE l.comment_id = c.id AND l.user_id = ?
             ) AS liked
           FROM video_comments c
           LEFT JOIN viewer_profiles p ON p.user_id = c.user_id
           WHERE c.user_id = ? AND c.parent_id IN (${placeholders})
           ORDER BY c.created_at ASC, c.rowid ASC`,
        )
        .all(input.userId, input.userId, ...rootIds) as unknown as Array<
        Parameters<RecoStore["mapCommentRow"]>[0]
      >;
      for (const row of replyRows) {
        const mapped = this.toPublicComment(this.mapCommentRow(row, input.userId));
        if (!mapped.parentId) continue;
        const bucket = repliesByParent.get(mapped.parentId);
        if (bucket) bucket.push(mapped);
        else repliesByParent.set(mapped.parentId, [mapped]);
      }
    }

    const items: VideoCommentThread[] = rootRows.map((row) => {
      const root = this.toPublicComment(this.mapCommentRow(row, input.userId));
      return {
        ...root,
        replies: repliesByParent.get(root.id) ?? [],
      };
    });
    const nextCursor = cursor + items.length < rootCount ? cursor + items.length : null;
    return { totalCount, rootCount, items, nextCursor };
  }

  createVideoComment(input: {
    userId: string;
    videoKey: string;
    body: string;
    parentId?: string | null;
    videoTimeSec?: number | null;
    source?: CommentSource;
  }):
    | { ok: true; comment: VideoComment; totalCount: number; rootCount: number }
    | { ok: false; code: "PARENT_NOT_FOUND"; message: string } {
    this.ensureProfile(input.userId);
    const trimmedBody = input.body.trim();
    const source: CommentSource = input.source === "creator" ? "creator" : "feed";
    const videoTimeSec =
      typeof input.videoTimeSec === "number" && Number.isFinite(input.videoTimeSec)
        ? Math.max(0, Math.min(86400, Number(input.videoTimeSec.toFixed(2))))
        : null;

    let resolvedParentId: string | null = null;
    let replyToUserId: string | null = null;
    let replyToDisplayName: string | null = null;

    if (input.parentId) {
      const parent = this.db
        .prepare(
          `SELECT c.id, c.video_key, c.user_id, c.parent_id, c.author_role, p.display_name
           FROM video_comments c
           LEFT JOIN viewer_profiles p ON p.user_id = c.user_id
           WHERE c.id = ? AND c.user_id = ? AND c.video_key = ?`,
        )
        .get(input.parentId, input.userId, input.videoKey) as
        | {
            id: string;
            video_key: string;
            user_id: string;
            parent_id: string | null;
            author_role: string;
            display_name: string | null;
          }
        | undefined;
      if (!parent) {
        return {
          ok: false,
          code: "PARENT_NOT_FOUND",
          message: "Không tìm thấy bình luận gốc để trả lời.",
        };
      }
      // TikTok-style 1-level threading: replies to a reply stay attached to the root comment.
      resolvedParentId = parent.parent_id ? String(parent.parent_id) : String(parent.id);
      if (parent.parent_id !== null || parent.author_role === "ai") {
        replyToUserId = String(parent.user_id);
        replyToDisplayName =
          parent.author_role === "ai"
            ? AI_COMMENT_DISPLAY_NAME
            : parent.display_name?.trim() || parent.user_id;
      }
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO video_comments (
           id, video_key, user_id, parent_id, reply_to_user_id, reply_to_display_name,
           author_role, body, video_time_sec, source, pinned, ai_status, ai_note,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'user', ?, ?, ?, 0, 'open', NULL, ?, ?)`,
      )
      .run(
        id,
        input.videoKey,
        input.userId,
        resolvedParentId,
        replyToUserId,
        replyToDisplayName,
        trimmedBody,
        videoTimeSec,
        source,
        now,
        now,
      );

    const row = this.getCommentRowById(id, input.userId)!;
    const { totalCount, rootCount } = this.getVideoCommentCountSummary(
      input.userId,
      input.videoKey,
    );
    return {
      ok: true,
      comment: this.toPublicComment(this.mapCommentRow(row, input.userId)),
      totalCount,
      rootCount,
    };
  }

  updateVideoComment(input: {
    userId: string;
    commentId: string;
    body: string;
  }):
    | { ok: true; comment: VideoComment }
    | { ok: false; statusCode: 403 | 404; code: "COMMENT_NOT_FOUND" | "FORBIDDEN"; message: string } {
    const existing = this.getCommentRowById(input.commentId, input.userId);
    if (!existing || existing.user_id !== input.userId) {
      return {
        ok: false,
        statusCode: 404,
        code: "COMMENT_NOT_FOUND",
        message: "Không tìm thấy bình luận.",
      };
    }
    if (existing.author_role !== "user") {
      return {
        ok: false,
        statusCode: 403,
        code: "FORBIDDEN",
        message: "Không thể chỉnh sửa phản hồi của AI.",
      };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE video_comments SET body = ?, updated_at = ? WHERE id = ? AND user_id = ?`)
      .run(input.body.trim(), now, input.commentId, input.userId);
    const updated = this.getCommentRowById(input.commentId, input.userId)!;
    return {
      ok: true,
      comment: this.toPublicComment(this.mapCommentRow(updated, input.userId)),
    };
  }

  deleteVideoComment(input: {
    userId: string;
    commentId: string;
  }):
    | {
        ok: true;
        id: string;
        videoKey: string;
        deletedCount: number;
        totalCount: number;
        rootCount: number;
      }
    | { ok: false; statusCode: 403 | 404; code: "COMMENT_NOT_FOUND" | "FORBIDDEN"; message: string } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getCommentRowById(input.commentId, input.userId);
      if (!existing || existing.user_id !== input.userId) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 404,
          code: "COMMENT_NOT_FOUND",
          message: "Không tìm thấy bình luận.",
        };
      }
      if (existing.author_role !== "user") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          statusCode: 403,
          code: "FORBIDDEN",
          message: "Không thể xóa phản hồi của AI.",
        };
      }
      const videoKey = String(existing.video_key);
      const replyCountRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM video_comments WHERE parent_id = ?`)
        .get(input.commentId) as { cnt?: number } | undefined;
      const deletedCount = 1 + Number(replyCountRow?.cnt ?? 0);
      this.db
        .prepare(`DELETE FROM video_comments WHERE id = ? AND user_id = ?`)
        .run(input.commentId, input.userId);
      const { totalCount, rootCount } = this.getVideoCommentCountSummary(input.userId, videoKey);
      this.db.exec("COMMIT");
      return {
        ok: true,
        id: input.commentId,
        videoKey,
        deletedCount,
        totalCount,
        rootCount,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  toggleVideoCommentLike(input: {
    userId: string;
    commentId: string;
    value: boolean;
  }):
    | { ok: true; id: string; liked: boolean; likeCount: number }
    | { ok: false; code: "COMMENT_NOT_FOUND"; message: string } {
    const existing = this.getCommentRowById(input.commentId, input.userId);
    if (!existing || existing.user_id !== input.userId) {
      return {
        ok: false,
        code: "COMMENT_NOT_FOUND",
        message: "Không tìm thấy bình luận.",
      };
    }
    this.ensureProfile(input.userId);
    if (input.value) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO video_comment_likes (comment_id, user_id, created_at)
           VALUES (?, ?, ?)`,
        )
        .run(input.commentId, input.userId, new Date().toISOString());
    } else {
      this.db
        .prepare(`DELETE FROM video_comment_likes WHERE comment_id = ? AND user_id = ?`)
        .run(input.commentId, input.userId);
    }
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM video_comment_likes WHERE comment_id = ?`)
      .get(input.commentId) as { cnt?: number } | undefined;
    return {
      ok: true,
      id: input.commentId,
      liked: input.value,
      likeCount: Number(countRow?.cnt ?? 0),
    };
  }

  listInternalComments(input: {
    status?: "open" | "resolved" | "all";
    userId?: string;
    videoKey?: string;
    q?: string;
    includeAi?: boolean;
    cursor?: number;
    limit?: number;
  }): {
    totalCount: number;
    openCount: number;
    resolvedCount: number;
    items: Array<VideoComment & { source: CommentSource; aiNote: string | null }>;
    nextCursor: number | null;
  } {
    const cursor = Math.max(0, Math.floor(input.cursor ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 50)));
    const baseClauses: string[] = [];
    const baseArgs: Array<string | number> = [];
    if (input.userId) {
      baseClauses.push("c.user_id = ?");
      baseArgs.push(input.userId);
    }
    if (input.videoKey) {
      baseClauses.push("c.video_key = ?");
      baseArgs.push(input.videoKey);
    }
    if (input.includeAi === false) {
      baseClauses.push("c.author_role = 'user'");
    }
    if (input.q) {
      const escaped = input.q.replace(/[\\%_]/g, "\\$&");
      baseClauses.push("(c.body LIKE ? ESCAPE '\\' OR COALESCE(c.ai_note, '') LIKE ? ESCAPE '\\')");
      baseArgs.push(`%${escaped}%`, `%${escaped}%`);
    }
    const baseWhere = baseClauses.length > 0 ? `WHERE ${baseClauses.join(" AND ")}` : "";
    const statusRow = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN c.ai_status = 'open' THEN 1 ELSE 0 END), 0) AS open_count,
           COALESCE(SUM(CASE WHEN c.ai_status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolved_count
         FROM video_comments c ${baseWhere}`,
      )
      .get(...baseArgs) as { open_count?: number; resolved_count?: number } | undefined;
    const openCount = Number(statusRow?.open_count ?? 0);
    const resolvedCount = Number(statusRow?.resolved_count ?? 0);

    const clauses = [...baseClauses];
    const args = [...baseArgs];
    if (input.status === "open" || input.status === "resolved") {
      clauses.push("c.ai_status = ?");
      args.push(input.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const totalCount =
      input.status === "open"
        ? openCount
        : input.status === "resolved"
          ? resolvedCount
          : openCount + resolvedCount;

    if (totalCount === 0 || cursor >= totalCount) {
      return { totalCount, openCount, resolvedCount, items: [], nextCursor: null };
    }

    const rows = this.db
      .prepare(
        `SELECT
           c.id, c.video_key, c.user_id, c.parent_id, c.reply_to_display_name,
           c.author_role, c.body, c.video_time_sec, c.source, c.pinned,
           c.ai_status, c.ai_note, c.created_at, c.updated_at,
           p.display_name AS profile_display_name,
           (SELECT COUNT(*) FROM video_comment_likes l WHERE l.comment_id = c.id) AS like_count,
           0 AS liked
         FROM video_comments c
         LEFT JOIN viewer_profiles p ON p.user_id = c.user_id
         ${where}
         ORDER BY c.pinned DESC, c.created_at DESC, c.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, cursor) as unknown as Array<
      Parameters<RecoStore["mapCommentRow"]>[0]
    >;

    const items = rows.map((row) => this.mapCommentRow(row));
    const nextCursor = cursor + items.length < totalCount ? cursor + items.length : null;
    return { totalCount, openCount, resolvedCount, items, nextCursor };
  }

  patchInternalComment(input: {
    commentId: string;
    aiStatus?: CommentAiStatus;
    aiNote?: string | null;
    pinned?: boolean;
    replyBody?: string;
  }):
    | {
        ok: true;
        comment: VideoComment & { source: CommentSource; aiNote: string | null };
        reply: (VideoComment & { source: CommentSource; aiNote: string | null }) | null;
      }
    | { ok: false; code: "COMMENT_NOT_FOUND"; message: string } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getCommentRowById(input.commentId, "");
      if (!existing) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          code: "COMMENT_NOT_FOUND",
          message: "Không tìm thấy bình luận.",
        };
      }
      const nextStatus: CommentAiStatus =
        input.aiStatus ?? (existing.ai_status === "resolved" ? "resolved" : "open");
      const nextNote = input.aiNote !== undefined ? input.aiNote : existing.ai_note;
      const nextPinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing.pinned;
      this.db
        .prepare(
          `UPDATE video_comments
           SET ai_status = ?, ai_note = ?, pinned = ?
           WHERE id = ?`,
        )
        .run(nextStatus, nextNote, nextPinned, input.commentId);

      let reply: (VideoComment & { source: CommentSource; aiNote: string | null }) | null = null;
      const trimmedReply = input.replyBody?.trim() ?? "";
      if (trimmedReply) {
        const replyId = crypto.randomUUID();
        const now = new Date().toISOString();
        const resolvedParentId = existing.parent_id
          ? String(existing.parent_id)
          : String(existing.id);
        const replyToDisplayName =
          existing.parent_id !== null
            ? existing.author_role === "ai"
              ? AI_COMMENT_DISPLAY_NAME
              : existing.profile_display_name?.trim() || existing.user_id
            : null;
        this.db
          .prepare(
            `INSERT INTO video_comments (
               id, video_key, user_id, parent_id, reply_to_user_id, reply_to_display_name,
               author_role, body, video_time_sec, source, pinned, ai_status, ai_note,
               created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'ai', ?, NULL, 'feed', 0, 'resolved', NULL, ?, ?)`,
          )
          .run(
            replyId,
            existing.video_key,
            existing.user_id,
            resolvedParentId,
            existing.parent_id !== null ? existing.user_id : null,
            replyToDisplayName,
            trimmedReply,
            now,
            now,
          );
        const replyRow = this.getCommentRowById(replyId, existing.user_id)!;
        reply = this.mapCommentRow(replyRow);
      }

      const updatedRow = this.getCommentRowById(input.commentId, existing.user_id)!;
      this.db.exec("COMMIT");
      return {
        ok: true,
        comment: this.mapCommentRow(updatedRow),
        reply,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
