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
7. Đa ngôn ngữ (tiếng Việt, tiếng Anh; thêm 9 ngôn ngữ ở M2)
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

## C. Profile: tạo và quản lý (xong bản đầu 18/12/2026)

C1 đã làm: 19 đến 26, 29, 30, 33, cùng phần lưu trữ và cài đặt của 27, 28, 31, 32. Đã chạy thử đầu cuối trong ứng dụng trên Linux: tạo hàng loạt, sửa, đổi nhân, mật khẩu và mở khóa, mã 2FA, nhóm, nhân bản, sửa hàng loạt, thùng rác và hoàn tác, sao lưu và khôi phục có mật khẩu.

- Vân tay lấy thật từ camoucore (Camouwolf qua `wolfUtils.drawFingerprint`, Camoucat qua `generateFingerprint`), lưu nguyên bản ở `profiles/<id>/fingerprint.json`, profile.json chỉ giữ bản tóm tắt. Nhóm E sẽ truyền bản này vào lúc mở để vân tay giữ nguyên qua mọi lần mở.
- Mật khẩu: Argon2id ra khóa, XChaCha20-Poly1305 mã hóa proxy, ghi chú, mã 2FA, trang khởi động (secrets.enc). Tùy chọn mã hóa cả thư mục dữ liệu trình duyệt khi đóng (data.sealed).
- File `.camou` cho xuất, nhập, sao lưu; có thể đặt mật khẩu cho file. Khôi phục kiểu gộp (bỏ qua profile đã có) hoặc thay thế (profile cũ được chuyển sang thư mục riêng, không xóa).
- File nhạy cảm (profile, secrets, file xuất, file tạm khi mã hóa) tạo với quyền chỉ chủ máy đọc được (0600) trên Linux và macOS.

C2 đã làm cùng nhóm E (18/12/2026):
- 27: ảnh xem trước chụp lúc chạy (8 giây sau khi mở, rồi mỗi phút) và lúc đóng, bỏ qua tab trống. Đã thử trong ứng dụng.
- 28: số lần mở, lần mở cuối, tổng thời gian chạy, lưu lượng tổng; lịch sử mở, đóng, crash, buộc dừng, treo, mở lỗi. Đã thử trong ứng dụng.
- 31: profile tạm nằm trong /dev/shm (Linux) và xóa dữ liệu theo loại khi đóng đã gắn vào lúc mở và đóng. Thử lại 18/12/2026 trên cả hai nhân: thư mục tạm chỉ có lúc chạy, đóng là mất, không ghi gì vào thư mục dữ liệu thật; xóa cookie, lịch sử, bộ nhớ đệm, dữ liệu trang, phiên xong mở lại thì trang không còn thấy cookie nào. Xóa phiên của Camouwolf gồm cả `Sessions_Encrypted`; xóa lịch sử của Camoucat gồm cả các trang web đã vào trong `moz_origins` và biểu tượng của các trang đã xóa trong `favicons.sqlite` (trang có bookmark giữ lại).

C2 phần còn lại, xong 18/12/2026:
- 32: thư mục bookmark của nhóm nằm trên thanh bookmark, ghi lại mỗi lần mở (đổi tên, thêm, bớt; profile rời nhóm thì thư mục bị gỡ); bookmark riêng của người dùng giữ nguyên. Chromium: file `Default/Bookmarks` có checksum; Firefox: `places.sqlite` (tự tính `url_hash`, đã đối chiếu với Firefox thật). Profile Firefox mới được chạy ẩn một lần để có `places.sqlite`. Đã thử cả hai nhân.
- 18b: đổi nhân thì cookie và bookmark của nhân cũ được đọc ra (cookie Chromium được giải mã) và nạp vào nhân mới ở lần mở tới, qua chính trình duyệt nên mỗi nhân tự mã hóa theo cách của nó. Dữ liệu nhân cũ cất ở `data.<nhân cũ>` (hoặc `data.<nhân cũ>.sealed` nếu profile mã hóa dữ liệu). File chờ nạp `camou-import.json` nằm trong thư mục dữ liệu nên được mã hóa cùng. Đã thử Camouwolf → Camoucat → Camouwolf (đủ cookie hai chiều) và với profile có mật khẩu.
- 34: nhập từ Chrome, Edge, Brave, Chromium, Firefox trên máy (mỗi profile trình duyệt thành một profile mới, kèm cookie và bookmark) và từ file CSV, TSV, TXT, JSON của công cụ khác (tên, proxy dạng chuỗi hoặc tách cột, cookie JSON hoặc Netscape, ghi chú, thẻ, nhóm, user agent ra hệ điều hành và nhân, trang mở). Dòng có proxy hỏng bị bỏ qua để không lộ IP thật.
  - Đã thử trên Linux với dữ liệu giả lập; chưa thử: kho khóa của hệ thống (cookie Chrome v11 trên Linux qua secret-tool, Keychain trên macOS, DPAPI trên Windows).
  - Giới hạn không vượt được: Chrome 127 trở lên trên Windows khóa cookie bằng app-bound encryption (v20), không công cụ ngoài nào đọc được; ứng dụng báo rõ và vẫn chép bookmark, cookie thì xuất bằng extension rồi nhập file (nhóm G).

Chưa kiểm được bằng máy: kéo thả (profile vào nhóm, đổi thứ tự hàng và cột) vì công cụ giả lập chuột không kéo thả HTML5 được trong WebKitGTK; cần thử bằng tay.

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

## D. Vân tay (fingerprint) (xong bản đầu 18/12/2026)

- 35: form sửa từng thông số theo danh sách thuộc tính của chính bản trình duyệt đã cài (`properties.json`), có ô JSON thô; khóa lạ bị bỏ vì Camouwolf từ chối khóa nó không đọc.
- 36: Camoucat chọn được bộ vân tay máy thật (camoucore có 284 bộ: Windows, macOS, Linux); Camouwolf chỉ sinh ngẫu nhiên vì camoucore không kèm bộ máy thật cho Chromium.
- 37: bản ghi vân tay trong `fingerprint.json` được truyền nguyên vào mỗi lần mở; đã kiểm trong trang: UA, Client Hints, nền tảng, múi giờ, số nhân giữ đúng.
- 38: kiểm tra nhất quán trước khi mở (lỗi chặn mở, cảnh báo chỉ báo), nút "Kiểm tra" tra cả IP qua proxy để so múi giờ và ngôn ngữ.
- 39: tạo lại vân tay giữ được từng nhóm thông số (màn hình, GPU, phần cứng, font, giọng đọc, âm thanh, media, pin).

35. Form cấu hình vân tay đầy đủ: hệ điều hành, màn hình, cửa sổ, CPU, WebGL, WebGPU, font, giọng đọc, thiết bị âm thanh và camera, canvas noise, Client Hints (riêng Camouwolf), pin, bố cục bàn phím
36. Chọn vân tay sinh ngẫu nhiên hoặc bộ vân tay thiết bị thật có sẵn
37. Giữ cố định vân tay của mỗi profile qua các lần mở
38. Kiểm tra vân tay có nhất quán không (hệ điều hành, giờ, ngôn ngữ, IP khớp nhau), cảnh báo trước khi mở
39. Tạo lại vân tay, khóa từng thông số không cho đổi
40. Chặn WebRTC, chặn ảnh, chặn WebGL, chế độ dùng thông tin máy thật (passthrough)

## E. Mở, chạy và điều khiển trình duyệt (xong bản đầu 18/12/2026, trừ 47 và 48)

- 41 đến 46, 50 đến 52 đã thử với Camouwolf trên Linux (Xvfb): mở, đóng, buộc dừng, mở hàng loạt (giới hạn số mở cùng lúc trong Cài đặt), nhận ra crash và treo, kiểm tra proxy, dung lượng, vân tay trước khi mở, mở link, danh sách tab, xếp cửa sổ, lưu lượng theo tên miền, DoH.
- 46: chỉ xếp được cửa sổ Camouwolf (qua CDP); Firefox không cho điều khiển cửa sổ từ ngoài.
- 49: tùy chọn humanize của camoucore đã truyền vào lúc mở; có tác dụng khi tự động hóa (nhóm I).
- 52: chặn quảng cáo bằng uBlock Origin (addon mặc định, tự tải cho Camouwolf) và DoH riêng từng profile, có sẵn các DNS chặn quảng cáo (AdGuard, Mullvad).
- Thử lại 18/12/2026 với Camoucat: mở, đóng, buộc dừng, mở link, danh sách tab, tải lại và đóng tab, lưu lượng; xếp cửa sổ báo rõ là Camoucat không hỗ trợ.
- Sửa 18/12/2026: nhận ra crash bằng mã thoát thật của tiến trình trình duyệt (trước đây Camoucat không nhận ra được, Camouwolf chỉ nhận ra khi Chromium đã kịp ghi Preferences). Đã thử cả hai nhân, có giao diện và chạy ẩn: kill -9 và SIGSEGV báo crash kèm lý do; người dùng đóng cửa sổ cuối và ứng dụng đóng báo đóng bình thường.
- Chưa thử: Windows và macOS.
- Còn lại: 47 (đồng bộ thao tác) và 48 (xem trực tiếp màn hình trong ứng dụng), làm sau nhóm I vì dùng chung phần điều khiển trang.

41. Mở, đóng, buộc dừng profile, mở nhiều profile cùng lúc, mở hàng loạt
42. Kiểm tra trước khi mở: proxy sống, vân tay hợp lệ, đủ dung lượng
43. Theo dõi trạng thái đang chạy, khôi phục khi trình duyệt bị treo hoặc crash
44. Mở link vào profile đang chạy (tab mới)
45. Xem danh sách tab đang mở của từng profile
46. Sắp xếp cửa sổ (xếp lưới nhiều profile trên màn hình)
47. Đồng bộ thao tác: thao tác trên một profile, các profile khác làm theo (F) (xong J3: engine/src/mirror.ts, menu "Đồng bộ thao tác…")
   - Profile chính ghi thao tác bằng bộ ghi của Playwright (ẩn thanh công cụ của bộ ghi), các profile đi theo làm lại bằng bộ chọn phần tử: bấm, gõ (gộp các lần gõ liền nhau), chọn, đánh dấu, phím, mở tab, đổi tab, đi tới link, cuộn theo tỉ lệ trang. Mỗi profile một hàng đợi riêng, trễ ngẫu nhiên trong khoảng chọn được.
   - Ghép tab lúc bắt đầu theo link rồi theo thứ tự; profile đi theo thiếu tab thì tự mở. Thanh nổi dưới màn hình: số thao tác đã làm, bỏ lỡ của từng profile, bỏ một profile, Dừng. Đóng profile chính hoặc hết profile đi theo thì tự dừng và báo.
   - Đã thử Camoucat dẫn, Camouwolf theo: gõ, bấm, đánh dấu ô, link sang trang khác, cuộn (lệch 4 px), tab mới và đi tới link trong tab mới: 21 thao tác, bỏ lỡ 0.
48. Xem trực tiếp màn hình profile ngay trong ứng dụng (F) (xong J3: engine/src/screen.ts, src/components/live/)
   - Camouwolf qua CDP screencast, Camoucat chụp ảnh định kỳ (chỉ gửi khi hình đổi), tối đa 12 hình/giây, theo tab đang hiện. Nhiều màn hình cùng lúc (thẻ), thu nhỏ thành nút, vừa khung hoặc đúng cỡ.
   - Điều khiển trong ô xem: chuột, cuộn, bàn phím (kể cả gõ tiếng Việt bằng bộ gõ, dán), lùi, tới, tải lại, thanh địa chỉ (http cho địa chỉ máy và mạng nội bộ), chọn tab, mở và đóng tab.
49. Giả lập gõ phím và di chuột giống người
50. Ghi lại các request mạng của profile, thống kê băng thông theo profile (biểu đồ)
51. Cài đặt tải file: hỏi nơi lưu, thư mục riêng theo profile
52. Chặn quảng cáo và tracker theo DNS, DNS riêng cho từng profile (DoH)

## F. Proxy, VPN và mạng (xong bản đầu 18/12/2026)
53. Kho proxy: thêm, sửa, xóa, nhóm proxy (xong: proxies.json, mỗi profile giữ một bản sao để xóa proxy không làm profile mất proxy)
54. Nhập proxy hàng loạt (nhiều định dạng: host:port:user:pass, URL...), xuất proxy (xong: dán hoặc từ file, bỏ dòng trùng, báo dòng hỏng; xuất ra clipboard hoặc file 0600)
55. Kiểm tra proxy: sống hay chết, IP ra, quốc gia, độ trễ, loại IP (xong: đi qua chính proxy đó, ip-api rồi ipify, 8 proxy cùng lúc)
56. Gán proxy cho profile, chia proxy tự động cho nhiều profile (xong: ít dùng nhất trước, lần lượt, ngẫu nhiên)
57. Xoay proxy (đổi IP theo thời gian hoặc theo link đổi IP của nhà cung cấp) (xong: luân phiên trong nhóm proxy, gọi link đổi IP, tự động mỗi N phút hoặc bằng nút, không cần mở lại trình duyệt)
58. Hỗ trợ HTTP, HTTPS, SOCKS4, SOCKS5 có mật khẩu (xong)
59. Hỗ trợ V2Ray, Xray (VMess, VLESS, Trojan, Shadowsocks), nhập bằng link (xong: engine/src/links.ts đọc link, Xray-core chạy mỗi profile một tiến trình (tunnels.ts) với cổng SOCKS5 có UDP; ws, grpc, httpupgrade, xhttp, kcp, TLS, REALITY)
   - Xray 26 đã bỏ allowInsecure: link có pcs (SHA-256 chứng chỉ) hoặc vcn thì dùng, không có thì chứng chỉ được kiểm tra bình thường.
60. VPN WireGuard và AmneziaWG theo từng profile, kiểm tra VPN (xong: WireGuard chạy trong Xray (userspace, có UDP), AmneziaWG trong wireproxy-awg (chỉ TCP: trang thấy như mạng chặn UDP); kiểm tra đi qua tunnel tạm)
   - Công cụ tải từ GitHub (Xray-core, wireproxy-awg) theo hệ điều hành và kiến trúc, đối chiếu SHA-256 nhà phát triển công bố (tools.ts); tự tải lần đầu cần, hoặc ở trang Trình duyệt.
61. Proxy trung gian chạy trên máy: mỗi profile một cổng, đếm lưu lượng, cho phép proxy UDP (HTTP/3, WebRTC) (xong: relay.ts nói HTTP và SOCKS5 trên cùng cổng; UDP ASSOCIATE chuyển datagram sang UDP relay của proxy SOCKS5 hoặc tunnel Xray)
   - Mọi proxy giờ đều qua relay (đếm byte, xoay được). Trình duyệt nói SOCKS5 với relay khi UDP ra được, HTTP khi không (để trình duyệt tự biết là không có UDP).
   - Camoucat 159.0-beta.48 không gửi mật khẩu SOCKS5 (Firefox chỉ đề nghị "không mật khẩu"), nên cổng relay của Camoucat nhận SOCKS5 không mật khẩu (chỉ 127.0.0.1; HTTP vẫn cần mật khẩu).
   - Camoucat chỉ đọc địa chỉ IP trong gói UDP trả về, còn Xray trả về đúng tên miền đã hỏi (RFC cho phép): relay đổi tên thành IP thay thế 198.18.0.0/15 và đổi lại khi gửi đi, tên vẫn do proxy phân giải.
61b. Tin chứng chỉ CA riêng của proxy theo từng profile (xong: PEM hoặc DER, từ file hoặc dán; truyền config.certificates cho cả hai nhân)
62. Danh sách tên miền đi thẳng không qua proxy (xong)
63. Lấy giờ, ngôn ngữ, vị trí theo IP proxy khi mở (xong từ nhóm D: camoucore geoip đi qua proxy hoặc relay)

## G. Cookie và dữ liệu trang web (xong bản đầu 18/12/2026)
64. Xem, sửa, xóa cookie từng profile (xong: trang Cookie, nhóm theo tên miền, lọc còn hạn, sắp hết hạn, hết hạn, phiên; engine/src/cookies.ts)
   - Profile đang mở: đọc và ghi qua trình duyệt, có hiệu lực ngay. Profile đang đóng: ghi thẳng vào file cookie (Firefox moz_cookies, Chromium Cookies có mã hóa v10 như trình duyệt), cookie phiên vào hàng chờ camou-import.json và được thêm ở lần mở tới.
   - Chromium xóa cookie theo has_cross_site_ancestor=1: hàng chèn vào lấy giá trị theo các hàng sẵn có (mặc định 1), nếu không xóa trong trình duyệt sẽ không ăn.
   - Cookie tên miền trên địa chỉ IP (.127.0.0.1) được đổi thành cookie host (Chromium bỏ qua dạng kia). SameSite=None mà không có Secure được ghi thành Lax (trình duyệt không nhận None thiếu Secure); không bao giờ tự thêm Secure, vì thêm vào thì trang http mất cookie.
   - Camoucat đang mở (Juggler) báo cookie không đặt SameSite là "None": đọc lại theo file cookies.sqlite (không đặt = Lax, như khi profile đóng); sửa giá trị cookie đó thì nó vẫn không đặt SameSite. Juggler không đặt được SameSite=None thật: ghi None vào Camoucat đang mở thành "không đặt".
   - Hạn cookie tối đa 400 ngày như trình duyệt: hạn xa hơn được rút về 400 ngày khi ghi (Camoucat lặng lẽ bỏ cookie quá hạn đó). Ghi vào profile đang mở thì đọc lại từ trình duyệt, cookie không có trong đó được tính là bị từ chối.
   - Camouwolf đóng: cookie phiên còn trong file Cookies không được liệt kê (Chromium xóa chúng ở lần mở tới vì không khôi phục phiên); nhập từ Chrome của máy thì vẫn đọc.
65. Nhập cookie (JSON, Netscape, dán trực tiếp), xuất cookie (xong: JSON của Cookie-Editor, EditThisCookie, Playwright, các antidetect khác, cookies.txt; nhập vào nhiều profile cùng lúc, tùy chọn xóa cookie cũ của các trang đó; xuất ra clipboard hoặc file, xuất hàng loạt mỗi profile một file)
66. Sao chép cookie từ profile này sang profile khác (xong: chọn cookie hoặc cả profile, sang nhiều profile, khác nhân cũng được)
67. Kiểm tra cookie còn hạn hay đã hết hạn (xong: tab Kiểm tra đăng nhập, đếm cookie hết hạn và sắp hết hạn, nhận ra đang đăng nhập Google, Facebook, Instagram, TikTok, X, LinkedIn, Amazon, GitHub, Reddit, Microsoft, Shopee; lọc profile chưa đăng nhập)
68. Bot nuôi cookie: tự lướt web theo lịch để profile có lịch sử tự nhiên (xong: robots.json, engine/src/robot.ts; bấm tay, mỗi N phút/giờ hoặc hằng ngày theo giờ và thứ; đọc, cuộn, bấm link cùng trang, không bấm đăng xuất, giỏ hàng, cài đặt, tải file; profile đang mở thì lướt trong tab mới và để nguyên, profile đang đóng thì robot mở (có thể chạy ẩn) rồi đóng; nhật ký robot-log.jsonl)
69. Xem và sửa localStorage, IndexedDB của từng trang (xong: engine/src/storage.ts)
   - Profile đang đóng: đọc localStorage từ file (Firefox ls/data.sqlite có snappy, Chromium LevelDB đọc bằng leveldb.ts và snappy.ts tự viết) và tên các cơ sở dữ liệu IndexedDB.
   - Profile đang mở: sửa localStorage, xem bản ghi IndexedDB theo trang, thêm, sửa, xóa, xóa kho, xóa cơ sở dữ liệu. Giá trị không phải JSON đi dưới dạng {"$date"}, {"$bytes"}, {"$map"}, {"$set"}...
   - Chạy trong tab đang mở đúng trang đó nếu có, không thì mở tab nền (Camouwolf không giành focus). Mã gửi qua kênh điều khiển, không dùng eval trong trang, nên trang có CSP chặt vẫn đọc được.
   - Firefox để lại cơ sở dữ liệu rỗng phiên bản 0 khi mở một tên không có rồi hủy: được xóa đi ngay và bỏ qua khi liệt kê.

## H. Extension (xong bản đầu 18/12/2026)
70. Kho extension: Chrome Web Store và file .crx cho Camouwolf; addons.mozilla.org và file .xpi cho Camoucat (xong: trang Extension, extensions.json, engine/src/extensions.ts)
   - Thêm bằng link hoặc ID trên Chrome Web Store, tìm và thêm trên addons.mozilla.org (có số người dùng, điểm), danh sách extension phổ biến có sẵn ID ở cả hai kho, hoặc từ file .crx, .xpi, .zip, thư mục đã giải nén. File tải về được so SHA-256 kho đưa.
   - Mỗi extension giải nén một lần vào extensions/<id>/<phiên bản>-<n>/ rồi dùng chung cho mọi profile được gán.
   - Giữ danh tính để giữ dữ liệu (ví, mật khẩu): Camouwolf ghi khóa công khai lấy từ file .crx vào manifest nên ID trùng ID trên kho; Firefox ghi browser_specific_settings.gecko.id. Extension từ file không có khóa thì được tạo khóa một lần và giữ cho các bản sau. Đã thử: dữ liệu extension còn nguyên sau khi đổi thư mục, cả hai nhân.
   - Báo khi manifest không hợp nhân (Camouwolf chỉ chạy Manifest V3; Camoucat cần background dạng script).
71. Gán extension cho profile hoặc nhóm (xong: gán hoặc gỡ cho nhiều profile và nhóm cùng lúc, tab Extension trong form profile, "Extension…" ở menu chuột phải, "Extension của nhóm…" ở menu nhóm; profile chỉ nạp extension cùng nhân; khung chi tiết profile liệt kê extension đang nạp)
72. Tự cập nhật extension (xong: 2 phút sau khi mở ứng dụng rồi mỗi 6 giờ, hoặc bấm tay; tắt được từng extension; bản trước được giữ cho profile đang mở và dọn ở lần mở ứng dụng sau; bản mới xin thêm quyền nguy hiểm thì báo ngay; extension từ file cập nhật bằng "Thay bằng file mới…")
73. Phát hiện extension VPN hoặc proxy có thể làm lộ IP (xong: đọc manifest: quyền proxy hoặc vpnProvider (cao), privacy tức đổi được WebRTC (vừa), nativeMessaging (vừa), tên hoặc mô tả giống VPN (vừa); hiện trên danh sách, khi gán, trong chi tiết, và trong "Kiểm tra" vân tay của profile có proxy. Đã thử với Browsec VPN)

## I. Tự động hóa và API (xong 19/12/2026: I1 mục 74 đến 77 ngày 18/12; I2a mục 78, 79 và I2b mục 80, 81 ngày 19/12)
74. API cục bộ (REST): tạo, sửa, mở, đóng profile, lấy địa chỉ điều khiển (xong: src-tauri/src/api; 23 đường dẫn /api/v1, trang Tự động hóa → API)
   - Tắt sẵn; bật trong ứng dụng. Chỉ nghe 127.0.0.1, cần mã khóa (Bearer, X-Api-Key hoặc ?token=), so mã không lộ thời gian; từ chối yêu cầu từ trang web (có Origin) và Host lạ (chống DNS rebinding). Đổi cổng, tạo mã mới ngay trong ứng dụng.
   - Khi bật, ghi api.json (quyền 0600) cho SDK tự tìm; tắt hoặc thoát thì xóa.
   - Tạo hoặc sửa profile nhận proxy viết một dòng và nhóm theo tên. Mở profile qua API trả luôn địa chỉ nối; gọi lại khi đang mở thì trả địa chỉ cũ.
75. Kết nối Playwright và Puppeteer vào profile đang chạy (xong)
   - Playwright, cả hai nhân: engine mở cổng máy chủ Playwright cho chính trình duyệt đã chạy (Browser.bind của Playwright 1.62), script nối bằng chromium/firefox.connect(địa chỉ) và thấy đúng profile (cookie, vân tay, proxy). Ngắt kết nối thì profile vẫn mở. Script phải dùng Playwright 1.62.x.
   - Playwright ghi file mô tả trình duyệt (có cả vân tay) vào cache và không tự xóa với profile lâu dài: engine xóa ngay sau khi mở cổng và lúc khởi động.
   - Puppeteer (và Playwright mọi bản qua connectOverCDP): chỉ Camouwolf, khi bật "Mở cổng CDP cho Puppeteer" trong profile hoặc mở qua API với remoteDebugging. Camoucat không có: chế độ điều khiển từ xa của Firefox để lộ dấu hiệu tự động hóa.
   - Đã thử: Playwright nối cả hai nhân, Puppeteer 26 và connectOverCDP nối Camouwolf; navigator.webdriver vẫn false.
76. Ví dụ code (Python, Node.js) hiện ngay trong ứng dụng (xong: Python, Python SDK, Node.js, Node.js SDK, Puppeteer, cURL; điền sẵn địa chỉ, mã khóa, profile; "Kết nối bằng code…" trên menu profile hiện địa chỉ nối đang dùng)
77. SDK Python và Node.js (xong: sdk/, mỗi SDK một file không cần thư viện ngoài, có hàm cho mọi đường dẫn và connect() nối Playwright/Puppeteer trong một dòng; nút "Lưu SDK…" trong ứng dụng; bài thử chạy với máy chủ giả, và đã chạy với ứng dụng thật)
78. Ghi lại thao tác thành kịch bản (recipe), chạy lại kịch bản (xong: engine/src/recipes.ts, src-tauri/src/automation, Tự động hóa → Kịch bản, Lịch sử chạy, Bảng dữ liệu)
   - Ghi bằng bộ ghi của Playwright (context._enableRecorder, chế độ api) ngay trong profile, cả hai nhân; bước hiện dần trong ứng dụng. Gõ nối nhau gộp thành một bước điền; đổi tab thì chèn bước chuyển tab.
   - Bộ ghi để lại biến toàn cục __pw_* và __playwright__binding__ trên trang của Camouwolf cho tới khi đóng trình duyệt (Camoucat cách ly, trang không thấy gì). Vì vậy ghi xong trên Camouwolf thì ứng dụng tự đóng profile nếu chính nó mở, hoặc hỏi đóng nếu profile đã mở sẵn. Lúc chạy lại không dùng bộ ghi nên không có dấu vết này.
   - 31 loại bước: mở trang, bấm, điền, gõ từng phím, phím tắt, chọn, tích, rê chuột, tải file lên, cuộn, chờ (thời gian, phần tử, địa chỉ), kiểm tra (hiện, chữ, giá trị, tích, địa chỉ), lấy dữ liệu (một dòng hoặc mỗi phần tử một dòng), đặt biến, chụp màn hình, chạy JS, tab mới, chuyển tab, đóng tab, lùi, tới, tải lại, hộp thoại, dừng nếu.
   - Biến {{tên}}: biến của kịch bản (có thể đánh dấu bí mật, khi chia sẻ file thì xóa giá trị), biến sẵn có (profile.*, totp, date, time, now, timestamp, uuid, random:a-b, url, title, row.index) và cột của bảng dữ liệu đầu vào. Biến không có là lỗi rõ ràng chứ không thay bằng chuỗi rỗng. Mã 2FA do ứng dụng tính trước rồi gửi cho engine, engine không thấy secret.
   - Chạy trên nhiều profile, nhóm, thẻ; số chạy cùng lúc, thử lại, nghỉ ngẫu nhiên giữa các bước, thời gian chờ tối đa; bước tùy chọn hỏng thì chạy tiếp; bước hỏng thì chụp màn hình lỗi. Bảng đầu vào: theo tên profile, lần lượt, hoặc mỗi dòng một lượt.
   - Dữ liệu lấy được ghi vào bảng (thêm cột _profile, _time, _run); bảng xem, sửa ô, tìm, nhập CSV (tự nhận dấu phân cách), xuất CSV, JSON, JSONL.
   - Lịch sử 300 lượt chạy, kết quả từng profile, ảnh chụp. API: /recipes, /recipes/{id}/run (chờ xong được), /runs, /tables, /tasks; SDK có hàm tương ứng.
   - Đã thử: ghi và chạy lại cả hai nhân, chạy 2 profile cùng lúc ghi 8 dòng vào 2 bảng, thử lại khi hỏng, ghi qua giao diện thật.
79. Lập lịch chạy kịch bản (xong: Tự động hóa → Lịch chạy: bấm tay, lặp lại mỗi N phút, hằng ngày theo giờ và thứ, một lần, cron 5 trường, khi mở ứng dụng; chạy bù khi lỡ giờ; lượt trước chưa xong thì bỏ qua lần hẹn; robot nuôi cookie dùng chung bộ tính lịch. Đã thử: cron mỗi phút tự chạy đúng giờ)
80. Máy chủ MCP: cho AI agent (Claude và các agent khác) điều khiển profile (xong: src-tauri/src/api/mcp.rs, src-tauri/src/mcp_stdio.rs, src-tauri/src/automation/tools.rs, engine/src/agentBrowser.ts; Tự động hóa → API → Máy chủ MCP)
   - Streamable HTTP tại POST /mcp trên API cục bộ, dùng chung cổng, mã khóa và các lớp chặn của API (chỉ 127.0.0.1, từ chối trang web và Host lạ). Trả JSON thường, không mở luồng (GET là 405). Hỗ trợ bản giao thức 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25; gộp nhiều lệnh một lần. Bật tắt riêng (mặc định bật cùng API).
   - Cho ứng dụng chỉ chạy MCP qua stdio (Claude Desktop): chính file chạy của ứng dụng với --mcp làm cầu nối, tự đọc api.json mỗi lần nên đổi mã khóa không phải sửa cấu hình; không mở cửa sổ.
   - 23 công cụ dùng chung với trợ lý của ứng dụng: list_profiles, create_profiles, start_profile, stop_profile; browser_tabs, browser_navigate, browser_snapshot, browser_click, browser_type, browser_select_option, browser_hover, browser_press_key, browser_scroll, browser_wait, browser_screenshot, browser_get_text; request_takeover (thêm ở M2); list_recipes, run_recipe, get_run; list_tables, read_table, save_rows. Trợ lý của ứng dụng có thêm ask_user.
   - Đọc trang bằng ảnh chụp cây trợ năng của Playwright (ariaSnapshot chế độ ai): mỗi phần tử có ref, các công cụ bấm và gõ theo ref; ref cũ báo lỗi rõ để agent chụp lại. Chạy được trên cả hai nhân, không dùng bộ ghi nên không để dấu vết trên trang.
   - Đầu vào được kiểm theo schema (kiểu, enum, trường bắt buộc, trường lạ) trước khi chạy; lỗi trả về cho agent đọc chứ không làm hỏng phiên. {{totp}} trong browser_type được ứng dụng điền mã 2FA, agent không thấy secret. list_profiles không lộ mật khẩu proxy.
   - Đã thử với ứng dụng thật: bắt tay, mã khóa sai (401), mọi công cụ trình duyệt trên Camouwolf và Camoucat (đăng nhập trang thử, chọn, chụp toàn trang), lưu và đọc bảng, cầu nối stdio, tắt MCP thì bị từ chối.
81. AI agent tích hợp sẵn: chat ra lệnh, chạy tác vụ, lưu kết quả thành bảng, lập lịch, báo về Slack hoặc webhook (xong: engine/src/agent.ts, src-tauri/src/automation/agent.rs, Tự động hóa → Trợ lý AI)
   - Claude qua SDK chính thức của Anthropic (mặc định Claude Opus 5.5; suy nghĩ thích ứng có tóm tắt, chọn mức nỗ lực; bộ nhớ đệm prompt; với Opus 5.5, Sonnet 5.5, Fable 5.x bật chuyển sang mô hình dự phòng khi bị từ chối) hoặc bất kỳ máy chủ tương thích OpenAI (Ollama, LM Studio, OpenRouter...). Người dùng tự nhập khóa API.
   - Khóa lưu trong agent/settings.json chỉ chủ máy đọc được, không gửi nguyên khóa ra giao diện (chỉ 4 ký tự cuối), không nằm trong bản sao lưu, bị che trong log (sk-..., webhook Slack, Discord, Telegram).
   - Vòng lặp chạy trong engine, gọi công cụ qua ứng dụng (engine hỏi ngược lại ứng dụng); chữ và suy nghĩ hiện dần; mỗi lệnh gọi công cụ hiện tên, tham số, kết quả, thời gian, ảnh chụp. Lịch sử trò chuyện chỉ thêm vào, không sửa, để mô hình đọc lại được suy nghĩ cũ. Nút Dừng trả lời đủ mọi lệnh đang dở.
   - Giới hạn profile cho từng cuộc trò chuyện; giới hạn số bước mỗi lượt; lời dặn hệ thống: không mua, đăng, xóa nếu không được yêu cầu, bỏ qua lệnh viết trong trang web.
   - Lịch chạy loại "Trợ lý AI": lời giao việc, profile được dùng, bảng lưu kết quả; mỗi lần chạy là một cuộc trò chuyện xem lại được.
   - Báo khi lịch chạy xong (cả kịch bản và trợ lý): Slack, Discord, Telegram, webhook JSON; mỗi lần hoặc chỉ khi lỗi; nút gửi thử.
   - Đã thử không tốn tiền, bằng máy chủ giả: bài kiểm thử engine cho cả Claude và OpenAI; trong ứng dụng thật chạy đủ một việc 7 bước, dừng giữa chừng, giới hạn profile, lịch chạy trợ lý tự chạy đúng giờ và gửi webhook. Chưa gọi Claude thật.
   - Sửa kèm: SDK Anthropic nạp mất tới 26 giây trên ổ chậm nên chỉ nạp khi dùng Claude (engine khởi động lại còn 1,5 giây); Camouwolf không còn hỏi "khôi phục trang" sau khi đóng bằng ứng dụng.

## J. Đồng bộ và làm việc nhóm (S) (J1: 82–85, J2: 86–87, J3: 88 cùng 47, 48 xong 19/12/2026)
82. Máy chủ đồng bộ tự dựng: đồng bộ profile, proxy, nhóm, cài đặt giữa nhiều máy (xong: sync-server/ (Camou Sync), src-tauri/src/sync/, Cài đặt → Đồng bộ)
   - Máy chủ: một file Rust (axum, SQLite, thư mục blobs), Dockerfile, docker-compose kèm Caddy lấy HTTPS tự động, lệnh quản trị (mã mời, danh sách tài khoản, chế độ đăng ký, cấp quản trị, khóa tài khoản, health), README tiếng Việt.
   - Đồng bộ: cài đặt, trạng thái, thẻ, nhóm, mẫu, proxy, extension (kèm tệp), profile, ảnh xem trước, dữ liệu trình duyệt, kịch bản, bảng. Không đồng bộ lịch chạy và robot nuôi cookie (để không chạy hai lần), đường dẫn và khóa API. Bật tắt từng loại; từng profile "chỉ giữ trên máy này".
   - Dữ liệu trình duyệt chia khối 4 MiB, nén, chỉ gửi khối đổi, bỏ bộ nhớ đệm. Mỗi lúc chỉ một máy mở được profile đã đồng bộ (khóa trên máy chủ, gia hạn 45 giây, hết hạn 120 giây): máy khác bấm Mở thì báo đang mở ở máy nào, có "Lấy quyền mở" khi máy kia đã tắt. Mở thì tải bản mới về trước, đóng thì gửi lên rồi nhả khóa; mất mạng vẫn mở được.
   - Thay đổi tới máy khác sau vài giây (luồng sự kiện SSE), còn lại đồng bộ mỗi 60 giây, lùi dần khi lỗi.
83. Mã hóa đầu cuối dữ liệu đồng bộ (xong: src-tauri/src/sync/crypto.rs)
   - Kiểu Bitwarden: Argon2id từ mật khẩu ra khóa chính, HKDF tách khóa đăng nhập và khóa mã hóa; máy chủ chỉ giữ băm của khóa đăng nhập. Khóa riêng X25519 của tài khoản bọc bằng khóa mã hóa; khóa không gian bọc bằng khóa công khai. Nội dung mã hóa XChaCha20-Poly1305, khối tệp có khóa xác định để khử trùng lặp.
   - Mã kiểm tra khóa 6 số hiện trên mọi máy để so. Mã khôi phục 160 bit (base32, nhận cả 0/1/8 gõ nhầm cho O/I/B), mỗi lần dùng thì đổi mã mới. Quên cả mật khẩu lẫn mã khôi phục thì mất dữ liệu trên máy chủ.
84. Giải quyết xung đột, điểm khôi phục, theo dõi tình trạng đồng bộ (xong: src-tauri/src/sync/merge.rs, engine.rs)
   - Gộp 3 bên theo từng trường: hai máy sửa hai trường khác nhau thì giữ cả hai; cùng trường thì bản sửa sau thắng, bản thua giữ làm phiên bản và ghi vào danh sách xung đột. Máy mới tham gia nhận dữ liệu của tài khoản, không đè lên.
   - Lịch sử phiên bản từng mục (khôi phục ngay trong chi tiết profile), điểm khôi phục toàn bộ (máy chủ tự tạo mỗi ngày, giữ 7; tạo tay, xóa, khôi phục: mục tạo sau bị bỏ, mục sửa trở về như cũ).
   - Trạng thái ở thanh bên (đã đồng bộ, đang đồng bộ, mất mạng, lỗi, tạm dừng, bị đăng xuất), số việc chờ, dung lượng dùng, nhật ký hoạt động có tên profile và tên máy, huy hiệu "đang mở ở máy khác" trên danh sách profile.
85. Tài khoản, đăng nhập (kèm đăng nhập bằng mã thiết bị) (xong: src-tauri/src/sync/account.rs, sync-server/src/auth.rs)
   - Tạo tài khoản (tài khoản đầu tiên là quản trị), đăng nhập, đăng nhập từ máy khác bằng mã XXXX-XXXX (máy cũ duyệt, hai bên so mã kiểm tra, khóa được chuyển qua kênh mã hóa), khôi phục bằng mã, đổi mật khẩu (tùy chọn đăng xuất máy khác), xóa tài khoản, danh sách thiết bị và gỡ thiết bị, đổi tên.
   - Lần đầu đồng bộ chọn đưa profile của máy lên hay chỉ giữ trên máy này. Quản trị trong ứng dụng: chế độ đăng ký (mở, cần mã mời, đóng), mã mời (chỉ hiện một lần, hết hạn), tài khoản và dung lượng.
   - Đã thử với 2 bản ứng dụng và máy chủ thật trên cùng máy: tải lên ban đầu 44 mục (~108 MB), đăng nhập bằng mã thiết bị, cookie sang máy kia 4–6 giây, khóa profile, sửa đồng thời khác trường và cùng trường, tạo, xóa, thùng rác, khôi phục phiên bản và điểm khôi phục, đổi mật khẩu (mật khẩu cũ bị từ chối ở máy kia), gỡ thiết bị (máy bị gỡ tự đăng xuất, đăng nhập lại thì gửi nốt thay đổi còn dở), mã mời, khôi phục bằng mã. Image Docker build và chạy được (122 MB, healthy).
86. Nhóm làm việc: thành viên, vai trò và quyền, khóa profile khi người khác đang dùng (xong: trang Team, sync-server/src/teams.rs, src-tauri/src/sync/teams.rs)
   - Team là một không gian riêng trên máy chủ với khóa riêng (mã hóa đầu cuối như phần riêng; khóa bọc cho từng thành viên). Thêm thành viên bằng email, so mã kiểm tra khóa trước khi thêm. Mỗi tài khoản làm chủ tối đa 50 team, mỗi team tối đa 500 người.
   - Vai trò: chủ team (một người, chuyển được), quản trị (thêm, bớt người, tạo thư mục), thành viên (sửa và mở profile trong thư mục được giao), chỉ xem (chỉ mở; cookie và đăng nhập vẫn được lưu lại cho người sau). Giới hạn thư mục cho thành viên và người chỉ xem; máy chủ kiểm tra mọi quyền, sửa không được phép thì bị trả lại bản của team kèm thông báo.
   - Profile trong team nằm ở mục TEAM bên trái (thư mục lồng dưới tên team), có nhãn tên team. Chuyển vào hoặc ra khỏi team bằng menu "Chuyển vào nhóm" hoặc kéo thả; người chỉ xem không thấy các nút sửa. Ghim, thứ tự, số lần mở và lưu lượng là của riêng từng người.
   - Một profile chỉ một người mở được một lúc (khóa của J1, theo từng team); chủ và quản trị lấy được quyền mở.
   - Bớt người hoặc tự rời team: team đổi khóa mới, profile của team bị gỡ khỏi máy người đó. Xóa team phải gõ đúng tên.
87. Nhật ký hoạt động của nhóm, thống kê sử dụng (xong: trang Team → Hoạt động, Thống kê)
   - Hoạt động: ai mở, đóng, lấy quyền mở, sửa, tạo, xóa profile và thư mục, thêm bớt người, đổi quyền; tải thêm khi kéo xuống.
   - Thống kê 7, 30, 90 ngày: lượt mở, thời gian dùng, số người, đang mở; biểu đồ theo ngày; bảng theo người (lượt mở, thời gian, số profile, lần sửa) và theo profile. Chủ và quản trị xem của mọi người, người khác xem của mình. Lần mở không lên được trình duyệt không tính.
   - Đã thử với 2 tài khoản trên 2 bản ứng dụng: tạo team, thư mục, thêm người giới hạn một thư mục, chuyển profile vào và ra, khóa khi người kia đang mở, đổi sang chỉ xem (sửa bị trả lại kèm thông báo), thống kê và hoạt động, mời ra (máy kia mất profile của team, khóa đổi), xóa team.
88. Chia sẻ phiên đang mở cho người khác điều khiển từ xa (xong J3: engine/src/share.ts, sync-server/src/shares.rs, viewer.html, src-tauri/src/sync/shares.rs)
   - Link dạng https://máy-chủ/s/<id>#k=<khóa>: khóa nằm sau dấu # nên không bao giờ tới máy chủ. Hình và thao tác mã hóa AES-256-GCM đầu-cuối, máy chủ chỉ chuyển tiếp. Hết hạn sau 15 phút đến 24 giờ, tối đa 20 người xem, mỗi tài khoản 20 phiên cùng lúc.
   - Cho phép điều khiển hoặc chỉ xem, đổi được trong lúc chia sẻ (máy chủ bỏ thao tác khi chỉ xem). Số người đang xem, thời gian còn lại, dừng chia sẻ. Đóng profile thì phiên kết thúc.
   - Người xem không cần cài app: mở link bằng trình duyệt (trang xem riêng, chặt CSP, cần https hoặc localhost). Trong app: Team → Phiên chia sẻ → Mở link. Gửi thẳng cho người cùng team (ghi chú bọc bằng khóa công khai của họ), hiện trong "Được gửi cho bạn" kèm thông báo.
   - Đã thử trên máy chủ thật: chia sẻ Camouwolf, xem và điều khiển bằng trang web trong Camoucat và bằng app cùng lúc (2 người xem), chỉ xem chặn được thao tác, dừng từ hộp thoại, đóng profile, người vào muộn bị từ chối. Mời người trong team có trong kiểm thử máy chủ (chưa thử bằng 2 bản app).

## K. Bảo mật (89–91 xong 19/12/2026)
89. Lưu mật khẩu và khóa bí mật vào két mã hóa (xong: src-tauri/src/vault.rs, Cài đặt → Bảo mật)
   - Khóa ngẫu nhiên 32 byte giữ trong két của hệ điều hành (Secret Service trên Linux, Keychain trên macOS, Credential Manager trên Windows). Bản portable, máy không có két, hoặc CAMOU_VAULT_STORE=file thì giữ trong vault.key (0600) cạnh dữ liệu; lần sau két dùng được thì khóa tự chuyển vào két.
   - Mã hóa XChaCha20-Poly1305 từng trường trước khi ghi ra đĩa: tài khoản và mật khẩu proxy, cấu hình proxy (link VLESS, VMess, WireGuard…), link đổi IP, ghi chú, mã 2FA, tài khoản proxy trong mẫu, token API và GitHub, khóa Anthropic và OpenAI, token và khóa riêng của tài khoản đồng bộ, bản gốc đồng bộ (cả file). Dữ liệu cũ dạng chữ thường được mã hóa ở lần mở đầu tiên.
   - Két chưa mở được (két hệ thống đang khóa hoặc không trả lời sau 20 giây): giữ nguyên giá trị đã mã hóa, không ghi đè, đồng bộ tạm dừng, Cài đặt → Đồng bộ báo chờ két thay vì đòi đăng nhập lại. Két trả lời muộn (người dùng mở khóa sau) thì app đề nghị khởi động lại.
   - Mất khóa (két hệ thống bị xóa, dữ liệu chép từ máy khác): báo rõ, Thử lại hoặc Tạo két mới (bỏ các giá trị cũ, profile và cookie vẫn còn).
   - Không mã hóa: api.json (SDK cần đọc token), công thức tự động hóa và lịch sử trò chuyện với AI.
   - Đã thử: dữ liệu thật của các nhóm trước (9 proxy, 4 profile có mật khẩu, tài khoản đồng bộ, 26 bản gốc) được mã hóa hết; không có két thì dùng vault.key; có gnome-keyring riêng thì khóa chuyển vào két; két khóa thì app báo, không ghi đè file nào, mở khóa xong đề nghị khởi động lại và mở được; profile chạy qua proxy HTTP có đăng nhập vẫn vào web được.
90. Ẩn mật khẩu và token trong log (xong: src-tauri/src/logging.rs)
   - Ngoài các mẫu cũ (mật khẩu, token, Bearer, khóa trong URL…), mọi giá trị bí mật app đọc từ két đều được thay bằng *** ở bất cứ đâu trong log (Aho-Corasick, tối đa 20.000 giá trị). Thêm mẫu cho link proxy VLESS/Trojan/SS/Hysteria/TUIC/VMess, khóa trong link chia sẻ (#k=) và đường điều khiển nội bộ của trình duyệt.
   - Log in ra terminal cũng được ẩn. Các file log cũ được quét và ẩn một lần.
91. Quyền truy cập file an toàn (xong: src-tauri/src/paths.rs, engine/src/config.ts, engine/src/launch.ts)
   - umask 077 cho app, engine và trình duyệt: file mới chỉ chủ đọc được. Thư mục dữ liệu 0700 mỗi lần mở; dữ liệu cũ được thu quyền một lần (không theo symlink, chỉ file của người dùng hiện tại).
   - Thư mục tạm trong /dev/shm được kiểm tra chủ sở hữu, không phải symlink, quyền 0700; không đạt thì dùng thư mục tạm riêng của app.
   - Windows: dữ liệu trong AppData của người dùng; bản portable được giới hạn cho người dùng, SYSTEM và Administrators bằng icacls (chưa thử trên Windows).
   - Hạn chế còn lại của nhóm K (xem lại ở nhóm L và khi thử trên Windows, macOS):
     - Chưa thử két trên Windows (Credential Manager, icacls cho bản portable) và macOS (Keychain).
     - Khi khóa nằm trong vault.key (bản portable, máy không có két) thì kém an toàn hơn: khóa nằm cạnh dữ liệu, chỉ được bảo vệ bằng quyền file.
     - api.json vẫn để chữ thường có chủ đích (SDK cần đọc token); chỉ chủ đọc được.
     - (XONG 30/12/2026) Công thức tự động hóa và lịch sử trò chuyện với AI chưa mã hóa. Công thức: giá trị biến, chữ bước gõ hay chọn (value, values) và chữ bước kiểm tra (text) được mã hóa trong recipes.json, kể cả trong sao lưu; công thức còn giá trị chưa mở được (két chưa mở) không chạy. Trò chuyện AI: mã hóa nguyên file agent/chats/<id>.json. File cũ đọc được và được mã hóa lại khi mở ứng dụng.
     - Khi máy tải nặng, engine có thể mất 50–90 giây mới sẵn sàng (chờ đọc module từ đĩa, không do nhóm K); nên xem lại thời gian chờ engine khi đóng gói.

## L. Đóng gói, kiểm thử, phát hành

Ghi chú từ nhóm E:
- Ubuntu 23.10 trở lên (kể cả bản LTS 24.04) chặn user namespace (AppArmor), nên sandbox của Chromium không chạy; ứng dụng tự chuyển sang chạy không sandbox và ghi cảnh báo. Gói .deb nên kèm hồ sơ AppArmor cho Camouwolf để bật lại sandbox.
- Khi thử trên Xvfb phải bỏ WAYLAND_DISPLAY, nếu không cửa sổ trình duyệt mở lên màn hình thật.

92. Kiểm thử tự động cho lõi (unit test) và giao diện (e2e test) (L3: e2e/, docs/TESTING.md)
   - Unit test có từ các nhóm trước: engine 100 test, lõi Rust 74 test, hai SDK, script phát hành, máy chủ đồng bộ.
   - Giao diện (e2e/tests, 35 test): Playwright chạy bản build của giao diện trong Chromium, phía Rust được thay bằng backend giả (e2e/fake, dựng trên @tauri-apps/api/mocks: trả lời lệnh, giữ trạng thái, gửi sự kiện). Phủ: mở mọi trang không lỗi, bảng lệnh, đổi ngôn ngữ và giao diện, lần chạy đầu và "có gì mới"; tạo profile (một và nhiều theo mẫu tên), báo lỗi khi tạo hỏng, tìm, sửa, thùng rác, khôi phục, dọn thùng rác, mở và đóng, nhóm; nhập proxy (bỏ dòng trùng và dòng hỏng), kiểm tra, thêm, xóa; tải trình duyệt có tiến độ, tải lỗi, gỡ; nhật ký (lọc, dòng mới, xóa); phím tắt (dùng và đổi); cài đặt (lưu ngay, thông tin hệ thống, cập nhật ứng dụng, xuất báo cáo lỗi, khôi phục mặc định); cookie; tạo kịch bản. Mỗi test còn kiểm trang không báo lỗi và không gọi lệnh lạ. Chạy lặp 3 lần đều đạt, khoảng 8 giây một lượt.
   - Ứng dụng thật (e2e/app/smoke.test.mjs): tauri-driver mở bản debug ở chế độ cầm tay trong thư mục tạm, chờ engine thật chạy, tạo profile Camoucat bằng giao diện (engine sinh vân tay, ghi fingerprint.json), mở lại ứng dụng thấy profile còn. Client WebDriver tự viết (e2e/app/webdriver.mjs), không thêm thư viện. Đã thử trên máy: đạt 3/3 trên Xvfb với D-Bus, HOME và XDG_RUNTIME_DIR riêng. tauri-driver chưa hỗ trợ macOS nên macOS chỉ có lớp giao diện.
   - CI: thêm bước test giao diện trên cả 3 hệ điều hành và job "Real app" trên Ubuntu và Windows (msedgedriver tải đúng bản WebView2 của máy).
   - Thấy khi viết test: nhấp đúp vào nửa phải của một dòng profile lúc bảng chi tiết đang đóng không mở form sửa, vì cú nhấp đầu mở bảng chi tiết làm danh sách hẹp lại.
   - Chưa thử: job "Real app" trên Windows (chạy lần đầu khi đẩy lên).
93. Đóng gói Linux: AppImage, .deb, .rpm (xong L1: scripts/bundle-engine.mjs, src-tauri/tauri.release.conf.json, src-tauri/linux/)
   - `npm run release`: engine gộp bằng esbuild (10.500 file còn 2.980, phần SDK Anthropic tách riêng, chỉ nạp khi dùng); camoucore, playwright-core, impit và các gói chúng cần được chép nguyên, chỉ lấy bản native hợp với hệ điều hành, CPU và glibc. Node.js 24.24.0 LTS tải từ nodejs.org, đối chiếu SHA-256, đi kèm thành `camou-node` cạnh file chạy (không đặt tên `node` để khỏi đè Node của máy trong /usr/bin); ứng dụng dùng bản này trước Node của máy.
   - .deb (66 MB) kèm hồ sơ AppArmor cho Camouwolf: postinst cài và nạp khi hệ thống có AppArmor abi 4.0, prerm gỡ. Khai báo các thư viện trình duyệt cần (nss, gbm, alsa, cups…, cả tên t64 của Ubuntu 24.04). .rpm (66 MB) cùng các gói tương ứng của Fedora. AppImage 145 MB.
   - Đã thử: AppImage chạy trên Xvfb với dữ liệu thử (két mở bằng Keyring, engine chạy bằng Node 24 đi kèm, sẵn sàng 0,5 giây; mở profile Camouwolf và Camoucat vào được web). Cài .deb trên Ubuntu 24.04 sạch và .rpm trên Fedora 45 sạch trong Docker: đủ thư viện, engine chạy; hồ sơ AppArmor được cài và gỡ đúng. 99 test engine đạt trên Node 24.
   - Chưa thử: hồ sơ AppArmor nạp thật trên Ubuntu (cần quyền root trên máy thật); hồ sơ chỉ nhận trình duyệt ở thư mục dữ liệu mặc định (~/.local/share/dev.camoumanager.desktop), bản portable hoặc XDG_DATA_HOME khác vẫn chạy không sandbox.
94. Đóng gói Windows: bản cài đặt .exe hoặc .msi, ký số (cần mua chứng chỉ) (L2: cấu hình xong, build trên GitHub Actions)
   - Bộ cài NSIS cài cho người dùng hiện tại (không cần quyền quản trị), chọn tiếng Việt hoặc tiếng Anh; thêm .msi. Node.js đi kèm thành camou-node.exe, engine chạy không hiện cửa sổ console.
   - Ký số: cấu hình sẵn hai cách, bật khi có secret. Cách 1 là lệnh ký (WINDOWS_SIGN_COMMAND, ví dụ Azure Artifact Signing). Cách 2 là file .pfx (WINDOWS_CERTIFICATE). Chứng chỉ mới từ 2023 phải giữ khóa trên phần cứng nên thường phải dùng cách 1. docs/RELEASING.md.
   - Đã build trên GitHub Actions (windows-2025): bộ cài .exe 35 MB và .msi 52 MB, chưa ký. Mở ra kiểm tra: có camou-manager.exe, camou-node.exe (Node.js 24), engine và addon native impit bản win32-x64. Toàn bộ test (engine, Rust, SDK) đạt trên Windows.
   - Chưa thử: cài và chạy trên máy Windows thật; ký số thật (chưa có chứng chỉ); Tauri có ký cả camou-node.exe hay không.
95. Đóng gói macOS: .dmg, ký số và notarize (cần tài khoản Apple Developer, cần máy Mac để test) (L2: cấu hình xong, build trên GitHub Actions)
   - .dmg riêng cho Apple Silicon và Intel; cần macOS 13.5 trở lên (Node.js 24 đi kèm cần, trước là 11.0).
   - Hardened runtime với quyền trong src-tauri/macos/entitlements.plist (JIT cho Node.js, nạp addon native). bundle-engine.mjs ký trước các file Mach-O trong resources (Tauri không ký resources, Apple từ chối notarize nếu còn file chưa ký). Workflow nạp chứng chỉ Developer ID vào keychain riêng, notarize bằng Apple ID hoặc khóa App Store Connect API. Không có chứng chỉ thì ký ad-hoc.
   - Đã build trên GitHub Actions (macos-15 cho arm64, macos-15-intel cho Intel), ký ad-hoc: .dmg Intel 57 MB có camou-node bản Mac, engine và addon impit bản darwin. Toàn bộ test đạt trên macOS 15. Máy macOS của GitHub đôi khi lỗi hdiutil "Resource busy" khi tạo .dmg: bước build tự thử lại tối đa 2 lần.
   - Chưa thử: chạy trên máy Mac thật; ký số và notarize thật (chưa có tài khoản Apple Developer).
- Ghi chú từ nhóm I: nên gộp engine thành một file (esbuild) khi đóng gói; lần đầu dùng Claude hiện phải nạp SDK Anthropic từ nhiều file, chậm trên ổ cứng chậm. (Đã làm ở mục 93.)
96. CI build tự động cả 3 hệ điều hành (GitHub Actions) (L2: .github/workflows/ci.yml, release.yml, scripts/release-files.mjs)
   - CI: mỗi lần đẩy lên main hoặc mở pull request, kiểm tra kiểu, build giao diện, test engine, test Rust, clippy, test hai SDK và script phát hành trên Ubuntu, Windows và macOS; test máy chủ đồng bộ trên Ubuntu.
   - Release: đẩy tag v<phiên bản> (hoặc chạy tay) thì build 4 nền (Linux trên Ubuntu 22.04 cho glibc cũ, Windows, macOS arm64 và Intel), kiểm tra tag khớp phiên bản ở 3 file, tạo bản nháp trên GitHub Releases kèm SHA256SUMS.txt.
   - Cập nhật tự động: có khóa ký (UPDATER_PUBKEY, TAURI_SIGNING_PRIVATE_KEY) thì mọi bộ cài có chữ ký, bản phát hành có latest.json, và ứng dụng mang sẵn nguồn cập nhật là bản phát hành mới nhất của repo (Cài đặt để trống thì dùng nguồn này).
   - Các action bên thứ ba được ghim theo mã commit.
   - Đã thử trên máy: build có ký bản cập nhật, gom file, tạo latest.json; chữ ký của cả 4 mục đối chiếu đúng với khóa công khai (sửa 1 byte thì sai); nguồn cập nhật và khóa nằm trong file chạy. actionlint không báo lỗi.
   - Đã chạy thật trên GitHub Actions: CI đạt cả 3 hệ điều hành (sau khi sửa 1 test chỉ đúng trên Linux: trên máy Mac, Camouwolf chỉ được giả làm macOS). Release chạy tay build đủ 4 nền, chưa có khóa ký nên không có latest.json và chữ ký.
   - Chưa thử: Release từ tag (tạo bản nháp, latest.json); ứng dụng tải và cài bản cập nhật từ bản phát hành thật.
97. Tài liệu hướng dẫn sử dụng
   - Bản đầu: docs/HUONG-DAN.md (14 phần, nhãn nút đối chiếu với giao diện tiếng Việt).
   - (XONG 30/12/2026) Sửa lại sau nhóm M: bỏ các cách lách lỗi đã sửa ở M1 (khởi động lại sau khi nhập hoặc khôi phục, Playwright bản khác bị từ chối…), ghi rõ giới hạn còn đúng (Camoucat có proxy thì tắt WebRTC, nhiễu canvas của Camoucat đổi mỗi lần đọc, chưa có thông báo hệ điều hành), thêm các tính năng M3: GPU, font thêm, profile màu ICC, công tắc extension mở tab, COOP, hiện vị trí click, mục Nâng cao, chạy ẩn trên màn hình ảo.

## M. Sửa lỗi từ kiểm thử chức năng thật và bổ sung tính năng còn thiếu (ghi 22/12/2026; xong cả M1, M2, M3 ngày 28/12/2026)

Thứ tự đã thống nhất: sửa hết lỗi trước, rồi mới bổ sung tính năng.

M1. (XONG 22/12/2026, xem trạng thái trong docs/bugs/2026-12-22-functional.md) Sửa 71 lỗi tìm được khi chạy ứng dụng thật với trình duyệt thật (2 nghiêm trọng, 25 lớn, 44 nhỏ). Danh sách: docs/bugs/2026-12-22-functional.md; chi tiết từng lỗi kèm nguyên nhân và cách sửa: docs/bugs/2026-12-22-functional.json. Nặng nhất:
   - Camoucat dùng proxy vẫn lộ IP thật qua WebRTC (gói STUN đi thẳng, không qua proxy).
   - Xuất/nhập profile, sao lưu/khôi phục làm mất ghi chú, tài khoản proxy, mã 2FA.
   - Vân tay app hiển thị khác vân tay trang web thấy; số nhân CPU (và GPU của Camoucat trên Linux) là của máy thật; canvas Camouwolf đổi sau mỗi lần mở.
   - Hộp "mở link bằng profile nào" không mở link.
   Cách làm: 8 nhóm sửa song song theo file (fingerprint, proxy, browsers, cookies, api, profiles, sync, app), rồi build một lần và chạy lại toàn bộ test (npm run test:functional, test:e2e, unit test).
M2. (XONG 23/12/2026) Bổ sung tính năng Donut có mà Camou Manager chưa có:
   - Proxy Hysteria2. (XONG 23/12/2026) Link hysteria2:// và hy2:// nhận ở mọi nơi nhận link V2Ray, chạy qua outbound hysteria (QUIC) của Xray 26: mật khẩu (cả user:pass), sni, pinSHA256, salamander, alpn, nhảy cổng (danh sách cổng, mport, hop-interval), upmbps/downmbps (Brutal); insecure=1 không làm được ở Xray 26 nên báo cảnh báo khi dán; kiểu obfs khác bị từ chối; UDP đi qua tunnel (WebRTC Camouwolf, HTTP/3); lỗi tunnel kèm lý do Xray báo. File: engine/src/links.ts, tunnels.ts, proxycheck.ts, src-tauri/src/profiles/proxies.rs, model.rs, src/lib/profiles.ts, src/lib/proxies.ts, ProxyEditDialog.tsx, ProxyTab.tsx, ProxiesPage.tsx; test: engine/src/test/links.test.ts, e2e/tests/proxies.spec.ts, e2e/functional/proxy-hysteria-udp.test.mjs (máy chủ Hysteria2 là chính Xray, thêm vào e2e/functional/proxy-servers.mjs).
   - Cài đặt chặn mở profile khi chưa có proxy hoặc VPN. (XONG 23/12/2026) Cài đặt requireProxy (mặc định tắt), ngoại lệ "Cho phép kết nối trực tiếp" theo profile (allowDirect) và theo nhóm; chặn ở launcher::launch_opts nên đủ mọi đường mở (cửa sổ, mở hàng loạt, link, API trả 412 no_proxy, MCP, trợ lý, kịch bản, lịch, robot); danh sách bỏ qua proxy gồm mọi trang tính là không proxy; proxy chết giữ lỗi proxy_down. File: src-tauri/src/profiles/launcher.rs, settings.rs, profiles/model.rs, profiles/library.rs, profiles/commands.rs, api/mod.rs, api/routes.rs, src/pages/SettingsPage.tsx, src/lib/profiles.ts, ProfileForm.tsx, ProfileDialogs.tsx, ProfileDetails.tsx, ProfilesPage.tsx, e2e/tests/launch-guard.spec.ts, e2e/functional/launch-guard.test.mjs.
   - Kiểm tra proxy có đi được UDP không. (XONG 23/12/2026) Kiểm tra proxy gửi một yêu cầu STUN qua proxy (SOCKS5: UDP ASSOCIATE; link V2Ray, Hysteria2, WireGuard: cổng SOCKS5 của tunnel; HTTP/HTTPS/SOCKS4/AmneziaWG: không có UDP), lưu udp, udpIp, udpError cùng kết quả kiểm tra (đi theo kho proxy vào sao lưu và đồng bộ); cột UDP ở trang Proxy, dòng UDP kèm ý nghĩa với WebRTC ở form proxy và thẻ Proxy của profile; cài đặt proxyCheckStun (mặc định stun.l.google.com:19302); API POST /api/v1/proxies/check, SDK checkProxies/check_proxies. File: engine/src/proxycheck.ts, relay.ts, fingerprint.ts (bỏ qua UDP khi chỉ cần IP), src-tauri/src/settings.rs, profiles/proxies.rs, api/routes.rs, src/pages/SettingsPage.tsx, src/lib/ipc.ts, sdk/; test: engine/src/test/proxycheck.test.ts, e2e/tests/proxies.spec.ts, e2e/functional/proxy-hysteria-udp.test.mjs.
   - Nhập mật khẩu đã lưu (logins) từ Chrome, Edge, Brave. (XONG 23/12/2026: cả Chromium và Firefox nguồn, vào cả Camouwolf và Camoucat; engine đọc và ghi thẳng vào profile mới, chỉ trả số lượng: engine/src/logins.ts, nss.ts (key4.db, SDR), keyring.ts và dbus.ts (Secret Service, KWallet qua D-Bus); transfer.ts, launch.ts (bật trình quản lý mật khẩu Camoucat khi có), importer.rs, ImportOtherDialog.tsx; test: engine/src/test/logins.test.ts, e2e/tests/import-logins.spec.ts, e2e/functional/import-logins.test.mjs.)
   - Thêm ngôn ngữ giao diện. (XONG 23/12/2026) 11 ngôn ngữ: vi (mặc định), en, de, es, fr, ja, ko, pt (Brasil), ru, tr, zh (giản thể). vi và en nằm sẵn trong bundle, 9 ngôn ngữ kia là chunk riêng tải khi chọn (import.meta.glob: thiếu file vẫn build được, ngôn ngữ đó đọc tiếng Anh), tải xong mới đổi và lựa chọn sau thắng lựa chọn trước còn đang tải; ngôn ngữ đã lưu tải trước lần vẽ đầu; thiếu khóa thì lấy tiếng Anh rồi tiếng Việt; số nhiều theo Intl.PluralRules (ru có one/few/many). Chọn ở Cài đặt, hộp chào mừng (ô chọn, tên mỗi ngôn ngữ bằng chính tiếng của nó) và bảng lệnh (gõ tên ngôn ngữ hoặc tên tiếng Anh). Lần đầu chạy theo ngôn ngữ của máy nếu có trong 11 (máy tiếng Anh ra tiếng Anh), ngôn ngữ khác ra tiếng Anh, không rõ (C/POSIX) ra tiếng Việt; file cài đặt cũ giữ nguyên, mã lạ hoặc dạng "de-DE" được chuẩn hóa. Ngày giờ, số, thời gian tương đối, thời lượng và xếp tên profile theo locale của ngôn ngữ; thẻ html lang theo ngôn ngữ (chữ Hán đúng kiểu Nhật/Trung). Phía Rust: menu khay, tin báo của lịch chạy và trợ lý, tên trạng thái có sẵn bằng cả 11 ngôn ngữ; extension lấy tên, mô tả theo thẻ vùng (pt-BR, zh-CN); trình cài NSIS 11 ngôn ngữ. npm run check:locales (scripts/check-locales.mjs) chạy trong CI. File: src/lib/i18n.ts, languages.ts (mới), ipc.ts, store.ts, main.tsx, SettingsPage.tsx, Overlays.tsx, CommandPalette.tsx, các chỗ định dạng ngày số (profiles.ts, browsers.ts, cookies.ts, ProfilesPage.tsx, ProfileDetails.tsx, ProxiesPage.tsx, CheckView.tsx, ExtensionDialogs.tsx, AgentView.tsx); src-tauri/src/i18n.rs (mới), settings.rs, tray.rs, automation/tasks.rs, automation/agent.rs, profiles/library.rs, profiles/mod.rs, profiles/extensions.rs, tauri.release.conf.json; package.json, .github/workflows/ci.yml; test: Rust trong i18n.rs, settings.rs, library.rs; e2e/tests/languages.spec.ts (đổi sang de, ja, ru, số nhiều, ngày, bảng lệnh, tải chậm), shell.spec.ts, first-run.spec.ts, e2e/app/smoke.test.mjs (đặt sẵn tiếng Việt).
   - Trợ lý AI hỏi lại người dùng giữa chừng; người dùng giành quyền điều khiển profile rồi trả lại. (XONG 23/12/2026) Công cụ ask_user (câu gợi ý, chờ mặc định 10 phút, tối đa 120; hết giờ, bỏ qua, Dừng đều trả kết quả rõ cho mô hình) và request_takeover (cả MCP); người dùng giành quyền ở ô chat, khung chi tiết profile hoặc API: trợ lý dừng trước thao tác trình duyệt tiếp theo trên profile đó (không chạy thao tác đã định), MCP bị từ chối; trả quyền kèm ghi chú, trợ lý nhận ghi chú và ảnh chụp trang mới; đóng profile cũng trả quyền; Dừng chạy được ở mọi trạng thái; hết lượt thì xóa câu hỏi và quyền giành trong cuộc trò chuyện đó; nhãn trên dòng profile; gọi người dùng bằng tiếng kêu, thông báo, hiện cửa sổ và nhấp nháy thanh tác vụ (chưa có thông báo hệ điều hành); trạng thái chỉ trong bộ nhớ. ask_user không có qua MCP (máy chủ trả JSON thường, không có elicitation). API GET /api/v1/agent/handoff, POST /api/v1/agent/questions/{id}/answer, POST /api/v1/profiles/{id}/take-control, /return-control; SDK agentHandoff/answerQuestion/dismissQuestion/takeControl/returnControl. File: engine/src/agent.ts, agentBrowser.ts, main.ts, src-tauri/src/automation/handoff.rs (mới), agent.rs, tools.rs, commands.rs, src-tauri/src/api/routes.rs, api/mod.rs, lib.rs, src/lib/agent.ts, src/lib/automation.ts, src/components/automation/Handoff.tsx (mới), AgentView.tsx, AutomationPage.tsx, App.tsx, ProfilesPage.tsx, ProfileDetails.tsx, sdk/; test: engine/src/test/agent-handoff.test.ts, Rust trong handoff.rs và tools.rs, e2e/tests/agent-handoff.spec.ts, e2e/functional/agent-handoff.test.mjs (và automation-api, automation-agent).
M3. (XONG 28/12/2026) Rà các tùy chọn của camoucore chưa đưa ra giao diện (bắt đầu 24/12/2026).
   - Đã có sẵn trên giao diện hoặc ứng dụng tự quyết: os, locale, geoip, screen, window, cpu, fingerprint/preset, canvas_noise, block_webrtc/images/webgl, addons, exclude_addons (uBlock), humanize, proxy, headless, executable/browser, pin_cpu_cores (luôn bật), config (giá trị đặt tay), telemetry (Cài đặt, mặc định tắt), passthrough.
   - (XONG 24/12/2026) allow_addon_new_tab: công tắc "Cho extension mở tab", mặc định bật (trước đây extension không tự mở được tab hay cửa sổ). disable_coop: công tắc, mặc định tắt. show_cursor (Camouwolf): công tắc. args, firefox_user_prefs/chromium_prefs: mục Nâng cao (tham số dòng lệnh, pref JSON); bỏ qua những gì điều khiển proxy, DNS, WebRTC, thư mục dữ liệu, cổng gỡ lỗi, headless, nạp extension (engine/src/extras.ts, form báo ngay); pref của ứng dụng thắng pref của người dùng. File: engine/src/extras.ts (mới), launch.ts, src-tauri/src/profiles/launcher.rs, src/lib/profiles.ts, FingerprintFields.tsx, 11 file ngôn ngữ; test: engine/src/test/extras.test.ts, e2e/tests/profile-advanced.spec.ts, e2e/functional/profile-advanced.test.mjs (trình duyệt thật: pref đến trang, pref WebRTC bị bỏ, tham số proxy bị bỏ, extension mở tab khi bật và không mở khi tắt, COOP).
   - enable_cache: không cần (Camoucat bản hiện tại để bộ nhớ đệm theo mặc định Firefox; Camouwolf bật sẵn).
   - (XONG 24/12/2026) webgl_config: ô "GPU" trong thẻ Vân tay (khi đã chọn một hệ điều hành và nguồn là ngẫu nhiên): danh sách GPU fpgen đã ghi nhận cho engine và hệ điều hành đó (Camoucat firefoxGpus: Windows 11, macOS 5, Linux 15; Camouwolf chromeGpus: 223, 31, 80), áp dụng khi tạo hoặc tạo lại vân tay; Camouwolf vẽ cả máy từ GPU đó, Camoucat vẽ WebGL cho GPU đó; GPU đã chọn thay cho nhóm "gpu" khi tạo lại có giữ. RPC fingerprint.gpus. File: engine/src/fingerprint.ts, main.ts, src-tauri/src/engine.rs, profiles/mod.rs, src/lib/ipc.ts, profiles.ts, FingerprintFields.tsx, 11 file ngôn ngữ; test: e2e/tests/profile-advanced.spec.ts, e2e/functional/profile-advanced.test.mjs (trang web đọc đúng GPU đã chọn trên cả hai engine).
   - (XONG 26/12/2026) headless="virtual" cho Camouwolf trên Linux: profile mở ẩn chạy có cửa sổ trên Xvfb riêng (engine tự tạo VirtualDisplay, launchOptions cỡ màn hình theo vân tay, tắt khi phiên kết thúc kể cả buộc dừng hoặc mở lỗi). Cài đặt "Chạy ẩn trên màn hình ảo", bật sẵn, chỉ hiện trên Linux; không có Xvfb thì chạy headless và ghi cảnh báo một lần. Gói .deb/.rpm khuyến nghị xvfb / xorg-x11-server-Xvfb. Camoucat không cần: camoucore đã bỏ dần màn hình ảo cho Camoucat vì headless của bản build hiện tại trông như cửa sổ thật. Test: e2e/functional/hidden-display.test.mjs (5/5), settings.spec.ts.
   - (XONG 28/12/2026) fonts/custom_fonts_only: ô Font thêm + "Chỉ dùng các font này" (thẻ Vân tay, chỉ Camoucat): app đặt thẳng config.fonts (gộp vào danh sách đã giữ, hoặc thay hẳn), không dùng tùy chọn fonts/custom_fonts_only của camoucore (fonts thay cả danh sách; custom_fonts_only tắt font đóng gói nên trang không thấy font nào). Camouwolf vẽ mọi font đóng gói bất kể danh sách (đã thử với trình duyệt thật) nên không có ô này. Cả hai nhân không đọc font của máy thật. display_profile (ICC, Camoucat): chọn file .icc/.icm, lưu trong profile (tối đa 512 KB, kiểm tra "acsp"), engine đưa byte cho camoucore. Kèm sửa: extraArgs/extraPrefs xóa trong form không được lưu (gộp từng khóa) — form gửi null, extraPrefs/displayProfile được thay cả cụm.
   - M3 xong.
   - Không làm: proxy_dns "doh" (chưa bản Camoucat nào hỗ trợ), ff_version/chrome_version (giả phiên bản khác bản thật, camoucore cảnh báo lộ), instant_animations (trang đọc được), main_world_eval (Camouwolf không có; kịch bản đã chạy được trong trang), geoip_db (ứng dụng tự quản cơ sở dữ liệu GeoIP), debug, i_know_what_im_doing, allow_os_mismatch.

---

Không đưa vào kế hoạch, vì chỉ có trong Donut và không liên quan đến Camoucat:
- Các phần riêng của Wayfern: điều khoản Wayfern, persona Wayfern
- Bản quyền thương mại, dùng thử và thanh toán của Donut
- Các dịch vụ đám mây của Donut (trong J sẽ thay bằng máy chủ tự dựng)
