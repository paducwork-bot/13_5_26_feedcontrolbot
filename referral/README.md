# Download implementation reference

Historical research and experimental tools, not an agent onboarding requirement.
[Current state](../project-os/current-state.md) owns runtime status.
The [pre-audit state snapshot](history/current-state-before-20261124-audit.md)
preserves earlier run/validation details without loading them into every task.

Upstream: https://github.com/Evil0ctal/Douyin_TikTok_Download_API

- Local checkout: `Douyin_TikTok_Download_API/` (independent Git repository).
- Studied on: 2026-11-22.
- Pinned revision: `ed4ec42534b1194f8d8c18be7b4ba493334f5321`.
- Latest commit at clone time: 2026-11-20, release-note build SHA correction.
- License: Apache-2.0; see the upstream `LICENSE` before copying code.
- Analysis: [TikTok and Douyin download flow](tiktok-douyin-download-flow.md).
- YouTube follow-up: [YouTube download comparison](youtube-download-comparison.md)
  covers the direct youtube-dl and yt-dlp paths on three regular videos and
  three actual Shorts.
- Meta-platform research: [Facebook, Instagram and Threads](facebook-instagram-threads-research.md)
  compares profile discovery, photos, videos, carousels, metadata, authentication,
  and the current inactive FeedControl implementations.

The upstream checkout is ignored by FeedControl's Git repository to avoid
accidentally adding a nested repository or vendoring its entire history. These
notes remain trackable. The clone retains its own origin and history.

To reproduce from the FeedControl repository root, when the destination does
not already exist:

```sh
git clone https://github.com/Evil0ctal/Douyin_TikTok_Download_API.git referral/Douyin_TikTok_Download_API
git -C referral/Douyin_TikTok_Download_API checkout --detach ed4ec42534b1194f8d8c18be7b4ba493334f5321
```

The initial analysis was source research. A follow-up comparison used
`benchmark_tiktok.py`; the runner subsequently adopted the direct API/CDN
provider. The benchmark itself made no Telegram/cloud calls.

## Local download comparison

Historical note: the 2026-11-22 comparison is complete. FeedControl subsequently
removed its Savetik implementation, so `benchmark_tiktok.py` is retained as the
original experiment source and is no longer runnable against the current runner.
Use `app/feedcrawler-runner/tools/smoke_direct_downloads.py` to validate the new
TikTok/Douyin provider. The old/new comparison artifacts remain in DATA_DIR.

`benchmark_tiktok.py` runs the existing Savetik code and an API/CDN prototype
using upstream parameter construction, native signing, wreq transport, parsing,
and media planning. The prototype uses Python HTTP streaming instead of the
upstream Go downloader and does not run its API server, identity pool, DB or
queue. Browser setup is shared; startup and initial wait are recorded separately,
while identity extraction was not timed in `run02`. Each method gets a
180-second per-video budget, with alternating order across five input URLs.

Artifacts live under the ignored runner runtime directory:
`app/feedcrawler-runner/data/_benchmarks/20261122_tiktok_compare/`.
`run02/results.json` contains the measured samples; `run02/report.md` contains
the assessment. No cookies or signed URLs are printed in benchmark results.

The isolated venv contains `pydantic`, `structlog`, `wreq`, and `httpx`.
The test host uses Python 3.14.4; the upstream full application declares
Python >=3.12,<3.14. This comparison exercises imported core modules on the
host, not a supported full upstream deployment.

Historical invocation, retained for provenance only; this no longer runs against
the current runner because the Savetik implementation was removed:

```sh
app/feedcrawler-runner/data/_benchmarks/20261122_tiktok_compare/venv/bin/python referral/benchmark_tiktok.py \
  --output app/feedcrawler-runner/data/_benchmarks/20261122_tiktok_compare/run03 \
  --profile https://www.tiktok.com/@bancongg \
  --urls app/feedcrawler-runner/data/_benchmarks/20261122_tiktok_compare/urls.json
```

Results exclude dependency installation, browser startup/session initialization,
URL discovery, and post-download ffprobe validation from per-video timing. They
include metadata lookup, downloader resolution and file transfer. No Telegram
delivery or cloud synchronization is included.

Measured `run02` result: Savetik 0/5 successful files in 199.823 seconds;
API/CDN prototype 5/5 in 3.989 seconds, with all five files passing full decode.
Since the old method failed, these results do not establish a successful-download
speedup ratio. The API/CDN timing excludes browser initialization.

## Bilibili video and subtitle experiment

`smoke_bilibili.py` tests public video detail, progressive MP4 downloads, and
subtitle discovery using an anonymous HTTP session. It reuses the pinned WBI
signer and upstream playurl parameters. Subtitle discovery uses the additional
`/x/player/wbi/v2` endpoint; the pinned upstream Bilibili adapter has no subtitle
implementation. Available subtitle JSON is saved and converted to SRT. A
`need_login_subtitle` response is recorded as login-required, not as proof that
the video has no subtitles. Danmaku is not treated as a subtitle track.

This is a local experiment, not Bilibili integration into FeedControl. It loads
no account cookies or environment secrets and makes no Telegram/cloud calls.
Only part 1 of a multi-part upload is tested. Each downloaded video must contain
audio and video, match its part's duration, and pass full ffmpeg decoding.
Actual ffprobe dimensions are recorded separately from the API quality code.

Run from the repository root with a fresh output directory:

```sh
app/feedcrawler-runner/.venv/bin/python referral/smoke_bilibili.py \
  --output app/feedcrawler-runner/data/_validation/20261122_bilibili/run02
```

Override the three default sample IDs with `--ids BV... BV...`. Video, public
metadata, subtitle results and timings remain under the ignored output directory.
`--quality 32` requests a smaller 480p rendition instead of the default quality
code 80; the server may return a different quality, so inspect ffprobe dimensions.
Timings separate detail lookup from playurl resolution plus file transfer; they
exclude subtitle discovery and ffprobe/ffmpeg validation. Runtime evidence for
the first experiment is in `data/_validation/20261122_bilibili/run01/` beneath
the runner.

## Authenticated quality and subtitle check

After the operator signs into the runner's dedicated Chrome profile and closes
Chrome, `smoke_bilibili_authenticated.py` reads that saved Bilibili session through
CDP into memory and closes its browser before API/CDN transfers. It does not
export cookies. `saved_browser_session.py` scopes cookie reads to the requested
platform and installs cookies with their original domains and paths. Keep other
uses of this profile stopped while the experiment runs.

```sh
app/feedcrawler-runner/.venv/bin/python referral/smoke_bilibili_authenticated.py \
  --output app/feedcrawler-runner/data/_validation/20261122_authenticated/bilibili_run02
```

This experiment requests DASH renditions, records advertised qualities separately
from playable streams, and explicitly probes advertised qualities above the
highest returned one. It downloads the highest returned resolution/quality,
prefers HEVC at equal resolution/quality, downloads audio separately, and muxes
without re-encoding. The final MP4 must match the selected dimensions and part
duration and pass full decoding. Returned subtitle tracks are downloaded as JSON,
converted to sidecar SRT, and checked with ffprobe. They are not embedded in MP4.
CDN transfers use verified 4 MiB ranges with bounded retries; complete-range
checks prevent interrupted retries from duplicating bytes. `--ids BV...` limits
the samples for a retry. The 2026-11-22 saved-session experiment confirmed two
1080p downloads and two JSON/SRT tracks; explicit higher-tier requests were
downgraded to ordinary 1080p for the tested non-VIP session. Evidence is under
runner `data/_validation/20261122_authenticated/`.
This DASH/subtitle experiment extends beyond the pinned upstream progressive-MP4
adapter and does not activate Bilibili in FeedControl.

The TikTok/Douyin smoke tool also accepts `--profile-dir` for an explicitly
authorized saved profile. Without that option it still uses isolated guest
profiles. Neither experiment sends messages or syncs to cloud.

## Session and login conclusions

The pinned upstream imports cookie jars (Cookie header, JSON or Netscape format)
with browser fingerprint into its encrypted identity pool. A single generic
session key is not a complete identity. Bilibili imports require `buvid3`;
`SESSDATA` marks an account session. See upstream `src/dtk/identity/importing.py`
and `documents/en/06-identities-and-proxies.md`.

FeedControl instead reuses its dedicated `.chrome-feedcontrol-profile` and reads
platform cookies/fingerprint through CDP into memory. The operator signed into
TikTok, Douyin and Bilibili in this profile. The authenticated checks reused those
sessions and closed the test browser afterward; cookies were not exported to
reports. Do not run simultaneous crawls against the same profile/debug port.

Some public TikTok/Douyin video URLs worked as guests; this does not mean every
endpoint is anonymous or that cookies are unnecessary. The tested Douyin profile
failed before login and passed after login. Signed media URLs can expire or be
session-bound; the runner restricts CDN cookie forwarding to its existing
TikTok `tt_chain_token` policy instead of forwarding account cookies.

## Subtitle and quality conclusions

| Platform | Current scope | Verified result |
| --- | --- | --- |
| TikTok | Active direct API/CDN provider | Two videos yielded three VTT/SRT tracks: Vietnamese translation (15 cues), automatic Chinese (12), automatic Vietnamese (25). |
| Douyin | Active direct API/CDN provider | Eight detail samples returned no downloadable tracks; this is not platform-wide absence. |
| Bilibili | Experimental scripts only | Saved non-VIP login downloaded two 1080p videos and JSON/SRT tracks with 44 and 136 cues. |
| YouTube | Retained inactive module; direct two-backend benchmark | yt-dlp is primary and youtube-dl is fallback; both passed the six-sample media check. Captions are optional local sidecars; see the comparison linked above. |

TikTok tracks are returned by the platform, including automatic/translated tracks;
FeedControl does not generate transcripts or translations. Optional subtitle
handling is implemented in runner `platforms/subtitles.py`, outside the pinned
vendor parser. After successful media transfer it allows 20 seconds total,
12 tracks and 2 MiB per track. `subtitles.json` lists valid current-run files;
subtitle failures preserve successful media status. Sidecars stay local and are
not embedded into MP4, sent to Telegram, or deleted by delivered-media cleanup.
The implementation suite passed 72 runner tests, with targeted Black/Ruff checks.

The user's Douyin share URL `https://v.douyin.com/19tosohaLNk/` resolved to
`7710937464071933203`: 1920x1080 H.264/AAC, 281.612 seconds, 62,319,744 bytes,
full decode passed. Per-post processing took 70.591 seconds; total including
browser and decoding was 87.813 seconds. A frame at 30 seconds confirms Chinese
text burned into the image. The MP4 has no embedded subtitle stream and the
tested detail API returned no separate tracks. Producing SRT from this example
would require OCR or speech recognition; neither was performed.

Bilibili's pinned upstream adapter uses progressive MP4 and has no subtitle
downloader. The local experiment adds DASH video/audio muxing, verified range
transfers, and `/x/player/wbi/v2` subtitle JSON-to-SRT handling. Advertised 4K or
high-bitrate tiers were not playable in the tested non-VIP session: explicit
requests returned ordinary 1080p. This does not establish what a VIP session
would receive. The operator accepted 1080p for these checks.

Evidence remains under runner `data/`, outside Project OS:

- `_benchmarks/20261122_tiktok_compare/run02/report.md`
- `_validation/20261122_direct_api/`
- `_validation/20261122_bilibili/report.md`
- `_validation/20261122_authenticated/report.md`
- `_validation/20261122_shortvideo_subtitles/report.md`
- `_validation/20261122_douyin_user_link/report.md`
- `_benchmarks/20261122_youtube_compare/report.md`

Canonical current behavior and the direct YouTube flow are in
`project-os/current-state.md` and `project-os/architecture.md` from repository
root. These experiments made no Telegram sends or cloud deployments.
