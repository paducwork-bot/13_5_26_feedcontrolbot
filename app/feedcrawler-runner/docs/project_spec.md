# Đặc Tả Dự Án: FeedCrawler Runner

Cập nhật theo hiện trạng project ngày 2026-05-26. Tài liệu này chỉ mô tả phần `feedcrawler-runner`; `feedcontrol-cloud` được nhắc tới như control plane/API mà runner phụ thuộc.

## 1. Mục Tiêu

`feedcrawler-runner` là worker Python chạy trên Mac để thực hiện phần nặng của FeedControl:

- Lấy danh sách target và history đã gửi từ Cloudflare Worker.
- Crawl bài mới nhất từ các profile/channel social.
- Lưu nội dung, metadata, media và marker crawl vào `DATA_DIR`.
- Gửi bài đã crawl trực tiếp vào đúng Telegram forum topic.
- Sync trạng thái gửi thành công/thất bại, Telegram message IDs và ID bài đã gửi thành công về Cloudflare D1.
- Dọn media runtime sau mỗi batch run.

Cloudflare Worker không lưu media/debug artifact và không làm relay file. Cloud chỉ quản lý topic, link, `thread_id`, `Sent_History` và `Delivery_Status`.

## 2. Phạm Vi Hiện Tại

### Có trong project

- Batch entrypoint: `python3 prefect_flow.py`.
- Single URL crawler/debug entrypoint: `python3 get_first_social_post.py --url <url> --no-telegram`.
- Prefect decorators cho flow/task, có fallback khi thiếu package `prefect`.
- Pipeline crawl 2 bước: scan danh sách post mới nhất rồi dedupe bằng history trước khi crawl chi tiết.
- Cơ chế history qua `CRAWLER_HISTORY_IDS`, `CRAWLER_CRAWLED_LINKS`, `CRAWLED_LINKS`, `SENT_HISTORY_IDS`.
- Chrome/CDP dùng Chrome profile đã login, clone sang runtime profile tạm trước khi crawl.
- Telegram upload bằng Pyrogram/MTProto hoặc Bot API.
- Cleanup media sau khi sync.

### Nền tảng trong feedcrawler

Code runner nhận diện và dispatch các platform sau:

- `facebook`
- `youtube`
- `tiktok`
- `instagram`
- `threads`
- `douyin`

Lưu ý hiện trạng tích hợp cloud: `feedcontrol-cloud` hiện chỉ validate/nhận link admin cho Facebook, YouTube, TikTok và Instagram. `get_first_social_post.py` vẫn crawl được Threads/Douyin khi chạy trực tiếp, và batch runner cũng xử lý được nếu API trả target hợp lệ cho hai platform này.

### Không thuộc trách nhiệm feedcrawler

- Telegram admin command, webhook, inline confirmation.
- Tạo/xóa Telegram forum topic.
- Quản lý schema D1.
- Lưu media lên Cloudflare.
- Gửi media thông qua Cloudflare Worker.
- Chạy Telegram bot polling local.

## 3. Kiến Trúc

```text
Telegram admin private chat
        |
        v
feedcontrol-cloud
Cloudflare Worker + D1
        |
        | GET /api/targets
        | GET /api/history
        v
feedcrawler-runner
prefect_flow.py
        |
        | subprocess: get_first_social_post.py
        v
feedcrawler/platforms/*
Chrome/CDP + downloader helpers
        |
        v
DATA_DIR/<platform>/<profile>/<post_id>/
        |
        | direct Telegram upload
        v
Telegram group forum topic

feedcrawler-runner
        |
        | POST /api/sync sent/failed delivery status
        v
feedcontrol-cloud
Cloudflare Worker + D1
```

`prefect_flow.py` là orchestration layer. Platform crawler chỉ crawl và ghi file; gửi Telegram trực tiếp và sync delivery status nằm ở flow.

## 4. Luồng Chạy Batch

Lệnh chạy batch hiện tại:

```bash
python3 prefect_flow.py
```

Flow `daily_crawl_flow()` chạy theo thứ tự:

1. `configure_file_logging()` tạo file log.
2. `fetch_cloud_data()` gọi:
   - `GET /api/targets`
   - `GET /api/history`
3. `execute_crawler(cloud_data)` crawl target, mặc định tuần tự và có thể chạy song song bằng `CRAWLER_MAX_PARALLEL`:
   - Lấy `profile_url`, `topic_name`, `thread_id`.
   - Dùng `platform` từ cloud hoặc tự classify URL.
   - Spawn subprocess:

     ```bash
     nice -n 15 python3 get_first_social_post.py \
       --url <profile_url> \
       --no-telegram \
       --timeout-seconds <CRAWLER_TIMEOUT_SECONDS>
     ```

   - Khi `CRAWLER_MAX_PARALLEL > 1`, cấp `--debug-port` riêng từ `CRAWLER_DEBUG_PORT_BASE` để nhiều Chrome runtime chạy cùng lúc.
   - Truyền history vào subprocess qua `CRAWLER_HISTORY_IDS`.
   - Truyền `DATA_DIR`, `SOCIAL_PROFILE_URL`, `TELEGRAM_SEND_MEDIA=false`.
   - Parse stdout marker `===== OUTPUT FOLDER =====`.
   - Đọc `crawl_status.json`, `content.txt`, `metadata.txt` và media trong output folder.
   - Bỏ qua item có `status=skipped_history`, hoặc history key đã tồn tại.
   - Tạo item gửi Telegram gồm `video_id`, `profile_url`, `thread_id`, text/source và `media_paths`.
   - Ghi report debug dưới `DATA_DIR/_crawl_reports/`, gồm JSON summary từng run và stdout/stderr từng target.
4. `broadcast_to_telegram(items)` gửi từng item trực tiếp vào `GROUP_CHAT_ID` + `thread_id`, thu `telegram_message_ids` nếu Telegram trả về.
5. `sync_and_cleanup(delivery_result)`:
   - Gọi `POST /api/sync` cho cả item gửi Telegram thành công và thất bại.
   - Chỉ item gửi thành công được cloud ghi vào `Sent_History`; cả thành công/thất bại được ghi vào `Delivery_Status`.
   - Xóa toàn bộ file media dưới `DATA_DIR` theo extension media.
   - Xóa folder rỗng sau cleanup.

Lỗi riêng từng target hoặc từng item Telegram được log rồi tiếp tục item khác. Lỗi hệ thống ở API/env/dependency có thể làm flow fail.

## 5. Luồng Chạy Single URL

Lệnh debug một URL, không gửi Telegram:

```bash
python3 get_first_social_post.py --url <profile_or_post_url> --no-telegram --debug
```

Luồng trong `get_first_social_post.py`:

1. Load `.env`, refresh config local.
2. Validate URL bằng `feedcrawler.urls.validate_supported_social_url()`.
3. In marker:
   - `===== SOCIAL PLATFORM =====`
   - platform
   - normalized URL
4. Đọc history từ các biến `CRAWLER_HISTORY_IDS`, `CRAWLER_CRAWLED_LINKS`, `CRAWLED_LINKS`, `SENT_HISTORY_IDS`.
5. Dispatch sang module platform:
   - `facebook.crawl_fb_targets()`
   - `youtube.crawl_yt_targets()`
   - `tiktok.crawl_tiktok_targets()`
   - `instagram.crawl_ig_targets()`
   - `threads.crawl_threads_targets()`
   - `douyin.crawl_douyin_targets()`
6. Mỗi platform scan tối đa `--scan-limit` candidate, mặc định `5`.
7. `feedcrawler.ingestion.filter_new_candidates()` dedupe candidate bằng:
   - `platform:post_id`
   - bare `post_id`
   - normalized URL
   - `platform:normalized_url`
8. Nếu không còn bài mới, in `===== NO NEW TARGETS =====`.
9. Với bài mới, crawl chi tiết, ghi output folder và in `===== OUTPUT FOLDER =====`.

Exit code của CLI bằng `0` nếu có ít nhất một target thành công hoặc không có gì cần crawl; `124` khi timeout; `2` khi URL không hỗ trợ.

## 6. Hợp Đồng Cloud API

Runner gọi API bằng header:

```text
x-api-secret: <INTERNAL_API_SECRET>
```

### `GET /api/targets`

Trả về danh sách target:

```json
[
  {
    "profile_url": "https://www.instagram.com/example",
    "topic_name": "topic-a",
    "thread_id": 123,
    "platform": "instagram"
  }
]
```

Quy tắc runner:

- `profile_url` bắt buộc.
- `topic_name` và `thread_id` bắt buộc để route Telegram.
- `platform` có thể thiếu; runner tự classify nếu domain được hỗ trợ.
- Link không hỗ trợ bị skip và ghi warning.

### `GET /api/history`

Trả về list ID đã gửi:

```json
[
  "instagram:DRLhVupEkoF",
  "youtube:NgDFMAvC5XI",
  "tiktok:7638071675300498705"
]
```

Runner ưu tiên key `platform:post_id`, đồng thời vẫn hỗ trợ bare `post_id` để tương thích history cũ.

### `POST /api/sync`

Runner sync item gửi Telegram thành công và thất bại. Item thành công được dùng để chống gửi trùng; item thất bại chỉ lưu delivery status để có thể retry sau.

```json
{
  "sent": [
    {
      "video_id": "instagram:DRLhVupEkoF",
      "profile_url": "https://www.instagram.com/example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "instagram",
      "post_url": "https://www.instagram.com/p/DRLhVupEkoF",
      "telegram_message_ids": [1001, 1002]
    }
  ],
  "failed": [
    {
      "video_id": "instagram:FAILED",
      "profile_url": "https://www.instagram.com/example",
      "topic_name": "topic-a",
      "thread_id": 123,
      "platform": "instagram",
      "post_url": "https://www.instagram.com/p/FAILED",
      "error": "Telegram send failed"
    }
  ]
}
```

Cloud upsert item thành công vào `Sent_History(video_id, profile_url, timestamp)` và upsert mọi item vào `Delivery_Status`.

## 7. Cấu Hình

File mẫu: `.env.example`.

Biến bắt buộc cho batch:

- `CLOUDFLARE_API_URL`
- `INTERNAL_API_SECRET`
- `BOT_TOKEN`
- `GROUP_CHAT_ID`
- `CHROME_PROFILE_DIR`
- `CHROME_BIN`

Biến runtime chính:

- `DATA_DIR`: nơi lưu output crawler.
- `FEEDCONTROLBOT_LOG_PATH`: file log runner.
- `CHROME_DEBUG_PORT`: port mặc định cho Facebook.
- `CHROME_RUNTIME_TEMP_DIR`: nơi clone Chrome runtime profile.
- `CRAWLER_TIMEOUT_SECONDS`: timeout mỗi target, mặc định `180`.
- `CRAWLER_DEBUG`: thêm `--debug` cho crawler subprocess khi true.
- `CRAWLER_MAX_PARALLEL`: số target crawl song song, mặc định `1`; dùng `3` để mở tối đa ba Chrome runtime cùng lúc.
- `CRAWLER_DEBUG_PORT_BASE`: port đầu để cấp cho crawler song song, mặc định `9300`.
- `TELEGRAM_MAX_MEDIA_FILES`: số media tối đa gửi mỗi item, mặc định `10`.
- `TELEGRAM_ITEM_TIMEOUT_SECONDS`: timeout gửi Telegram mỗi item, mặc định `1200`.

Telegram backend:

- `TELEGRAM_UPLOAD_BACKEND=auto|mtproto|pyrogram|bot_api`.
- `auto` chọn MTProto nếu có đủ `TELEGRAM_API_ID` và `TELEGRAM_API_HASH`, ngược lại dùng Bot API.
- `PYROGRAM_SESSION_NAME`, `PYROGRAM_SESSION_DIR`, `PYROGRAM_SESSION_STRING` cấu hình session MTProto.

Tùy chọn platform:

- `FACEBOOK_CHROME_DEBUG_PORT`
- `YOUTUBE_CHROME_DEBUG_PORT`
- `TIKTOK_CHROME_DEBUG_PORT`
- `INSTAGRAM_CHROME_DEBUG_PORT`
- `INSTAGRAM_STORIES_CHROME_DEBUG_PORT`
- `THREADS_CHROME_DEBUG_PORT`
- `DOUYIN_CHROME_DEBUG_PORT`
- `YOUTUBE_TAB=videos|shorts|streams`
- `YOUTUBE_FORMAT`
- `YOUTUBE_COOKIES_FROM_BROWSER`
- `INSTAGRAM_MODE=auto|post|reel|story`
- `DOUYIN_SEEKIN_URL`
- `DOUYIN_WAIT_SEEKIN`
- `DOUYIN_VERIFY_TIMEOUT`
- `DOUYIN_PROFILE_RELOAD_ATTEMPTS`

Lưu ý hiện trạng code: một số constant trong `prefect_flow.py` được đọc trước khi file `.env` được load (`DATA_DIR`, log path, timeout, debug, Telegram limits). Khi chạy bằng shell/scheduler, nên export các biến quan trọng vào environment trước lệnh `python3 prefect_flow.py`, hoặc chỉnh code để load `.env` trước khi khởi tạo constant.

## 8. Dữ Liệu Và Output

Output chuẩn:

```text
DATA_DIR/<platform>/<profile_key>/<post_id>/
```

Ví dụ:

```text
data/instagram/liinhbae/DRLhVupEkoF/
data/youtube/ZhangkaiChinese/NgDFMAvC5XI/
data/tiktok/bancongg/7638071675300498705/
```

File trong post folder:

- `crawl_status.json`: marker bắt buộc để flow đọc identity.
- `content.txt`: caption/description/text.
- `metadata.txt`: source URL, profile/channel, downloader status, files.
- `debug.json`, `debug_post.html`, `debug_post.txt`: chỉ khi debug hoặc lỗi.
- Media: `.jpg`, `.jpeg`, `.png`, `.webp`, `.mp4`, `.mov`, `.m4v`, `.webm`.

`crawl_status.json` có dạng:

```json
{
  "platform": "instagram",
  "profile_url": "https://www.instagram.com/example",
  "post_id": "DRLhVupEkoF",
  "history_id": "instagram:DRLhVupEkoF",
  "status": "crawled",
  "updated_at": "2026-05-26T10:00:00"
}
```

`status` hiện dùng:

- `crawled`: bài mới hoặc đã crawl chi tiết.
- `skipped_history`: crawler phát hiện bài đã có trong history và không cần download/gửi lại.

Folder lỗi dùng helper `failed_output_dir()`:

```text
DATA_DIR/<platform>/<profile_key>/<post_id>__failed_<reason>_<timestamp>/
DATA_DIR/<platform>/<profile_key>/unknown_post__failed_<reason>_<timestamp>/
```

## 9. Hành Vi Theo Platform

### Facebook

- Hỗ trợ profile/page/group/post/story tùy URL scan được.
- Dùng Chrome/CDP để scan và extract nội dung.
- Ghi `content.txt`, `metadata.txt`, `crawl_status.json`.
- Download media trực tiếp từ URL tìm được.

### YouTube

- Hỗ trợ channel tab và video URL.
- `YOUTUBE_TAB` chọn `videos`, `shorts` hoặc `streams`.
- Ưu tiên `yt-dlp` để scan flat playlist và download.
- Fallback Chrome/CDP cho bước scan nếu `yt-dlp` scan lỗi.
- Nếu thiếu `yt-dlp`, crawl detail có thể ghi metadata nhưng download video sẽ fail.

### TikTok

- Hỗ trợ profile và video URL.
- Scan bằng Chrome/CDP.
- Lấy metadata từ trang video.
- Download qua Savetik flow, có thể click download khi bật `--click-download`.

### Instagram

- Hỗ trợ profile, post, reel, story URL.
- `INSTAGRAM_MODE=auto` ưu tiên story, reel rồi post.
- `post`/`reel` dùng `instagram_posts.py`.
- `story` dùng `instagram_stories.py`.
- Profile scan có thể kiểm tra thêm tab Reels.

### Threads

- Hỗ trợ profile và post URL.
- Dùng Chrome/CDP để scan/extract và download media.
- Có thêm dedupe theo dữ liệu local đã tồn tại trong output folder.

### Douyin

- Hỗ trợ profile, video và note URL.
- Có bước xử lý/đợi verification/captcha trên Chrome.
- Download qua Seekin downloader flow.
- Ghi thêm debug khi scan rỗng, captcha hoặc downloader lỗi.

## 10. Telegram Message

Message Telegram được build trong `prefect_flow.build_telegram_message()`:

- Section `<b>Content</b>` gồm title và content/caption.
- Section `<b>Nguồn</b>` gồm post URL, shared post URL nếu có, profile URL.
- Caption media giới hạn 1024 ký tự.
- Text overflow được gửi thành các message riêng, mỗi chunk tối đa khoảng 3900 ký tự.
- Album image/video gửi theo batch tối đa 10 file.
- File không phải image/video gửi như document.
- Retry 4 lần cho rate limit/timeout/network error.

MTProto dùng `reply_to_message_id=thread_id`. Bot API dùng `message_thread_id=thread_id`.

## 11. Scheduler Và Prefect

Chạy thủ công:

```bash
python3 prefect_flow.py
```

Schedule khuyến nghị nếu dùng Prefect deployment:

```text
cron="0 6 * * *", timezone="Asia/Ho_Chi_Minh", worker pool="mac-m4-pool"
```

Project vẫn nên giữ khả năng chạy CLI trực tiếp để debug nhanh khi Prefect server/worker gặp sự cố:

```bash
python3 get_first_social_post.py --url <url> --no-telegram --debug
```

## 12. Kiểm Thử

Chạy test hiện có:

```bash
python3 -m unittest discover -s tests
```

Test coverage hiện tập trung vào:

- URL classification/normalization.
- History parsing và skip logic.
- Path helper.
- Ingestion/dedupe.
- Build message Telegram và dedupe media.
- Threads local data dedupe.

## 13. Tiêu Chí Hoàn Thành Vận Hành

Một batch run được coi là đạt khi:

- Fetch được targets và history từ cloud.
- Mỗi target hợp lệ được scan và dedupe trước khi crawl chi tiết.
- Bài đã có trong `Sent_History` không được gửi lại.
- Bài mới có output folder chứa `crawl_status.json`.
- Telegram gửi vào đúng `thread_id`.
- Item gửi thành công và thất bại đều được sync về `/api/sync`.
- Chỉ item gửi thành công được ghi vào `Sent_History`; item thất bại không làm mất quyền retry.
- Media runtime được cleanup sau sync.
- Log đủ để biết target nào skip, target nào fail, item nào đã gửi.

## 14. Rủi Ro Hiện Tại

- `feedcontrol-cloud` chưa expose Threads/Douyin qua admin flow dù runner đã có platform module.
- Một số biến trong `.env` không ảnh hưởng tới constant đã đọc sớm trong `prefect_flow.py` nếu không export trước khi chạy.
- `TELEGRAM_SEND_ENABLED` là biến legacy cho crawler direct, không phải kill switch của batch flow.
- Cleanup hiện xóa toàn bộ media trong `DATA_DIR`, kể cả media của item đã crawl nhưng gửi Telegram fail trong cùng run.
- YouTube download phụ thuộc `yt-dlp`, nhưng dependency này không nằm trong `requirements.txt`.
- TikTok/Douyin phụ thuộc downloader web bên thứ ba nên có thể lỗi khi UI/API của downloader thay đổi.
