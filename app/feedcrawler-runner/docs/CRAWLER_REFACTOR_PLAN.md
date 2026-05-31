# Crawler Refactor Plan

`get_first_social_post.py` should be split, but not in the same step as the project separation.

Current risk:

- The file is large and mixes shared Chrome/CDP helpers with platform-specific crawler logic.
- It also embeds crawler source blocks and dispatches them dynamically.
- A mechanical split can easily change runtime behavior, especially around globals, env overrides, and Chrome debug ports.

Recommended target layout:

```text
feedcrawler/
├── __init__.py
├── cli.py
├── config.py
├── cdp.py
├── chrome.py
├── media.py
├── urls.py
├── platforms/
│   ├── __init__.py
│   ├── facebook.py
│   ├── youtube.py
│   ├── tiktok.py
│   ├── instagram_posts.py
│   └── instagram_stories.py
└── output.py
```

Safe migration order:

1. Add characterization tests around URL classification, output folder parsing, and post ID generation.
2. Extract pure helpers first: URL classification, path sanitizing, output writing, media extension detection.
3. Extract Chrome/CDP helpers second.
4. Move one platform at a time, starting with the least fragile crawler.
5. Keep `get_first_social_post.py` as a thin compatibility wrapper until Prefect and manual commands are verified.

Do not start by splitting all platform code at once. The project boundary split gives most of the debug benefit immediately; the crawler module split should be a second, test-backed refactor.

## Current status

The crawler is now organized under `feedcrawler/platforms/` while
`get_first_social_post.py` remains a compatibility CLI wrapper.

```text
feedcrawler/
├── ingestion.py
├── paths.py
├── urls.py
└── platforms/
    ├── facebook.py
    ├── instagram.py
    ├── instagram_posts.py
    ├── instagram_stories.py
    ├── youtube.py
    ├── tiktok.py
    ├── threads.py
    └── douyin.py
```

Remaining optional cleanup for a later pass:

- Extract duplicated CDP/Chrome helpers into `feedcrawler/cdp.py` and `feedcrawler/chrome.py`.
- Extract shared media download helpers into `feedcrawler/media.py`.
- Keep characterization tests around scan/dedupe and output parsing before touching those shared runtime helpers.
