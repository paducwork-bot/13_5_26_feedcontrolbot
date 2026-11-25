# Đánh giá lại 5 kênh TikTok

Ngày quan sát: 24/11/2026. Lần này lấy tối đa 20 bài/kênh, đọc timestamp của
từng bài rồi chọn 5 bài mới nhất. Các số view, tim, share bên dưới là median
của 5 bài mới nhất đã chọn, không phải trung bình toàn bộ lịch sử.

## Quy trình chuẩn

1. Lấy `account_id`, bio, follower, tổng tim và số bài công khai.
2. Lấy tối đa 20 bài trả về, không tin thứ tự API.
3. Đọc chi tiết từng bài, loại trùng, sắp xếp theo `published_at`, chọn 5 bài mới nhất.
4. Tính median `views`, `likes`, `shares`, cùng tỷ lệ tim/view và share/view.
5. Chấm `content_consistency` từ 0–100 dựa trên chủ đề lặp lại trong 5 bài:
   - 80–100: chủ đề chính lặp lại rõ.
   - 50–79: có chủ đề chính nhưng có nhánh cá nhân/phụ đáng kể.
   - 0–49: nội dung lộn xộn, chưa đủ căn cứ cho topic hẹp.
6. Gắn tối đa 3 topic và 2 ngôn ngữ. `pending_review` vẫn là trạng thái hợp lệ.
7. Hoạt động và chất lượng tách riêng: bài mới chứng minh hoạt động, không tự chứng minh nội dung tốt.

## Kết quả

| Account | Followers | Total likes | Latest post | Median views | Median likes | Median shares | Consistency | Proposed topics |
|---|---:|---:|---|---:|---:|---:|---:|---|
| `_thaiian` | 13,147 | 302,811 | 24/11/2026 | 2,923 | 192 | 16 | 25/100 | Personal mixed content |
| `youngpdaaa_1412` | 130,614 | 18,856,811 | 23/11/2026 | 165,000 | 27,300 | 4,157 | 85/100 | Motivation and everyday life |
| `ai.so.easy` | 42,368 | 217,339 | 20/11/2026 | 1,376 | 34 | 6 | 80/100 | AI tools; AI tutorials |
| `themandarinpath` | 36,067 | 1,665,841 | 09/11/2026 | 28,700 | 1,402 | 74 | 60/100 | Personal daily life |
| `phamtuankiet2511` | 1,178 | 14,620 | 16/09/2026 | 19,000 | 1,941 | 152 | 95/100 | English learning; Exam preparation |

## Kết luận từng kênh

### `_thaiian`

Gắn `personal-mixed-content`. Không gắn topic hẹp. Caption, hashtag và format
thay đổi; có tín hiệu cá nhân, ảnh, outfit và trend nhưng không có chủ đề lặp
đủ mạnh. Đây là kênh hoạt động gần đây, nhưng consistency thấp.

### `youngpdaaa_1412`

Giữ `lifestyle-motivation`. Nội dung mới nhất lặp rõ về nỗ lực, trưởng thành và
cuộc sống. Không thêm `relationship-love` chỉ từ một bài.

### `ai.so.easy`

Giữ `technology-ai-tools` và `technology-ai-tutorials`. Bio và bài mới đều
liên quan công cụ AI, prompt và hướng dẫn thực hành. Một bài về TikTok Shop
không đủ để thêm commerce.

### `themandarinpath`

Sửa thành `language = zh`, topic `personal-daily-life`. Kênh dùng tiếng Trung
trong nội dung nhưng không phải kênh dạy tiếng Trung. Các bài về đời sống tại
Trung Quốc, câu chữ cá nhân, địa điểm và văn hóa khiến consistency ở mức trung
bình; không gắn `education-chinese-learning`.

### `phamtuankiet2511`

Giữ `vi,en`, `education-english-learning` và `education-exam-preparation`.
Toàn bộ 5 bài hiện có đều xoay quanh IELTS Writing. Kênh có consistency cao
nhưng bài mới nhất cách 69 ngày, nên chuyển sang `needs_activity_review`, chưa
archive.

## Dữ liệu

Dataset chuẩn hóa bằng English nằm tại
`data/20261124-tiktok-evaluation/evaluation.json`. Caption, hashtag, bio và tên
hiển thị được giữ nguyên ngôn ngữ gốc để làm bằng chứng; các field đánh giá,
trạng thái và topic ID dùng English/stable IDs.
