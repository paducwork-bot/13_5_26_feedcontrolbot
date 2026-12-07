import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_USER_ID = "owner";
const DEFAULT_DISPLAY_NAME = "Anh Đức (Chính)";
const DEFAULT_DESCRIPTION = "Hồ sơ xem mặc định trên rub-web (đồng bộ điện thoại & Mac)";
const LONG_TERM_HALF_LIFE_DAYS = 14;
const MAX_EVENTS_PER_USER = 5000;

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

export interface VideoFeatureItem {
  axis: FeatureAxis;
  value: string;
}

export interface ViewerProfileSummary {
  userId: string;
  displayName: string;
  description: string;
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

export interface StoredEvent {
  id: number;
  userId: string;
  sessionId: string | null;
  videoKey: string;
  eventType: "watch" | "like" | "unlike" | "save" | "unsave" | "details";
  watchSec: number;
  durationSec: number | null;
  watchRatio: number;
  replays: number;
  reward: number;
  createdAt: string;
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
  creator: 0.28,
  primary_topic: 0.26,
  big_topic: 0.18,
  label: 0.2,
  keyword: 0.12,
  language: 0.14,
  audio_type: 0.14,
  duration_bucket: 0.12,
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

export class RecoStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS viewer_profiles (
        user_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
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
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES viewer_profiles(user_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_viewer_events_user_id
        ON viewer_events(user_id, id DESC);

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
    `);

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

  close(): void {
    this.db.close();
  }

  getActiveDefaultUserId(): string {
    const row = this.db
      .prepare(`SELECT value FROM app_settings WHERE key = 'active_default_user_id'`)
      .get() as { value?: string } | undefined;
    const candidate = row?.value?.trim() || DEFAULT_USER_ID;
    const exists = this.db
      .prepare(`SELECT user_id FROM viewer_profiles WHERE user_id = ?`)
      .get(candidate) as { user_id?: string } | undefined;
    return exists?.user_id ?? DEFAULT_USER_ID;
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
    return this.getProfile(userId)!;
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
    if (active === userId) {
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
      this.db.prepare(`DELETE FROM viewer_events WHERE user_id = ?`).run(userId);
      this.db.prepare(`DELETE FROM viewer_feature_affinities WHERE user_id = ?`).run(userId);
      this.db
        .prepare(`UPDATE viewer_profiles SET updated_at = ? WHERE user_id = ?`)
        .run(now, userId);
      this.db.exec("COMMIT");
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
    return this.listProfiles().find((p) => p.userId === userId) ?? null;
  }

  getInteractionState(userId: string): {
    userId: string;
    displayName: string;
    likedKeys: string[];
    savedKeys: string[];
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

  getRecentEvents(userId: string, limit = 30): StoredEvent[] {
    const rows = this.db
      .prepare(
        `SELECT id, user_id, session_id, video_key, event_type, watch_sec,
                duration_sec, watch_ratio, replays, reward, created_at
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
      createdAt: row.created_at,
    }));
  }

  private applyAffinityUpdates(
    userId: string,
    features: readonly VideoFeatureItem[],
    reward: number,
    countExposure: boolean,
    nowIso: string,
    nowMs: number,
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
      const lr = AXIS_LEARNING_RATES[feat.axis] ?? 0.12;
      const nextScore = clamp(oldScore + lr * (reward - 0.35 * oldScore), -1.5, 1.5);
      const nextExposure = Number(existing?.exposure_count ?? 0) + (countExposure ? 1 : 0);
      const nextPos = Number(existing?.positive_count ?? 0) + (reward >= 0.2 ? 1 : 0);
      const nextNeg = Number(existing?.negative_count ?? 0) + (reward <= -0.25 ? 1 : 0);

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

  recordWatchEvent(params: {
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    watchSec: number;
    durationSec: number | null;
    watchRatio: number;
    replays: number;
    detailsOpened?: boolean;
    reward: number;
    features: readonly VideoFeatureItem[];
    nowIso?: string;
  }): void {
    this.ensureProfile(params.userId);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();

    this.db.exec("BEGIN");
    try {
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
          Number(params.watchRatio.toFixed(3)),
          params.replays,
          Number(params.reward.toFixed(4)),
          nowIso,
          nowIso,
        );

      this.db
        .prepare(
          `INSERT INTO viewer_events (
             user_id, session_id, video_key, event_type, watch_sec,
             duration_sec, watch_ratio, replays, reward, created_at
           ) VALUES (?, ?, ?, 'watch', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.userId,
          params.sessionId ?? null,
          params.videoKey,
          Number(params.watchSec.toFixed(2)),
          params.durationSec,
          Number(params.watchRatio.toFixed(3)),
          params.replays,
          Number(params.reward.toFixed(4)),
          nowIso,
        );

      this.applyAffinityUpdates(
        params.userId,
        params.features,
        params.reward,
        true,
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
  }

  recordToggleInteraction(params: {
    userId: string;
    sessionId?: string | null;
    videoKey: string;
    kind: "like" | "save";
    value: boolean;
    features: readonly VideoFeatureItem[];
    nowIso?: string;
  }): { changed: boolean; reward: number } {
    this.ensureProfile(params.userId);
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
          ? 0.6
          : -0.45
        : params.value
          ? 0.8
          : -0.5;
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
    nowIso?: string;
  }): { changed: boolean; reward: number } {
    this.ensureProfile(params.userId);
    const existing = this.getInteraction(params.userId, params.videoKey);
    if (existing?.detailsOpened) {
      return { changed: false, reward: 0 };
    }
    const nowIso = params.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const reward = 0.25;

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
}
