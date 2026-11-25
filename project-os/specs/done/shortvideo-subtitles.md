# Optional TikTok and Douyin subtitle sidecars

Requested 2026-11-22: discover real subtitle tracks and save them when available.

- Inspect detail API subtitle fields without changing vendored parsers.
- Support observed TikTok claInfo.captionInfos and subtitleInfos; recognize
  corresponding Douyin cla_info and auto_video_caption_info shapes when present.
- Save validated original VTT/SRT or normalized timed JSON and playable SRT
  beside media. Caption/description text is not a timed subtitle.
- Use existing platform CDN allowlists, no account cookies on CDN requests,
  bounded size/count/time, and check every redirect. Never persist signed URLs.
- Subtitle errors/timeouts must not turn successful video downloads into failures.
  Record a separate manifest; keep sidecars outside media_files/Telegram uploads.
- Validate extraction, cookie scope, redirects, malformed content, conversion,
  deadlines and media-success behavior offline, then download real tracks.
- Report absence in tested Douyin responses without claiming platform-wide absence.

No new dependency, platform activation, Telegram sends or cloud deployment.

## Completion - 2026-11-22

Implemented in the active direct provider with a separate 20-second subtitle
budget, up to 12 tracks and 2 MiB per track. Optional ffmpeg converts VTT/SRT;
timed JSON utterances are normalized without retaining arbitrary response fields.
Manifest filenames are authoritative; sidecars remain outside media_files.

Two TikTok videos downloaded three real VTT/SRT tracks (Vietnamese translation,
automatic Chinese, automatic Vietnamese). Seven Douyin samples returned no tracks;
support for recognized Douyin field shapes is covered synthetically, not verified
with a live positive sample. Three media downloads passed full decoding and all
three SRTs passed ffprobe. Runner suite: 72 tests pass, including nine new subtitle
tests. Targeted formatting/lint and diff whitespace checks pass.

Follow-up on 2026-11-22: user-provided Douyin video `7710937464071933203`
downloaded at 1080p and passed full decoding. A direct frame confirms burned-in
Chinese text, while the detail API returned no tracks and ffprobe found no
embedded subtitle stream. Eight Douyin samples have now returned no separate
tracks; a positive live Douyin subtitle case is still unverified. No OCR/ASR was
added. Evidence: runner `data/_validation/20261122_douyin_user_link/report.md`.
