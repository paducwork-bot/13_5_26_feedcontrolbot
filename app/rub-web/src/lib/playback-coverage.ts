// Track only intervals played while this card was active. HTMLMediaElement.played
// also includes previous visits, so it cannot describe a single watch event.
export class PlaybackCoverage {
  private readonly ranges: [number, number][] = [];

  add(start: number, end: number) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return;
    let i = this.ranges.length;
    while (i > 0 && this.ranges[i - 1]![1] >= start) i--;
    let j = i;
    while (j < this.ranges.length && this.ranges[j]![0] <= end) {
      const [a, b] = this.ranges[j++]!;
      start = Math.min(a, start);
      end = Math.max(b, end);
    }
    this.ranges.splice(i, j - i, [start, end]);
  }

  get seconds() {
    return this.ranges.reduce((sum, [a, b]) => sum + b - a, 0);
  }
}
