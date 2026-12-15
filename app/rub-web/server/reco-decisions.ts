import { randomUUID } from "node:crypto";
import { FORMULA_VERSION, type RankedVideoResult, type RecommendationEngine } from "./reco.js";

type Ranking = ReturnType<RecommendationEngine["rankCandidatesWithMeta"]>;

export interface FeedDecision {
  id: string;
  userId: string;
  sessionId?: string;
  videoKey: string;
  version: string;
  activeMode: Ranking["activeMode"];
  activeModeSource: Ranking["activeModeSource"];
  phase: Ranking["phase"];
  focusMomentum: number;
  focusScore?: number;
  focusZone?: Ranking["activeMode"];
  focusLanguage?: Ranking["focusLanguage"];
  planIndex: number;
  slot: RankedVideoResult["breakdown"]["slot"];
  archetype: RankedVideoResult["breakdown"]["archetype"];
  score: number;
  rankedAt: number;
}

// Keep speculative decisions off disk. The client only echoes an opaque ID.
// A restart or eviction loses attribution, never the underlying watch event.
export class DecisionRegistry {
  private readonly pending = new Map<string, FeedDecision>();

  issue(userId: string, sessionId: string | undefined, ranking: Ranking, item: RankedVideoResult) {
    const id = randomUUID();
    if (this.pending.size >= 8192) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(id, {
      id, userId, sessionId, videoKey: item.entry.video.key, version: FORMULA_VERSION,
      activeMode: ranking.activeMode, activeModeSource: ranking.activeModeSource,
      phase: ranking.phase, focusMomentum: ranking.focusMomentum,
      focusScore: ranking.focusScore, focusZone: ranking.focusZone,
      focusLanguage: ranking.focusLanguage,
      slot: item.breakdown.slot, planIndex: item.planIndex, archetype: item.breakdown.archetype,
      score: item.breakdown.total, rankedAt: Date.now(),
    });
    return id;
  }

  resolve(userId: string, request: { decisionId?: string; sessionId?: string; videoKey: string }) {
    const d = request.decisionId ? this.pending.get(request.decisionId) : undefined;
    return d && d.userId === userId && d.sessionId === request.sessionId &&
      d.videoKey === request.videoKey && Date.now() - d.rankedAt < 6 * 3600_000 ? d : undefined;
  }

  clearUser(userId: string) {
    for (const [id, d] of this.pending) if (d.userId === userId) this.pending.delete(id);
  }
}
