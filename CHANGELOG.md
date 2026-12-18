# Nhật ký thay đổi

## 0.1.0

- Trang Profile: bảng danh sách cuộn mượt với hàng nghìn profile, sắp xếp, lọc (nhân, hệ điều hành, trạng thái, thẻ, có proxy hay không, có mật khẩu hay không), tìm kiếm không cần gõ dấu, ẩn hiện và kéo đổi thứ tự cột, chọn nhiều bằng Shift và Ctrl, phím tắt, menu chuột phải.
- Tạo profile với vân tay thật cho Camouwolf hoặc Camoucat: hệ điều hành giả lập, giới hạn màn hình, hãng CPU, proxy (dán nhanh nhiều dạng), ngôn ngữ, múi giờ, vị trí, trang khởi động, ghi chú định dạng.
- Tạo hàng loạt đến 500 profile một lần với mẫu tên ({name}, {n}, {0n}, {date}), xem tiến độ và hủy được.
- Mẫu profile, sửa hàng loạt (mỗi profile một proxy từ danh sách), nhân bản (có thể chép cả dữ liệu, mỗi bản một vân tay mới), đổi nhân, tạo lại vân tay.
- Nhóm (màu, kéo đổi thứ tự, bookmark dùng chung), trạng thái và thẻ tùy chỉnh, ghim profile lên đầu.
- Thùng rác có hoàn tác, tự xóa vĩnh viễn sau số ngày chọn trong Cài đặt.
- Khóa profile bằng mật khẩu, mã hóa proxy, ghi chú, mã 2FA và (tùy chọn) toàn bộ dữ liệu trình duyệt.
- Mã 2FA (TOTP) theo profile, nhận cả link otpauth://.
- Bảng chi tiết: tổng quan, vân tay, mã 2FA, ghi chú tự lưu, dung lượng và xóa dữ liệu theo loại, lịch sử hoạt động.
- Xuất và nhập profile bằng file .camou (có thể đặt mật khẩu), sao lưu và khôi phục toàn bộ trong Cài đặt.
- Mở và đóng profile, buộc dừng, mở hàng loạt có giới hạn số mở cùng lúc, đóng tất cả. Đóng ứng dụng thì trình duyệt được đóng và dữ liệu mã hóa lại trước khi thoát.
- Kiểm tra trước khi mở: bản trình duyệt, vân tay, dung lượng ổ đĩa, proxy còn sống, cơ sở dữ liệu GeoIP.
- Theo dõi trạng thái đang chạy, báo khi trình duyệt crash hoặc treo (có nút buộc dừng).
- Xem và đóng tab đang mở, mở link vào profile đang chạy, xếp cửa sổ thành lưới (Camouwolf).
- Lưu lượng mạng theo từng tên miền trong lúc chạy, cộng dồn tổng lưu lượng của profile.
- Ảnh xem trước cập nhật trong lúc chạy và khi đóng.
- Vân tay: sửa từng thông số theo bản trình duyệt đã cài, bộ vân tay máy thật (Camoucat), giữ một số nhóm thông số khi tạo lại, chọn số nhân CPU (Camouwolf), kiểm tra nhất quán với IP của proxy.
- Riêng tư: chặn WebRTC, ảnh, WebGL, nhiễu canvas, chặn quảng cáo bằng uBlock Origin, DNS qua HTTPS riêng từng profile, hỏi nơi lưu khi tải file, chế độ dùng thông tin máy thật.
- Trang Trình duyệt: tải Camouwolf (Chromium) và Camoucat (Firefox) đúng hệ điều hành và kiến trúc máy, đối chiếu SHA-256, xem tiến độ, hủy giữa chừng.
- Cài nhiều phiên bản cùng lúc, chọn phiên bản mặc định cho hồ sơ mới, chọn nhân mặc định.
- Kiểm tra tệp của bản đã cài, sửa bằng cách tải lại, gỡ bản không dùng.
- Tự kiểm tra bản mới, tùy chọn tự tải và gỡ bản cũ.
- Cơ sở dữ liệu GeoIP: tải, tự cập nhật, tra cứu IP ra múi giờ, ngôn ngữ và vị trí.
- Telemetry của camoucore tắt sẵn, bật lại được trong Cài đặt.
- Khung ứng dụng desktop cho Linux, Windows và macOS (Tauri).
- Cửa sổ tự vẽ: kéo, đổi kích thước, nhớ vị trí và kích thước.
- Biểu tượng ở khay hệ thống, chạy ngầm khi đóng cửa sổ, tự khởi động cùng máy.
- Chế độ cầm tay: đặt file `portable` cạnh file chạy để dữ liệu nằm cạnh ứng dụng.
- Giao diện tiếng Việt và tiếng Anh, chế độ sáng và tối, chọn màu chủ đạo, đổi cỡ giao diện.
- Âm thanh thông báo.
- Bảng lệnh nhanh và phím tắt tùy chỉnh được.
- Hướng dẫn lần đầu dùng và mẹo sử dụng.
- Trang cài đặt tự lưu.
- Nhật ký (có ẩn mật khẩu và token), xem trực tiếp, chẩn đoán hệ thống, xuất báo cáo lỗi.
- Đặt làm trình duyệt mặc định để chọn profile khi mở link.
- Tự cập nhật ứng dụng khi có máy chủ cập nhật.
