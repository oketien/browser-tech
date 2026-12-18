# Camoucat Manager: danh sách đầy đủ việc phải làm

Mục tiêu: ứng dụng desktop quản lý profile anti-detect, chạy trên Linux, Windows và macOS, viết mới hoàn toàn (không lấy code Donut). Mỗi profile chọn một trong hai nhân:
- Camouwolf (nhân Chromium, repo CamouBrowser/camouwolf): làm trước
- Camoucat (nhân Firefox, repo daijro/camoucat): làm sau

Cả hai dùng chung thư viện điều khiển camoucore. Bộ tính năng đối chiếu theo từng module của Donut Browser.

Ký hiệu:
- (S) cần tự dựng máy chủ riêng
- (F) với Camouwolf làm giống Donut được; với Camoucat phải làm lại theo cách của Firefox

---

## A. Nền tảng ứng dụng (xong bản đầu 17/12/2026)

Đã làm đủ 13 mục. Còn chờ: kiểm tra thật trên Windows và macOS (nhóm L), máy chủ cập nhật và khóa ký (khi phát hành).

1. Khung ứng dụng desktop đa nền tảng (Tauri: lõi Rust, giao diện React)
2. Cửa sổ chính: thanh điều hướng bên trái, kéo và đổi kích thước cửa sổ, viền cửa sổ tùy biến
3. Biểu tượng ở khay hệ thống: mở nhanh profile, xem profile đang chạy, thoát
4. Tự khởi động cùng máy (tùy chọn)
5. Thư mục dữ liệu riêng cho từng hệ điều hành, phiên bản cầm tay (portable) chạy từ USB
6. Tự cập nhật ứng dụng, thông báo "có gì mới"
7. Đa ngôn ngữ (tiếng Việt, tiếng Anh, có thể thêm ngôn ngữ khác)
8. Giao diện sáng và tối, chọn màu chủ đạo, âm thanh thông báo
9. Bảng lệnh nhanh (Ctrl+K), trang phím tắt, tùy chỉnh phím tắt
10. Hướng dẫn lần đầu dùng, mẹo sử dụng
11. Trang cài đặt chung, tự lưu
12. Xem log, chẩn đoán lỗi, xuất báo cáo lỗi
13. Đặt làm trình duyệt mặc định: link mở từ ứng dụng khác thì hỏi mở bằng profile nào

## B. Quản lý trình duyệt Camouwolf và Camoucat (xong bản đầu 17/12/2026, trừ 18b)

Đã làm 14 đến 18. Phần "chọn nhân và phiên bản cho từng profile" của mục 15 và mục 18b cần có profile, làm cùng nhóm C. Bộ máy chạy bằng chương trình phụ Node.js (`engine/`) dùng camoucore 0.8.3. Còn chờ: đóng gói Node.js kèm ứng dụng (nhóm L).

14. Tự tải bản Camouwolf hoặc Camoucat đúng hệ điều hành và kiến trúc máy, kiểm tra checksum
15. Quản lý nhiều phiên bản của cả hai nhân, chọn nhân và phiên bản cho từng profile
16. Tự kiểm tra và cập nhật cả hai nhân, tải lại khi file bị hỏng
17. Tải và cập nhật cơ sở dữ liệu GeoIP (đổi IP ra giờ, ngôn ngữ, vị trí)
18. Tắt sẵn telemetry của camoucore (CAMOUWOLF_TELEMETRY=0, CAMOUCAT_TELEMETRY=0), có tùy chọn bật lại
18b. Chuyển profile giữa hai nhân (giữ cookie và bookmark, tạo lại vân tay phù hợp)

## C. Profile: tạo và quản lý
19. Tạo profile: chọn nhân (Camouwolf hoặc Camoucat), tên, hệ điều hành giả lập, vân tay, proxy, ngôn ngữ, giờ, vị trí, trang khởi động
20. Tạo hàng loạt (N profile cùng lúc, tự sinh tên và vân tay)
21. Sửa, nhân bản, đổi tên, xóa, thùng rác và khôi phục, xóa vĩnh viễn
22. Mẫu profile (template): lưu cấu hình để tạo nhanh lần sau
23. Sửa hàng loạt: đổi proxy, nhóm, thẻ, cài đặt cho nhiều profile cùng lúc
24. Nhóm profile: tạo, sửa, xóa, kéo thả, di chuyển profile giữa các nhóm
25. Thẻ (tag), trạng thái tùy chỉnh (màu, tên), ghi chú (soạn thảo định dạng)
26. Bảng danh sách profile: sắp xếp, lọc, tìm kiếm, ẩn hiện cột, kéo đổi thứ tự, chọn nhiều, menu chuột phải
27. Ảnh xem trước (chụp màn hình gần nhất của mỗi profile)
28. Lịch sử hoạt động của profile: lần mở, thời gian chạy
29. Mật khẩu khóa profile, mã hóa dữ liệu profile trên ổ đĩa
30. Mã 2FA (TOTP) lưu theo profile
31. Profile tạm (dữ liệu nằm trên RAM, đóng là mất), tự xóa dữ liệu khi đóng (tùy chọn từng loại)
32. Bookmark dùng chung theo nhóm
33. Xuất và nhập profile (đóng gói thành file để chuyển máy), sao lưu và khôi phục
34. Nhập profile từ Firefox, Chrome và các công cụ antidetect khác, kèm cookie và bookmark (F: dữ liệu Chrome phải giải mã rồi chuyển sang định dạng Firefox)

## D. Vân tay (fingerprint)
35. Form cấu hình vân tay đầy đủ: hệ điều hành, màn hình, cửa sổ, CPU, WebGL, WebGPU, font, giọng đọc, thiết bị âm thanh và camera, canvas noise, Client Hints (riêng Camouwolf), pin, bố cục bàn phím
36. Chọn vân tay sinh ngẫu nhiên hoặc bộ vân tay thiết bị thật có sẵn
37. Giữ cố định vân tay của mỗi profile qua các lần mở
38. Kiểm tra vân tay có nhất quán không (hệ điều hành, giờ, ngôn ngữ, IP khớp nhau), cảnh báo trước khi mở
39. Tạo lại vân tay, khóa từng thông số không cho đổi
40. Chặn WebRTC, chặn ảnh, chặn WebGL, chế độ dùng thông tin máy thật (passthrough)

## E. Mở, chạy và điều khiển trình duyệt
41. Mở, đóng, buộc dừng profile, mở nhiều profile cùng lúc, mở hàng loạt
42. Kiểm tra trước khi mở: proxy sống, vân tay hợp lệ, đủ dung lượng
43. Theo dõi trạng thái đang chạy, khôi phục khi trình duyệt bị treo hoặc crash
44. Mở link vào profile đang chạy (tab mới)
45. Xem danh sách tab đang mở của từng profile
46. Sắp xếp cửa sổ (xếp lưới nhiều profile trên màn hình)
47. Đồng bộ thao tác: thao tác trên một profile, các profile khác làm theo (F)
48. Xem trực tiếp màn hình profile ngay trong ứng dụng (F)
49. Giả lập gõ phím và di chuột giống người
50. Ghi lại các request mạng của profile, thống kê băng thông theo profile (biểu đồ)
51. Cài đặt tải file: hỏi nơi lưu, thư mục riêng theo profile
52. Chặn quảng cáo và tracker theo DNS, DNS riêng cho từng profile (DoH)

## F. Proxy, VPN và mạng
53. Kho proxy: thêm, sửa, xóa, nhóm proxy
54. Nhập proxy hàng loạt (nhiều định dạng: host:port:user:pass, URL...), xuất proxy
55. Kiểm tra proxy: sống hay chết, IP ra, quốc gia, độ trễ, loại IP
56. Gán proxy cho profile, chia proxy tự động cho nhiều profile
57. Xoay proxy (đổi IP theo thời gian hoặc theo link đổi IP của nhà cung cấp)
58. Hỗ trợ HTTP, HTTPS, SOCKS4, SOCKS5 có mật khẩu
59. Hỗ trợ V2Ray, Xray (VMess, VLESS, Trojan, Shadowsocks), nhập bằng link
60. VPN WireGuard và AmneziaWG theo từng profile, kiểm tra VPN
61. Proxy trung gian chạy trên máy: mỗi profile một cổng, đếm lưu lượng, cho phép proxy UDP (HTTP/3, WebRTC)
61b. Tin chứng chỉ CA riêng của proxy theo từng profile
62. Danh sách tên miền đi thẳng không qua proxy
63. Lấy giờ, ngôn ngữ, vị trí theo IP proxy khi mở

## G. Cookie và dữ liệu trang web
64. Xem, sửa, xóa cookie từng profile
65. Nhập cookie (JSON, Netscape, dán trực tiếp), xuất cookie
66. Sao chép cookie từ profile này sang profile khác
67. Kiểm tra cookie còn hạn hay đã hết hạn
68. Bot nuôi cookie: tự lướt web theo lịch để profile có lịch sử tự nhiên
69. Xem và sửa localStorage, IndexedDB của từng trang

## H. Extension
70. Kho extension: Chrome Web Store và file .crx cho Camouwolf; addons.mozilla.org và file .xpi cho Camoucat
71. Gán extension cho profile hoặc nhóm
72. Tự cập nhật extension
73. Phát hiện extension VPN hoặc proxy có thể làm lộ IP

## I. Tự động hóa và API
74. API cục bộ (REST): tạo, sửa, mở, đóng profile, lấy địa chỉ điều khiển
75. Kết nối Playwright và Puppeteer vào profile đang chạy (CDP cho Camouwolf; giao thức Juggler hoặc WebDriver BiDi cho Camoucat)
76. Ví dụ code (Python, Node.js) hiện ngay trong ứng dụng
77. SDK Python và Node.js
78. Ghi lại thao tác thành kịch bản (recipe), chạy lại kịch bản
79. Lập lịch chạy kịch bản
80. Máy chủ MCP: cho AI agent (Claude và các agent khác) điều khiển profile
81. AI agent tích hợp sẵn: chat ra lệnh, chạy tác vụ, lưu kết quả thành bảng, lập lịch, báo về Slack hoặc webhook

## J. Đồng bộ và làm việc nhóm (S)
82. Máy chủ đồng bộ tự dựng: đồng bộ profile, proxy, nhóm, cài đặt giữa nhiều máy
83. Mã hóa đầu cuối dữ liệu đồng bộ
84. Giải quyết xung đột, điểm khôi phục, theo dõi tình trạng đồng bộ
85. Tài khoản, đăng nhập (kèm đăng nhập bằng mã thiết bị)
86. Nhóm làm việc: thành viên, vai trò và quyền, khóa profile khi người khác đang dùng
87. Nhật ký hoạt động của nhóm, thống kê sử dụng
88. Chia sẻ phiên đang mở cho người khác điều khiển từ xa

## K. Bảo mật
89. Lưu mật khẩu và khóa bí mật vào két mã hóa
90. Ẩn mật khẩu và token trong log
91. Quyền truy cập file an toàn

## L. Đóng gói, kiểm thử, phát hành
92. Kiểm thử tự động cho lõi (unit test) và giao diện (e2e test)
93. Đóng gói Linux: AppImage, .deb, .rpm
94. Đóng gói Windows: bản cài đặt .exe hoặc .msi, ký số (cần mua chứng chỉ)
95. Đóng gói macOS: .dmg, ký số và notarize (cần tài khoản Apple Developer, cần máy Mac để test)
96. CI build tự động cả 3 hệ điều hành (GitHub Actions)
97. Tài liệu hướng dẫn sử dụng

---

Không đưa vào kế hoạch, vì chỉ có trong Donut và không liên quan đến Camoucat:
- Các phần riêng của Wayfern: điều khoản Wayfern, persona Wayfern
- Bản quyền thương mại, dùng thử và thanh toán của Donut
- Các dịch vụ đám mây của Donut (trong J sẽ thay bằng máy chủ tự dựng)
