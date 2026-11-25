# Facebook, Instagram và Threads: nghiên cứu nguồn tải

- Ngày kiểm tra: 2026-11-22
- Phạm vi: tìm bài từ profile/page, tải video, ảnh đơn, carousel/album, lấy text và metadata.
- Đây là nghiên cứu nguồn và mã hiện có; chưa bật ba nền tảng này trong allowlist và chưa thực hiện live benchmark tải.

## Kết luận nhanh

| Nền tảng | Tìm bài từ profile | Media | Text/metadata | Auth thực tế |
| --- | --- | --- | --- | --- |
| Facebook | Chrome hiện tại; gallery-dl hỗ trợ một số URL profile/photos/albums | Video qua URL video; ảnh và album qua gallery-dl/HTML | Có thể lấy caption và metadata tùy loại trang | Public đôi khi không cần; profile/group/private thường cần cookie; Page API dùng Page access token |
| Instagram | Chrome hiện tại; Instaloader/gallery-dl có profile/reels/stories | Ảnh, video, carousel, reels, stories | Caption, thời gian, user, lượt thích/bình luận tùy endpoint | Cookie/session thường ổn định hơn; API chính thức yêu cầu Professional account |
| Threads | Chrome hiện tại; API chính thức có profile discovery và keyword search | `IMAGE`, `VIDEO`, `CAROUSEL_ALBUM` và URL media; text post không có file media | Text, username, timestamp, permalink, alt text, children, topic và một số count | API dùng Threads access token; không thay bằng Chrome cookie |

## Facebook

### Nguồn đã kiểm tra

- [gallery-dl](https://github.com/mikf/gallery-dl): có `FacebookPhotoExtractor`, `FacebookSetExtractor`, `FacebookVideoExtractor`, `FacebookAlbumsExtractor`, `FacebookPhotosExtractor`, `FacebookAvatarExtractor`, `FacebookUserExtractor`.
  - Hỗ trợ ảnh profile, photos, album/set và video URL.
  - Video có thể tải URL video/audio riêng hoặc ủy quyền sang yt-dlp (`ytdl:`) để ghép chất lượng.
  - Album extractor vẫn ghi chú TODO dùng `/graphql`, nên không nên xem là bảo đảm tải được toàn bộ album hiện nay.
  - Cookie domain là `.facebook.com`; một số profile cần cookie đăng nhập.
- [facebook-scraper](https://github.com/kevinzg/facebook-scraper): `get_posts()` trả text, ảnh, video URL và metadata; nhận CookieJar/dict hoặc cookie trình duyệt. Repo không được cập nhật thường xuyên (commit gần nhất trong lần kiểm tra: 2024-06-22), nên chỉ nên dùng làm adapter thử nghiệm.
- [yt-dlp Facebook extractor](https://github.com/yt-dlp/yt-dlp/tree/master/yt_dlp/extractor): phù hợp cho video/reel URL riêng. Không phải bộ quét profile/album tổng quát.
- [Facebook Pages API](https://developers.facebook.com/documentation/pages-api/overview): access token, thường là Page access token lấy qua `/me/accounts`; phù hợp Page mà app user quản lý. Không phải quyền đọc tùy ý mọi profile/group.

### Đánh giá

- Video bài viết/reel riêng: yt-dlp hoặc URL CDN lấy từ Chrome có thể đủ.
- Ảnh đơn và album/carousel: cần gallery-dl hoặc parser HTML/GraphQL; yt-dlp không phải lựa chọn chính.
- Profile/group feed bất kỳ: crawler Chrome hiện tại vẫn là đường bao phủ rộng nhất, nhưng dễ thay đổi DOM và phụ thuộc trạng thái đăng nhập.
- Chất lượng media và trường metadata không đồng nhất giữa bài public, Page, group và nội dung có hạn chế quyền.

## Instagram

### Nguồn đã kiểm tra

- [Instaloader](https://github.com/instaloader/instaloader): tải photos/videos, caption, metadata; hỗ trợ profile, stories, highlights, tagged posts, reels và IGTV. Có `--fast-update`/stamp để tránh tải lại. Session cookie được lưu thành file, vì vậy chạy HTTP không cần mở Chrome sau khi session đã được tạo.
- [gallery-dl Instagram extractor](https://github.com/mikf/gallery-dl/blob/master/gallery_dl/extractor/instagram.py): hỗ trợ profile, posts, reels, stories, highlights, tagged/saved và carousel; đọc `video_versions` và `image_versions2`. Dùng cookie `sessionid`; tài liệu extractor ghi rõ password login không còn là đường đáng tin cậy, nên dùng browser cookie/session.
- [instagrapi](https://github.com/subzeroid/instagrapi): private mobile API + public web fallback; có photos, videos, albums, reels, stories, `user_medias`, session settings và `login_by_sessionid`. License hiện là MIT. Đổi lại, device state/challenge/rate-limit phức tạp hơn và browser `sessionid` không phải lúc nào tương thích với mobile API.
- [Instagram API](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login): lấy/quản lý media của tài khoản Professional; Business Discovery đọc metadata/media cơ bản của Business/Creator khác. API chính thức không truy cập Instagram consumer account. `media_url` có thể bị bỏ với video có audio bản quyền hoặc reel tắt download.

### Đánh giá

- Nếu mục tiêu là profile công khai bất kỳ, ảnh + video + carousel + caption: Instaloader hoặc gallery-dl là ứng viên tốt hơn yt-dlp.
- Nếu cần profile private mà tài khoản đã được cấp quyền: session cookie hợp lệ là bắt buộc; không có cơ chế vượt quyền.
- Nếu tài khoản là Business/Creator do mình quản lý: API chính thức ổn định hơn scraper, nhưng vẫn phải xử lý token, quyền và giới hạn `media_url`.
- Crawler hiện tại đã có post/reel/story core nhưng vẫn mở Chrome để quét link và lấy DOM/structured data; chưa dùng Instaloader/gallery-dl.

## Threads

### API chính thức hiện tại

- [Retrieve and discover posts](https://developers.facebook.com/documentation/threads/retrieve-and-discover-posts/retrieve-posts) có:
  - `/me/threads` cho bài của app-scoped user.
  - `/profile_posts?username=...` cho profile công khai, cần `threads_basic` + `threads_profile_discovery`.
  - `/media-id` cho một media object.
  - Trường `media_type`: `TEXT_POST`, `IMAGE`, `VIDEO`, `CAROUSEL_ALBUM`, `AUDIO`, `REPOST_FACADE`.
  - `media_url`, `thumbnail_url`, `children` cho carousel, `text`, `timestamp`, `username`, `permalink`, `alt_text`, `topic_tag` và các trường liên quan.
- [Threads profiles](https://developers.facebook.com/documentation/threads/threads-profiles) có `/profile_lookup?username=...`; chỉ profile public có ít nhất 100 followers. Standard access ban đầu chỉ cho một số tài khoản Meta chính thức; muốn dùng rộng hơn cần quyền/approval tương ứng.
- [Keyword and topic tag search](https://developers.facebook.com/documentation/threads/keyword-search) tìm post công khai theo text, `IMAGE` hoặc `VIDEO`; giới hạn tài liệu hiện tại là tối đa 2.200 truy vấn/người trong rolling 24 giờ.
- Quyền là Threads access token, không phải cookie Chrome. Advanced access chưa được duyệt chỉ đọc được tester/đối tượng được phép.

### Thư viện bên thứ ba

- Hai repo `Danie1/threads-api` và `junhoyeo/threads-api` đều đã archived từ 2023.
- gallery-dl hiện không có extractor `threads.py` trong cây mã đã kiểm tra; các dòng “Threads” trong bảng hỗ trợ chủ yếu là forum threads, không phải mạng Threads của Meta.
- Vì vậy Threads nên ưu tiên API chính thức. Chrome crawler hiện tại chỉ là fallback để quét link và đọc structured data; code đã có xử lý `carousel_media`, `video_versions`, `image_versions2` và nhiều media trong một post.

## Cookie, Chrome và token

- Không cần giữ Chrome mở nếu đã chuyển cookie/session sang HTTP client hoặc session file. Chrome chỉ cần cho lần đăng nhập, nhập cookie, xử lý checkpoint/challenge hoặc fallback khi DOM/API thay đổi.
- Cookie Facebook/Instagram/Threads không thay thế access token của Meta API. Token API cũng không tự mở quyền đọc consumer profile/private content.
- Không ghi cookie, session file, access token hoặc URL CDN có chữ ký vào log, fixture hay Project OS.

## Đối chiếu với FeedControl hiện tại

- `app/feedcrawler-runner/feedcrawler/platforms/facebook.py`: Chrome/CDP scroll profile/group, lấy link post/video/reel/story; post extractor đọc text và media DOM; download HTTP rồi fallback qua browser data URL. Chưa có manifest album/chất lượng tương đương gallery-dl.
- `app/feedcrawler-runner/feedcrawler/platforms/instagram.py`: Chrome/CDP quét `/p/`, `/tv/`, `/reel/`, stories; post/story core xử lý media. Chưa dùng Instaloader/gallery-dl.
- `app/feedcrawler-runner/feedcrawler/platforms/threads.py`: Chrome/CDP quét link; structured data đã cố lấy carousel, video/image versions và chọn media lớn nhất. Chưa có API token adapter.
- Cả ba nền tảng vẫn inactive trong allowlist. Nghiên cứu này chưa thay đổi luồng chạy.

## Khuyến nghị nếu triển khai sau

1. Instagram: thử Instaloader hoặc gallery-dl cho profile/post media; giữ Chrome làm login/challenge fallback.
2. Facebook: dùng yt-dlp cho video URL riêng; dùng gallery-dl cho photo/album URL; giữ Chrome discovery cho feed/group.
3. Threads: xây adapter API chính thức với token, pagination, `children` và rate-limit; giữ crawler Chrome làm fallback link đơn.
4. Trước khi bật: benchmark riêng ảnh đơn, carousel 3+ ảnh, video, bài text, profile public/private và bài có lỗi quyền; kiểm tra checksum, kích thước ảnh, duration video, caption/metadata và retry.

## Repository and documentation references

- [Instaloader](https://github.com/instaloader/instaloader)
- [gallery-dl](https://github.com/mikf/gallery-dl)
- [instagrapi](https://github.com/subzeroid/instagrapi)
- [facebook-scraper](https://github.com/kevinzg/facebook-scraper)
- [yt-dlp](https://github.com/yt-dlp/yt-dlp)
- [Instagram Platform](https://developers.facebook.com/docs/instagram-platform/)
- [Pages API overview](https://developers.facebook.com/documentation/pages-api/overview)
- [Threads documentation](https://developers.facebook.com/documentation/threads/)
