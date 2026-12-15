# Đề xuất AI đánh giá gợi ý video Rub

**Proposed · 14/12/2026 · Chưa bật AI, lịch chạy hoặc quyền thay đổi cấu hình.**

## Quyết định đề xuất

Giữ `rub-reco-v3.2` làm mốc cố định cho môi trường phát triển. Bước đầu chỉ dùng thống kê có thể tính lại bằng mã. Chỉ thử AI khi có câu hỏi cụ thể cần giải thích và dữ liệu đủ tốt. AI có thể soạn giả thuyết, dẫn chứng và phép thử. Người phụ trách sản phẩm quyết định có thử hay không.

Bài học áp dụng từ thiết kế Kaizen của SoftwareFactory là tách bên đề xuất, bên kiểm chứng và bên có quyền thực thi. Không giao cho cùng tác nhân quyền chọn chỉ số, sửa bộ kiểm thử, chấm kết quả và đưa thay đổi vào sử dụng. Biểu quyết của nhiều mô hình cũng không chứng minh được người học tiến bộ.

## Dữ liệu sẵn có và khoảng trống

- [Bản v3.2](../active/adaptive-language-feed-v3.md) ghi ngữ cảnh của thẻ đã hiện, gắn lần ghi nhận xem đầu tiên, phân biệt mức chú ý và độ phủ nội dung. Dashboard hiển thị tối đa 200 thẻ gần nhất mỗi hồ sơ và 30 phản hồi Cloze riêng. Các cửa sổ này phục vụ kiểm tra nhanh.
- Một thẻ có thể trải qua nhiều lần ẩn tab, quay lại hoặc xem tiếp. Chỉ số lần đầu không đại diện toàn bộ quá trình. Thẻ thiếu dữ liệu xem có thể do lướt rất nhanh, mất mạng hoặc đóng tab. Giữ trạng thái chưa biết, không suy thành thích hay ghét.
- Lượt học cũ thiếu mã quyết định. Không gán ngược pha, trọng số, hay nhãn mới cho lịch sử. Tách phiên bản công thức, phiên bản giao diện, thiết bị và thời điểm thay đổi nguồn video.
- Trước khi so sánh cần bổ sung số lần phát thành công, thời gian tới khung hình đầu, thời gian đệm, lý do kết thúc, tỷ lệ mất liên kết, số ứng viên hợp lệ từng nhóm và lịch sử phân nhóm thử nghiệm. Tách ảnh cuộn khỏi video. Cố định định nghĩa trước khi đọc kết quả.
- Chưa có bằng chứng ghi nhớ sau 1, 3, 7 ngày. Muốn đo cần liên kết lần ôn hợp lệ với từ đã học, có sự đồng ý phù hợp, tách từ đã biết và công bố tỷ lệ có cơ hội ôn. Câu trả lời ngay sau video chỉ cho thấy kết quả tức thời.

## Thước đo quyết định

| Câu hỏi | Cách đo đề xuất | Sai lệch cần tránh |
|---|---|---|
| Feed có đúng nhịp? | So sánh loại vị trí thực sự hiện với kế hoạch theo pha, chế độ, bộ lọc và nguồn cung | Vị trí khám phá không bảo đảm tác giả thực sự mới. Đo thêm chủ đề và tác giả chưa từng xem |
| Video có phù hợp? | Lướt nhanh trên lượt có dữ liệu xem, tỷ lệ thiếu trên tổng thẻ, xem trọn theo nhóm thời lượng | Tách lỗi phát và hành động quay ngược. Tỷ lệ tổng có thể tăng chỉ vì video ngắn hơn |
| Chuyển chế độ có hữu ích? | Trong ba thẻ sau chuyển tự động, theo dõi lướt nhanh, quay lại chế độ cũ và thoát. So với phiên tương đồng | Đếm cả phiên kết thúc sớm. Tách yêu cầu thủ công, không coi đổi tay là thất bại |
| Việc học có tiến triển? | Tỷ lệ phiên có hành động học chủ động, mức tham gia Cloze và nhớ lại trễ trong số lượt đủ điều kiện | Tua lại có thể do khó hiểu. Không thưởng việc buộc người dùng làm bài |
| Người dùng có muốn quay lại? | Tỷ lệ người quay lại ngày kế tiếp và sau 7 ngày khi đủ thời gian quan sát | Dùng cùng múi giờ, loại tài khoản thử, báo số người và số phiên |
| Chi phí có tăng? | p95 xếp hạng, p95 tới khung hình đầu, lỗi phát, dung lượng, thời gian và chi phí phân tích | Đo riêng máy chủ và trình phát. AI luôn nằm ngoài đường phát video |

Chọn trước **một chỉ số chính cho mỗi phép thử** và ngưỡng tác hại cho các chỉ số còn lại. Không tối đa hóa số phút xem, thời gian ở Focus hay tần suất làm bài. Một cải thiện về lượt xem không bù được việc giảm chất lượng học hoặc tăng lỗi phát.

## Phân quyền và luồng dữ liệu đề xuất

1. **Bộ tính số liệu cục bộ** dùng truy vấn cố định, chỉ đọc. Kiểm tra phiên bản, dữ liệu trùng, thiếu, lệch đồng hồ và mẫu nhỏ. Xuất bảng tổng hợp có mã số liệu, cỡ mẫu, khoảng thời gian, mẫu số và mã băm. Không mở quyền SQL cho mô hình.
2. **Bộ lọc riêng tư** loại tên người dùng, mã phiên, mã video, tiêu đề, bình luận, phụ đề, từ đã tra, ngày sinh, giới tính, thông tin đăng nhập và văn bản tự do. Gộp nhóm hiếm. Khi chỉ có một vài người, giữ dữ liệu tại máy và dùng thống kê thuần. Không gửi tới nhà cung cấp ngoài.
3. **AI phân tích cách ly** chỉ đọc bảng đã lọc. Không có mạng, shell, công cụ sửa tệp, quyền ghi DB, Git, API nội bộ, lịch chạy, Telegram hoặc quyền gọi thêm tác nhân. Dữ liệu đầu vào không được làm chỉ thị thực thi.
4. **Bộ xác thực độc lập** chỉ nhận JSON theo mẫu đóng. Trường cho phép gồm mã giả thuyết, phiên bản mốc, mã số liệu, một tham số có trong danh sách, mức thay đổi, tác hại dự kiến, cách bác bỏ và ngày hết hạn. Từ chối trường lạ, mã lệnh, số liệu không khớp, đề xuất trùng, dữ liệu cũ hoặc thiếu bằng chứng. Tính lại mọi con số bằng mã.
5. **Người duyệt** xem cả dữ liệu ủng hộ và phản chứng. Phê duyệt gắn với đúng mã băm của mốc, dữ liệu, thay đổi và bộ kiểm thử. Đổi bất kỳ thành phần nào thì duyệt lại. Không có phản hồi nghĩa là giữ nguyên.
6. **Bộ chạy thử riêng** chỉ đọc cấu hình đánh phiên bản đã duyệt. Quyền dừng và quay về bản ổn định thuộc bộ giám sát độc lập và người vận hành. Không tự sửa mã, hợp nhất nhánh, khởi động lại dịch vụ hoặc tự phê duyệt.

## Các bước thử nghiệm và điều kiện dừng

Các mốc dưới đây là giới hạn đề xuất cho thử nghiệm phát triển. Cần hiệu chỉnh bằng dữ liệu mốc trước khi kích hoạt.

| Bước | Việc được phép | Điều kiện đi tiếp |
|---|---|---|
| 0. Đo mốc | Thống kê cục bộ trong ít nhất hai chu kỳ tuần, đối chiếu thủ công các phiên đã biết | Số liệu khớp sự kiện gốc, giải thích được thiếu hụt. Thiếu mẫu thì kéo dài thời gian |
| 1. Quan sát | Tối đa một báo cáo mỗi tuần, một đề xuất, có lựa chọn giữ nguyên | Báo cáo tái lập được. Mô hình vượt hạn mức hoặc trả sai định dạng thì bỏ báo cáo |
| 2. Chạy song song | Tính thứ tự thử riêng trên cùng ứng viên và trạng thái trước quyết định, không ghi gu hoặc tạo bài học | Kiểm tra độ đa dạng, độ khó, độ trễ, hành vi khi thiếu nguồn. Chạy lại dữ liệu cũ không chứng minh video chưa hiển thị sẽ tốt hơn |
| 3. Thử có duyệt | Bắt đầu với hồ sơ phát triển tự nguyện, chỉ một thay đổi đang hoạt động | Chỉ mở rộng khi đủ số đơn vị độc lập, chỉ số chính đạt mức đã đăng ký và không vi phạm giới hạn |
| 4. Kết luận | Giữ, bác bỏ hoặc đề nghị thử thêm. Phát hành là một quyết định duyệt riêng | Hết hạn tự về mốc. Không kết luận có lợi khi chưa đủ lực thống kê |

**Khi ít người dùng.** Với một người, luân phiên ngẫu nhiên theo khối phiên tương đương về giờ, ngày và ngôn ngữ. Giữ nguyên biến thể suốt phiên. Tách trạng thái học thử khỏi hồ sơ chính để tránh ảnh hưởng kéo dài. Kết quả chỉ có giá trị cho cá nhân đó. Không tính 1.000 lượt vuốt của một người là 1.000 người độc lập.

**Khi đủ người dùng.** Chạy A/A trước để phát hiện lệch phân nhóm. Chia A/B ổn định theo người, lưu nhóm được cấp kể cả khi họ thoát, đối chiếu nguồn cung và thiết bị. Tính cỡ mẫu từ phương sai mốc, mức cải thiện nhỏ nhất đáng quan tâm, mức ý nghĩa 5% và lực kiểm định 80%. Báo khoảng tin cậy 95% theo cụm người hoặc khối thời gian. Chốt thời điểm đọc trước, chờ đủ cửa sổ 7 ngày. Dừng sớm vì an toàn, không chọn ngày đẹp nhất để tuyên bố thắng.

**Giới hạn thay đổi.** Chỉ thử một tham số đã cho phép, ví dụ hệ số ưu tiên độ mới trong vị trí `fresh`, tối đa ±5% tương đối so với bản ổn định. Khóa ngưỡng xem trọn, nhãn hành vi, cách tính KPI, phân quyền, quyền xóa, quy tắc Cloze, giới hạn lặp tác giả, ưu tiên thủ công và trọng số học bằng 0 trong vị trí nghỉ. Không cộng dồn nhiều bước nhỏ để lách giới hạn. Mỗi đề xuất hết hạn sau 7 ngày nếu chưa duyệt.

## Cách xử lý sự cố

| Tình huống | Phản ứng đề xuất |
|---|---|
| Dữ liệu chéo tài khoản, lộ thông tin, sai phiên bản hoặc sai mã băm | Dừng ngay, chặn xuất dữ liệu, cô lập thử nghiệm và yêu cầu kiểm tra thủ công |
| Mô hình lỗi, hết thời gian, thiếu dữ liệu, hết ngân sách hoặc nhận lại cùng yêu cầu | Giữ mốc, không tự lặp. Một khóa duy nhất theo phiên bản và cửa sổ dữ liệu ngăn chạy trùng |
| Lượt khám phá biến mất | Xác minh phase, bộ lọc, danh sách được giữ, nguồn ứng viên và lỗi hiển thị trước khi đề xuất đổi trọng số |
| Mất tín hiệu giám sát hoặc vượt ngưỡng an toàn đã duyệt | Tắt thử nghiệm, chuyển ngay về cấu hình mốc đã kiểm chứng. Ví dụ ngưỡng thử là p95 tăng trên 20% trong hai cửa sổ đủ mẫu liên tiếp |
| Khôi phục thất bại | Vô hiệu hóa mọi cấu hình thử, dùng công thức mặc định đóng gói sẵn, giữ sự kiện gốc và dừng mọi vòng tự động |

Cần diễn tập lỗi trước khi thử. Kiểm tra lặp sự kiện, đảo thứ tự mạng, đổi tài khoản, ẩn tab, khởi động lại, dữ liệu thưa, lỗi DB, thiếu video, cấu hình hỏng, câu lệnh độc hại trong nội dung và hai tác vụ chạy trùng. Sau khi dừng phải kiểm chứng phiên bản đang phục vụ, thứ tự trên tập cố định, trạng thái gu và hàng đợi Cloze. Ghi biên bản tối thiểu về người duyệt, lý do, phiên bản, thời gian và kết quả. Không hoàn tác bằng cách xóa lịch sử xem.

## Ví dụ ra quyết định

Nếu 50 thẻ liên tiếp đều là `exploit`, đối chiếu kế hoạch và thẻ đã hiện. Khi kế hoạch vẫn có `explore` mà danh sách liên tục quay về vị trí đầu, phân loại là lỗi phân phối. Bác đề xuất tăng trọng số khám phá. Dùng lại kiểm thử 50 lượt xếp lại trong `tests/reco.test.ts` để xác nhận bản sửa.

Chỉ cân nhắc **contextual bandit** khi đã có nhiều lựa chọn được duyệt, xác suất chọn từng phương án được ghi tại thời điểm quyết định và dữ liệu đủ bao phủ. Khi đó có thể đánh giá ngoại tuyến bằng trọng số nghịch đảo xác suất hoặc phương pháp doubly robust, kiểm tra cỡ mẫu hiệu dụng và phương sai. Nếu lựa chọn chưa từng có cơ hội xuất hiện thì không suy ra tác động từ lịch sử. Với quy mô cá nhân, duy trì công thức cố định cùng báo cáo thống kê là phương án ưu tiên.
