# How this project downloads TikTok and Douyin media

Scope: source inspection at `ed4ec42534b1194f8d8c18be7b4ba493334f5321`,
2026-11-22. Statements about platform behavior below describe this revision's
implementation and upstream observations. The final FeedControl section records
subsequent integration and live checks; see `README.md` for their evidence.
Upstream source paths below are relative to `Douyin_TikTok_Download_API/`.

## Main finding

The current implementation fetches the platforms' web API responses, extracts
media URLs, and downloads bytes directly from platform CDNs. It does not need
Savetik or Seekin for this path. "Without watermark" means selecting an existing
clean playback stream; it does not erase a watermark from downloaded frames.

This checkout uses the `src/dtk/` architecture, with Python services, an identity
pool, signing implementations, and a Go downloader sidecar. Older tutorials
about this repository may describe a different layout or signing scheme.

## End-to-end flow

1. Parse a platform URL or expand a short share URL into a content/author identity
   (`src/dtk/urls/parse.py`, `expand.py`, `ids.py`).
2. Select a platform endpoint and construct its parameters through the adapter
   and `platforms/<platform>/params.py`.
3. Select an identity: cookies, browser fingerprint, and associated network
   configuration. `services/fetch.py` coordinates scheduling, signing, transport,
   response classification, and cookie updates.
4. Sign the exact request query. Send it through the browser-emulating
   `transport/wreq_transport.py`; preserve signed query bytes and signed headers.
5. Parse JSON into normalized `Content`, `Media`, `VideoStream`, author and stats
   models. Parsers themselves perform no network IO.
6. `worker/ops/media_download.py` obtains current content and refreshes media
   metadata where needed. `media/plan.py` chooses files, mirrors, names, MIME
   constraints, and byte ceilings.
7. Submit the job through `media/client.py` to `docker/downloader/`. The Go
   service tries media mirrors, streams bytes to disk, and reports results.

## TikTok

### Finding posts and obtaining metadata

The endpoint table in `src/dtk/platforms/tiktok/endpoints.py` includes:

| Purpose | Upstream web API path | Identifier |
| --- | --- | --- |
| Post detail | `/api/item/detail/` | Item ID |
| Author lookup | `/api/user/detail/` | `uniqueId` or `secUid` |
| Author posts | `/api/post/item_list/` | `secUid`, with cursor pagination |

The adapter's Python argument names, such as `item_id` and `sec_uid`, are mapped
to web API parameter names by its parameter builders. Do not send the Python
argument names directly as an assumed wire format.

`src/dtk/platforms/tiktok/parser.py` reads the detail response from
`itemInfo.itemStruct`. For video media, `_media()` reads `video.playAddr` and
`video.downloadAddr`; `_bitrate_streams()` reads
`video.bitrateInfo[].PlayAddr.UrlList`, bitrate, codec, and size metadata.
Photo posts use `imagePost.images[].imageURL.urlList` as a separate media type.
Engagement counters prefer `statsV2`, falling back field-by-field to `stats`.

### Signing and session binding

Read `src/dtk/signing/native/signer.py` (`_sign_tiktok`) and
`src/dtk/signing/native/tiktok_sign.py`. This revision implements TikTok's
current SDK parameter scheme: `X-Dynosaur`, `msToken`, `X-Bogus`, then `X-Gnarly`.
Its `X-Bogus` value for this path is `1`; copying an older standalone X-Bogus
implementation is not equivalent. It takes a real `msToken` when available and
does not fabricate a replacement for TikTok.

The difficult dependency is the complete session, not only the signature:

- `parser.read_device_id()` extracts `webapp.app-context.wid` from the page's
  `__UNIVERSAL_DATA_FOR_REHYDRATION__` state.
- `services/fetch.py` learns and retains that identity's device ID and absorbs
  returned cookies.
- Video media is marked `session_bound=True`. Upstream reports that CDN links
  containing `tk=tt_chain_token` require the corresponding session token and
  device ID used when fetching the link.
- `worker/ops/media_download.py` fetches current TikTok metadata for the download
  and retains the identity ID. `media/plan.py` forwards only the allowed
  `tt_chain_token` cookie, scoped to `tiktok.com`, rather than the full cookie jar.

Practical consequence: obtaining a URL with one identity and downloading it as
an unrelated HTTP client can return 403. A generic `GET(video_url)` is not a
complete replacement for the current FeedControl downloader.

## Douyin

### Finding posts and obtaining metadata

The endpoint table in `src/dtk/platforms/douyin/endpoints.py` includes:

| Purpose | Upstream web API path | Identifier |
| --- | --- | --- |
| Post detail | `/aweme/v1/web/aweme/detail/` | `aweme_id` |
| Author lookup | `/aweme/v1/web/user/profile/other/` | `sec_user_id` |
| Author posts | `/aweme/v1/web/aweme/post/` | `sec_user_id`, `max_cursor` pagination |

The author-post endpoint prefers a logged-in identity for the initial page and
requires login for subsequent pages in this revision's endpoint policy. Upstream
notes that guest results can omit recent posts; an empty/restricted response must
not automatically mean "no new posts".

`src/dtk/platforms/douyin/parser.py` normalizes aweme data. For video media:

1. `video.play_addr` is the preferred clean playback stream.
2. `video.bit_rate[].play_addr` supplies alternative streams.
3. `video.download_addr` is appended as a **watermarked fallback**.

The download planner preserves this ordering and combines available URLs into
mirrors. Therefore, this implementation can ultimately download a watermarked
Douyin file if the clean mirrors fail. A strict no-watermark requirement would
need an explicit filtering policy before building the download plan.

Image albums and live-photo clips are handled separately. A live photo can have
a still image and its own short video; the post-level video field can represent
background music, so treating every album as a normal video is incorrect.

### Signing

Read `src/dtk/signing/native/signer.py`, `abogus.py`, and `websign.py`.
The Douyin path supports A-Bogus signing and supplements requests with the
visitor parameters/web signature when the identity has the relevant cookies.
These include `verifyFp`/`fp` from `s_v_web_id`, `uifid` from `UIFID_TEMP`, and
`x-secsdk-web-signature`. Signed headers must survive transport conversion.

`src/dtk/signing/registry.py` manages native signing and browser-RPC fallback/
comparison policies. Browser support remains relevant for session and signing
maintenance even though media bytes are fetched directly over HTTP.

## Download reliability

Read `src/dtk/media/plan.py`, `src/dtk/worker/ops/media_download.py`, and
`docker/downloader/download.go` with `safety.go` and `cookies.go`.

- Signed CDN URLs are transient. The worker checks metadata age and can reparse
  content; TikTok's session-bound path needs a fresh fetch tied to its identity.
- The plan preserves mirror priority instead of blindly choosing highest bitrate.
- Media hosts are allowlisted. Cookie forwarding is restricted by name/domain.
- Downloads enforce accepted Content-Type and byte limits; an HTTP 200 HTML error
  page is not accepted as a successful MP4.
- The downloader supports bounded same-mirror range continuation for interrupted
  transfers, with Content-Range validation, plus alternative mirrors.
- Bytes are written to `.part`, then renamed after successful completion.
  This is not a promise of resuming a partial file across process restarts.
- A metadata sidecar records stable post information without persisting signed
  media URLs as durable download addresses.

## Relevance to FeedControl

The original investigation began with Savetik for TikTok and an inactive Seekin
Douyin module. Both providers were subsequently replaced on 2026-11-22 by
`app/feedcrawler-runner/feedcrawler/platforms/direct_api.py`. TikTok and Douyin
are now the only active sources in local runner/cloud source; the updated remote
Worker has not been deployed. See `project-os/decisions/README.md`, ADR-0004.

FeedControl vendors the required pinned core under `feedcrawler/_vendor/dtk` and
uses Chrome for cookies/fingerprint, native signed APIs for metadata, and Python
HTTP transfers for CDN bytes. It does not run the upstream API server, identity
database, queue, or Go downloader. Unlike the upstream watermarked fallback
described above, FeedControl explicitly excludes watermarked streams.

Optional subtitle extraction and sidecar downloads are FeedControl additions
outside the vendored parser. TikTok VTT/SRT is live-verified; eight Douyin samples
returned no downloadable tracks, including one with confirmed burned-in Chinese
text. Bilibili DASH selection and subtitle JSON/SRT are separate experimental
extensions, not active runner features. See `README.md` for session handling,
quality limits, benchmark results and runtime evidence paths.

## Reading and verification checklist

Start with the two endpoint tables and parsers, then follow `services/fetch.py`,
the signer, `worker/ops/media_download.py`, `media/plan.py`, and the Go downloader.
Useful existing upstream tests include:

- `tests/replay/test_tiktok_parser.py`
- `tests/replay/test_douyin_parser.py`
- `docker/downloader/download_test.go`

Completed: clone, pinned source inspection, five-video TikTok comparison,
runner integration, authenticated TikTok/Douyin checks, subtitle checks, and
experimental Bilibili downloads. These exercise the selected core and local
implementation; a full upstream deployment and upstream test suite were not run.
