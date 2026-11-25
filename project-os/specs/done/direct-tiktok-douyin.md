# Direct TikTok and Douyin downloads

## Scope

Replace Savetik and Seekin completely for active TikTok/Douyin crawling, as
requested on 2026-11-22. Enable exactly TikTok and Douyin in cloud/runner source
allowlists; retain inactive platform modules without unrelated deletion.

## Implementation

- Vendor the required upstream signing, request, parsing and transport components
  at commit ed4ec42534b1194f8d8c18be7b4ba493334f5321, including Apache-2.0 license
  and provenance. No runtime imports from referral and no new service/database.
- Keep Chrome for coherent platform session initialization; use signed web APIs
  for detail and profile discovery and download media directly from allowed CDNs.
- Keep existing per-post directory/metadata/manifest contract, history filtering,
  per-video deadlines and direct runner-to-Telegram ownership.
- Validate media before promotion from partial files; do not deliver partial
  albums, cover-only posts or text-only failed TikTok/Douyin output.
- Redact session cookies and signed URLs from persisted metadata/errors.
- Update URL support, CLI options, dependencies and canonical docs.

## Acceptance

- Offline tests cover discovery/dedupe, media mirrors, cookie scoping, incomplete
  transfers, malformed responses, fresh timeout budgets and delivery guards.
- Runner unittest suite and cloud typecheck/format checks pass.
- Live download-only tests cover TikTok regression and several Douyin videos;
  ffprobe/full decode validates resulting files. Artifacts stay under DATA_DIR.
- Report any platform restrictions honestly; no Telegram sends or cloud deploy
  are part of this request.

## Completion - 2026-11-22

Implementation complete. 63 runner tests, targeted Ruff, cloud typecheck and
format checks pass. Three Douyin videos and one TikTok video downloaded and
passed full decode. TikTok profile discovery passed. The tested Douyin profile
requires login/verification in both guest and saved-runner sessions; this is
reported explicitly, not interpreted as no posts. No Worker deployment or
Telegram delivery was performed. Runtime evidence lives under
`app/feedcrawler-runner/data/_validation/20261122_direct_api/`.
