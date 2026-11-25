# YouTube download comparison

The 2026-11-22 isolated comparison evaluated direct `youtube-dl` and `yt-dlp`
transfers on three regular videos and three Shorts. The historical four-path
experiment is retired; its desktop downloader and third-party web flow are not
part of FeedControl.

## Results

Both direct extractors passed 6/6 media trials in the controlled 1080p H.264/AAC
pass, with full FFmpeg decoding. Mean completion was 2.15 seconds for regular
videos and 4.10 seconds for Shorts with `youtube-dl`; `yt-dlp` measured 7.44 and
3.15 seconds. These small guest samples describe one host and network, not a
universal speed ranking. `youtube-dl` was faster on the regular samples while
`yt-dlp` was faster on the Shorts.

Both tools resolve YouTube metadata and format manifests, download video/audio
from YouTube CDNs, and call FFmpeg when separate streams need muxing. The runner
requests H.264/AAC MP4 up to 1080p and validates audio/video streams, expected
duration when known, and full decoding before marking the crawl successful.

## Subtitles and metadata

The direct tools expose title, description, channel, duration, format metadata,
manual captions and automatic captions. FeedControl downloads caption sidecars in
a separate best-effort step (`.vtt` or `.srt`). A subtitle failure leaves a valid media result successful. Sidecars remain
local and are not uploaded to Telegram automatically.

The benchmark downloaded English captions with both tools on at least one sample;
HTTP 429 appeared for some language requests. A rate-limit response does not mean
that the video has no captions.

## FeedControl decision

YouTube now uses `yt-dlp` as the primary backend and retries the same download
with `youtube-dl` only when the primary backend is unavailable or produces no
validated media. The fallback is discovered from the installed executable or
Python module. Neither backend's signed CDN URLs are written to metadata or debug
reports. FFmpeg and ffprobe are required for muxing and validation. Captions use
a separate 30-second budget for English, Vietnamese and the original language when known.

The runner still keeps YouTube inactive in normal target allowlists. If activation
is requested later, install the runner requirements and FFmpeg/ffprobe and test the
current extractor versions against the intended account/profile and media policy.

## Reproduction

The retained two-backend harnesses are `benchmark_youtube.py`,
`benchmark_youtube_worker.py`, and `benchmark_youtube_subtitles.py`. Runtime
artifacts belong under the ignored runner `data/_benchmarks/` directory. No
Telegram messages, cloud deployments, cookies, or secrets are used.

## Replacement validation

85 runner tests passed. Three live runs on two videos passed full decoding:

| Run | Backend used | Output | Captions |
| --- | --- | --- | --- |
| Regular video | youtube-dl after actual yt-dlp HTTP 403 | 1920x1080 H.264/AAC | No sidecar obtained |
| Short | yt-dlp | 1080x1920 H.264/AAC | English VTT retained; Vietnamese HTTP 429 |
| Same Short with injected primary failure | youtube-dl | 1080x1920 H.264/AAC | English VTT retained |

Initial youtube-dl caption warnings were suppressed by the harness arguments;
the implementation now records warning-level HTTP errors even on exit code zero.
This diagnostic correction is unit-tested. The live runs validate the new runner
path, distinct from historical library benchmarks. Details remain under runner
`data/_validation/20261122_youtube_direct/`. No cookies or Telegram calls were used.
