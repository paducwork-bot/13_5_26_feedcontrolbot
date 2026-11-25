# YouTube direct downloader replacement

Completed 2026-11-22. The inactive YouTube runner path now downloads directly
through `yt-dlp`, with `youtube-dl` as a fallback when the primary backend is
unavailable or fails to produce validated media.

- Removed the retired desktop downloader integration and its benchmark checkout.
- Added backend discovery tests and deterministic media/subtitle command builders.
- Media uses staged extractor output, FFmpeg muxing, and mandatory ffprobe/full-decode validation.
- Captions run after media in a best-effort sidecar phase; caption failures do not
  invalidate a successful video.
- Metadata and debug output redact transient signed URLs.
- YouTube remains inactive in the normal target allowlist.

Validation: 85 runner tests passed; targeted Black/Ruff, compilation and
`git diff --check` passed. Three live runs on two videos passed full decoding:
regular 1080p with natural HTTP-403 fallback, portrait Short with yt-dlp, and the
same Short with an injected primary failure followed by youtube-dl success.
Both Shorts saved English VTT; a Vietnamese request returned HTTP 429 without
failing media. Results: runner `data/_validation/20261122_youtube_direct/`.
