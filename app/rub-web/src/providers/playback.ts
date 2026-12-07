export type PlaybackStatus =
  | "loading"
  | "playing"
  | "paused"
  | "buffering"
  | "ended"
  | "blocked"
  | "error";

export interface PlaybackSnapshot {
  status: PlaybackStatus;
  ready: boolean;
  currentTime: number;
  duration: number;
  buffered: number;
  muted: boolean;
}
