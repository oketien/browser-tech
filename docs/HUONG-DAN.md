# Hướng dẫn sử dụng Camou Manager

Tài liệu này dành cho người dùng Camou Manager bản 0.1.0 trên Windows, macOS và Linux: người quản lý nhiều tài khoản trình duyệt cho quảng cáo, bán hàng, mạng xã hội. Bạn không cần biết lập trình. Phần dành cho lập trình viên (API, SDK) chỉ giới thiệu ngắn và chỉ tới chỗ có code mẫu trong ứng dụng.

Cách đọc tài liệu:

- Tên trang, nút, menu, thẻ và ô nhập được in đậm, viết đúng như trên giao diện tiếng Việt.
- Dấu → nghĩa là bấm lần lượt, ví dụ **Cài đặt** → **Đồng bộ**.
- Phím tắt ghi Ctrl là cho Windows và Linux. Trên macOS dùng ⌘ (Command) thay cho Ctrl.
- Chữ N trong tên nút (ví dụ "Tạo N profile") là con số ứng dụng tự điền.

## Mục lục

1. [Giới thiệu](#1-giới-thiệu)
   - [Camou Manager làm được gì](#camou-manager-làm-được-gì) · [Những điều cần biết trước](#những-điều-cần-biết-trước) · [Thuật ngữ dùng trong tài liệu](#thuật-ngữ-dùng-trong-tài-liệu)
2. [Tải và cài ứng dụng](#2-tải-và-cài-ứng-dụng)
   - [Chọn bộ cài phù hợp](#chọn-bộ-cài-phù-hợp) · [Cài trên Windows](#cài-trên-windows) · [Cài trên macOS](#cài-trên-macos) · [Cài trên Linux](#cài-trên-linux) · [Lần đầu mở ứng dụng](#lần-đầu-mở-ứng-dụng) · [Tải nhân trình duyệt](#tải-nhân-trình-duyệt) · [Tải cơ sở dữ liệu GeoIP](#tải-cơ-sở-dữ-liệu-geoip)
3. [Làm quen với giao diện](#3-làm-quen-với-giao-diện)
   - [Thanh bên và thanh tiêu đề](#thanh-bên-và-thanh-tiêu-đề) · [Bảng lệnh nhanh](#bảng-lệnh-nhanh) · [Đổi phím tắt](#đổi-phím-tắt) · [Sáng, tối, màu và cỡ chữ](#sáng-tối-màu-và-cỡ-chữ) · [Đổi ngôn ngữ](#đổi-ngôn-ngữ) · [Khay hệ thống và chạy ngầm](#khay-hệ-thống-và-chạy-ngầm) · [Âm thanh, mẹo và có gì mới](#âm-thanh-mẹo-và-có-gì-mới)
4. [Profile](#4-profile)
   - [Tạo profile đầu tiên](#tạo-profile-đầu-tiên) · [Các thẻ trong form profile](#các-thẻ-trong-form-profile) · [Tạo nhiều profile cùng lúc](#tạo-nhiều-profile-cùng-lúc) · [Dùng mẫu profile](#dùng-mẫu-profile) · [Sửa, đổi tên và đổi nhân](#sửa-đổi-tên-và-đổi-nhân) · [Sửa hàng loạt](#sửa-hàng-loạt) · [Nhân bản profile](#nhân-bản-profile) · [Nhóm, trạng thái, thẻ, ghim và ghi chú](#nhóm-trạng-thái-thẻ-ghim-và-ghi-chú) · [Tìm, lọc, sắp xếp và chọn cột](#tìm-lọc-sắp-xếp-và-chọn-cột) · [Mở, đóng và buộc dừng](#mở-đóng-và-buộc-dừng) · [Mở nhiều profile một lúc](#mở-nhiều-profile-một-lúc) · [Theo dõi profile đang chạy](#theo-dõi-profile-đang-chạy) · [Lịch sử hoạt động](#lịch-sử-hoạt-động) · [Thùng rác](#thùng-rác) · [Khóa profile bằng mật khẩu](#khóa-profile-bằng-mật-khẩu) · [Mã 2FA](#mã-2fa) · [Profile tạm và xóa dữ liệu khi đóng](#profile-tạm-và-xóa-dữ-liệu-khi-đóng) · [Bookmark dùng chung cho cả nhóm](#bookmark-dùng-chung-cho-cả-nhóm) · [Xuất và nhập profile](#xuất-và-nhập-profile) · [Sao lưu và khôi phục toàn bộ](#sao-lưu-và-khôi-phục-toàn-bộ) · [Nhập từ trình duyệt hoặc công cụ khác](#nhập-từ-trình-duyệt-hoặc-công-cụ-khác)
5. [Vân tay](#5-vân-tay)
   - [Vân tay là gì](#vân-tay-là-gì) · [Chọn hệ điều hành giả lập](#chọn-hệ-điều-hành-giả-lập) · [Màn hình, CPU và nguồn vân tay](#màn-hình-cpu-và-nguồn-vân-tay) · [Chọn GPU, font và profile màu](#chọn-gpu-font-và-profile-màu) · [Đặt tay từng thông số](#đặt-tay-từng-thông-số) · [Kiểm tra vân tay](#kiểm-tra-vân-tay) · [Tạo vân tay mới và giữ lại một phần](#tạo-vân-tay-mới-và-giữ-lại-một-phần) · [Các tùy chọn riêng tư](#các-tùy-chọn-riêng-tư) · [Tham số và tùy chọn nâng cao](#tham-số-và-tùy-chọn-nâng-cao)
6. [Proxy và VPN](#6-proxy-và-vpn)
   - [Các loại proxy và VPN được hỗ trợ](#các-loại-proxy-và-vpn-được-hỗ-trợ) · [Gắn proxy cho một profile](#gắn-proxy-cho-một-profile) · [Nhập danh sách proxy](#nhập-danh-sách-proxy) · [Kiểm tra proxy](#kiểm-tra-proxy) · [Gán proxy cho nhiều profile](#gán-proxy-cho-nhiều-profile) · [Xoay IP](#xoay-ip) · [Xuất danh sách proxy](#xuất-danh-sách-proxy) · [Múi giờ, ngôn ngữ và vị trí theo proxy](#múi-giờ-ngôn-ngữ-và-vị-trí-theo-proxy) · [Tránh lộ IP thật](#tránh-lộ-ip-thật) · [Chặn mở profile khi không có proxy](#chặn-mở-profile-khi-không-có-proxy)
7. [Extension](#7-extension)
   - [Thêm extension vào kho](#thêm-extension-vào-kho) · [Gán extension cho profile hoặc nhóm](#gán-extension-cho-profile-hoặc-nhóm) · [Cập nhật extension](#cập-nhật-extension) · [Extension có thể làm lộ IP](#extension-có-thể-làm-lộ-ip) · [Giới hạn theo nhân](#giới-hạn-theo-nhân)
8. [Cookie và dữ liệu trang](#8-cookie-và-dữ-liệu-trang)
   - [Xem và sửa cookie](#xem-và-sửa-cookie) · [Nhập cookie](#nhập-cookie) · [Xuất cookie](#xuất-cookie) · [Sao chép cookie sang profile khác](#sao-chép-cookie-sang-profile-khác) · [Kiểm tra đăng nhập](#kiểm-tra-đăng-nhập) · [Nuôi cookie](#nuôi-cookie) · [Sửa localStorage và IndexedDB](#sửa-localstorage-và-indexeddb)
9. [Tự động hóa](#9-tự-động-hóa)
   - [Các thẻ của trang Tự động hóa](#các-thẻ-của-trang-tự-động-hóa) · [Ghi một kịch bản](#ghi-một-kịch-bản) · [Sửa các bước](#sửa-các-bước) · [Dùng biến](#dùng-biến) · [Chạy kịch bản trên nhiều profile](#chạy-kịch-bản-trên-nhiều-profile) · [Bảng dữ liệu](#bảng-dữ-liệu) · [Hẹn lịch chạy](#hẹn-lịch-chạy) · [Xem lịch sử chạy](#xem-lịch-sử-chạy) · [Trợ lý AI](#trợ-lý-ai) · [API cục bộ, Playwright và Puppeteer](#api-cục-bộ-playwright-và-puppeteer) · [SDK và máy chủ MCP](#sdk-và-máy-chủ-mcp)
10. [Xem trực tiếp, chia sẻ phiên, đồng bộ thao tác](#10-xem-trực-tiếp-chia-sẻ-phiên-đồng-bộ-thao-tác)
    - [Xem màn hình profile](#xem-màn-hình-profile) · [Chia sẻ phiên qua link](#chia-sẻ-phiên-qua-link) · [Đồng bộ thao tác giữa các profile](#đồng-bộ-thao-tác-giữa-các-profile)
11. [Đồng bộ và Team](#11-đồng-bộ-và-team)
    - [Camou Sync là gì](#camou-sync-là-gì) · [Tạo tài khoản và đồng bộ lần đầu](#tạo-tài-khoản-và-đồng-bộ-lần-đầu) · [Thêm máy thứ hai](#thêm-máy-thứ-hai) · [Chọn những gì được đồng bộ](#chọn-những-gì-được-đồng-bộ) · [Mở profile khi dùng nhiều máy](#mở-profile-khi-dùng-nhiều-máy) · [Xung đột, lịch sử và điểm khôi phục](#xung-đột-lịch-sử-và-điểm-khôi-phục) · [Bảo vệ tài khoản đồng bộ](#bảo-vệ-tài-khoản-đồng-bộ) · [Quản trị máy chủ đồng bộ](#quản-trị-máy-chủ-đồng-bộ) · [Làm việc nhóm với Team](#làm-việc-nhóm-với-team)
12. [Cài đặt và bảo mật](#12-cài-đặt-và-bảo-mật)
    - [Các mục trong trang Cài đặt](#các-mục-trong-trang-cài-đặt) · [Cập nhật ứng dụng](#cập-nhật-ứng-dụng) · [Đặt làm trình duyệt mặc định](#đặt-làm-trình-duyệt-mặc-định) · [Két mã hóa](#két-mã-hóa) · [Nhật ký và báo cáo lỗi](#nhật-ký-và-báo-cáo-lỗi) · [Thư mục dữ liệu](#thư-mục-dữ-liệu) · [Chế độ cầm tay](#chế-độ-cầm-tay) · [Sao lưu định kỳ](#sao-lưu-định-kỳ)
13. [Câu hỏi thường gặp và xử lý sự cố](#13-câu-hỏi-thường-gặp-và-xử-lý-sự-cố)
    - [Bộ máy không khởi động](#bộ-máy-không-khởi-động) · [Mở ứng dụng mà không thấy cửa sổ](#mở-ứng-dụng-mà-không-thấy-cửa-sổ) · [Tải trình duyệt bị lỗi](#tải-trình-duyệt-bị-lỗi) · [Profile không mở được](#profile-không-mở-được) · [Proxy chết hoặc không vào được web](#proxy-chết-hoặc-không-vào-được-web) · [Profile bị khóa hoặc quên mật khẩu](#profile-bị-khóa-hoặc-quên-mật-khẩu) · [Profile đang mở trên máy khác](#profile-đang-mở-trên-máy-khác) · [Kiểm tra vân tay báo lệch](#kiểm-tra-vân-tay-báo-lệch) · [Nhập cookie rồi mà chưa đăng nhập](#nhập-cookie-rồi-mà-chưa-đăng-nhập) · [Lịch chạy hoặc robot không chạy](#lịch-chạy-hoặc-robot-không-chạy) · [Không thấy bản cập nhật](#không-thấy-bản-cập-nhật) · [Linux báo Camouwolf chạy không sandbox](#linux-báo-camouwolf-chạy-không-sandbox) · [Gửi báo cáo lỗi](#gửi-báo-cáo-lỗi)
14. [Phím tắt mặc định](#14-phím-tắt-mặc-định)

## 1. Giới thiệu

### Camou Manager làm được gì

Camou Manager là ứng dụng máy tính để tạo và quản lý nhiều profile trình duyệt. Mỗi profile giống như một máy tính riêng: có vân tay trình duyệt, proxy, cookie, extension và dữ liệu riêng, không lẫn với profile khác. Bạn có thể:

- Đăng nhập nhiều tài khoản quảng cáo, shop, mạng xã hội cùng lúc, mỗi tài khoản một profile.
- Gắn mỗi profile một proxy hoặc VPN để mỗi tài khoản ra internet bằng một IP khác.
- Giữ đăng nhập lâu dài nhờ cookie lưu trong từng profile, chuyển cookie giữa các profile.
- Tự động hóa việc lặp lại (đăng nhập, điền form, lấy dữ liệu) trên nhiều profile, theo lịch.
- Đồng bộ profile giữa các máy và chia profile cho đồng đội qua máy chủ Camou Sync do bạn tự chạy.

Ứng dụng có hai nhân trình duyệt. Mỗi profile chọn một nhân:

| Nhân | Nền | Hợp với |
|---|---|---|
| Camouwolf | Chromium (giống Chrome) | Extension của Chrome, Puppeteer và các công cụ tự động hóa phổ biến |
| Camoucat | Firefox | Extension của Firefox, có sẵn vân tay của nhiều máy thật, giả được mọi hệ điều hành |

### Những điều cần biết trước

- Không công cụ nào bảo đảm trang web không nhận ra bạn. Camou Manager giúp mỗi profile nhất quán và tách biệt, nhưng kết quả còn tùy chất lượng proxy, cách bạn dùng tài khoản và chính sách của từng trang. Hãy tuân thủ điều khoản của các trang bạn dùng.
- Profile, cookie và cài đặt nằm trên máy bạn. Chúng chỉ rời máy khi bạn bật đồng bộ hoặc chia sẻ phiên qua link (qua máy chủ Camou Sync của bạn, đã mã hóa trước khi gửi), dùng Trợ lý AI (tới nhà cung cấp mô hình bạn chọn) hoặc tự xuất ra file.
- Ứng dụng có kết nối internet để tải nhân trình duyệt, công cụ mạng, extension, cơ sở dữ liệu GeoIP, kiểm tra proxy và kiểm tra cập nhật. Telemetry của camoucore (thành phần điều khiển trình duyệt) tắt sẵn.
- Bản 0.1.0 là bản đầu tiên, được kiểm thử chủ yếu trên Linux. Bộ cài Windows và macOS chưa có chữ ký số nên hệ điều hành sẽ cảnh báo khi cài, và chưa được kiểm thử trên máy Windows, Mac thật. Gặp lỗi, hãy [gửi báo cáo lỗi](#gửi-báo-cáo-lỗi).

### Thuật ngữ dùng trong tài liệu

| Thuật ngữ | Nghĩa |
|---|---|
| Profile | Một trình duyệt riêng với dữ liệu riêng. Một số trang của ứng dụng gọi là "hồ sơ". |
| Nhân trình duyệt | Trình duyệt chạy profile: Camouwolf (Chromium) hoặc Camoucat (Firefox). |
| Vân tay (fingerprint) | Các thông số trang web đọc được từ trình duyệt: hệ điều hành, màn hình, card đồ họa, font chữ, số nhân CPU… Mỗi profile có một bộ riêng, giữ nguyên qua các lần mở. |
| Proxy | Máy trung gian mà profile đi qua để vào internet. Trang web thấy IP của proxy thay vì IP thật của bạn. |
| VPN | Đường hầm mã hóa tới máy chủ VPN. Ở đây VPN (WireGuard, AmneziaWG) được dùng như proxy, theo từng profile. |
| IP ra | Địa chỉ IP trang web nhìn thấy khi profile đi qua proxy. |
| Cookie | Mẩu dữ liệu trang web lưu trong trình duyệt để nhớ đăng nhập, giỏ hàng, cài đặt. Có cookie là có phiên đăng nhập. |
| Profile tạm | Profile không giữ lại gì: dữ liệu bị xóa mỗi khi đóng trình duyệt. |
| Extension | Tiện ích gắn thêm vào trình duyệt: chặn quảng cáo, ví tiền điện tử, quản lý mật khẩu… |
| GeoIP | Cơ sở dữ liệu đổi một IP thành quốc gia, múi giờ, ngôn ngữ và vị trí gần đúng. |
| Bộ máy | Phần chạy nền của ứng dụng (dùng Node.js) để mở và điều khiển trình duyệt. |
| Kịch bản | Chuỗi thao tác trên trang web được ghi lại để chạy lại trên nhiều profile. |

## 2. Tải và cài ứng dụng

### Chọn bộ cài phù hợp

Tải bộ cài ở trang phát hành (Releases) của Camou Manager:

| Máy của bạn | File cần tải | Ghi chú |
|---|---|---|
| Windows 64-bit | File có đuôi `-setup.exe` | Cài cho tài khoản Windows đang dùng, không cần quyền quản trị. Trình cài có đủ 11 ngôn ngữ của ứng dụng. |
| Windows 64-bit, cài qua công cụ quản lý máy | File `.msi` | |
| macOS 13.5 trở lên, chip Apple (M1, M2…) | File `.dmg` bản Apple Silicon | |
| macOS 13.5 trở lên, chip Intel | File `.dmg` bản Intel | |
| Ubuntu, Debian và bản tương tự | File `.deb` | Kèm hồ sơ AppArmor cho Camouwolf |
| Fedora và các bản dùng gói `.rpm` | File `.rpm` | |
| Linux bất kỳ, không muốn cài | File `.AppImage` | Chạy thẳng, không cần cài |

Bản Linux là bản 64-bit, chạy trên Ubuntu 22.04 hoặc mới hơn (hay bản phân phối tương đương).

Muốn chắc file tải về không bị sửa: tính mã SHA-256 của file (Windows: `certutil -hashfile <tên file> SHA256`; macOS: `shasum -a 256 <tên file>`; Linux: `sha256sum <tên file>`) rồi so với dòng tương ứng trong file `SHA256SUMS.txt` của bản phát hành.

### Cài trên Windows

1. Mở file `-setup.exe` vừa tải.
2. Nếu Windows hiện "Windows protected your PC" (SmartScreen): bộ cài chưa có chữ ký số nên Windows cảnh báo. Bấm "More info" rồi "Run anyway" (Windows tiếng Việt hiện tên tương ứng).
3. Chọn ngôn ngữ của trình cài, làm theo các bước.
4. Mở Camou Manager từ menu Start.

### Cài trên macOS

1. Xem máy dùng chip gì: menu Apple → "About This Mac". Dòng "Chip" ghi Apple M… là Apple Silicon; dòng "Processor" ghi Intel là Intel.
2. Mở file `.dmg`, kéo Camou Manager vào thư mục Applications.
3. Mở Camou Manager. Lần đầu macOS chặn vì ứng dụng chưa được Apple ký. Vào "System Settings" → "Privacy & Security", kéo xuống, bấm "Open Anyway" rồi mở lại ứng dụng.
4. Nếu macOS báo ứng dụng bị hỏng ("damaged"), mở Terminal, chạy lệnh dưới đây rồi mở lại:

```
xattr -dr com.apple.quarantine "/Applications/Camou Manager.app"
```

Trên máy Mac, nhân Camouwolf chỉ giả được macOS. Muốn profile hiện ra như Windows hoặc Linux, dùng nhân Camoucat (xem [Chọn hệ điều hành giả lập](#chọn-hệ-điều-hành-giả-lập)).

### Cài trên Linux

File `.deb` (Ubuntu, Debian):

1. Mở Terminal ở thư mục chứa file.
2. Chạy `sudo apt install ./<tên file>.deb`. Lệnh này cài luôn các thư viện cần thiết.
3. Mở Camou Manager từ menu ứng dụng.

File `.rpm` (Fedora…): chạy `sudo dnf install ./<tên file>.rpm`.

File `.AppImage`:

1. Cho phép chạy file: chuột phải → Properties → Permissions, bật cho phép chạy như chương trình; hoặc chạy `chmod +x <tên file>.AppImage`.
2. Bấm đúp để chạy.

Lưu ý về sandbox trên Ubuntu 23.10 trở lên. Sandbox là lớp cách ly trang web với máy của bạn. Các bản Ubuntu mới chặn một tính năng (user namespace) mà sandbox của Chromium cần. Gói `.deb` kèm hồ sơ AppArmor để Camouwolf vẫn dùng được sandbox, nhưng hồ sơ này chỉ áp dụng cho trình duyệt nằm trong thư mục dữ liệu mặc định (`~/.local/share/dev.camoumanager.desktop`). Với AppImage, `.rpm`, chế độ cầm tay hoặc thư mục dữ liệu khác, trên hệ thống chặn user namespace, Camouwolf vẫn chạy nhưng không có sandbox; ứng dụng tự nhận ra và ghi cảnh báo vào **Nhật ký**. Ở bản 0.1.0, hồ sơ AppArmor chưa được thử trên máy Ubuntu thật.

### Lần đầu mở ứng dụng

Lần đầu mở, hộp thoại "Chào mừng đến Camou Manager" dẫn bạn qua 4 bước:

1. **Chọn ngôn ngữ** (11 ngôn ngữ, chọn sẵn theo ngôn ngữ của máy, xem [Đổi ngôn ngữ](#đổi-ngôn-ngữ)) và **Chọn giao diện** (**Theo hệ thống**, **Sáng**, **Tối**).
2. Giới thiệu hai nhân trình duyệt.
3. Thao tác nhanh: bảng lệnh mở bằng Ctrl+K.
4. Chạy ngầm ở khay hệ thống.

Bấm **Tiếp** để sang bước sau, **Quay lại** để lùi, **Bỏ qua** để đóng, **Bắt đầu** ở bước cuối. Xem lại bất cứ lúc nào: **Cài đặt** → **Chung** → **Xem lại hướng dẫn** → **Mở**.

Sau đó, làm ba việc theo thứ tự: [tải nhân trình duyệt](#tải-nhân-trình-duyệt), [tải GeoIP](#tải-cơ-sở-dữ-liệu-geoip), [tạo profile đầu tiên](#tạo-profile-đầu-tiên).

### Tải nhân trình duyệt

Profile chỉ mở được khi đã cài nhân trình duyệt của nó.

1. Bấm **Trình duyệt** trên thanh bên (Ctrl+6).
2. Đợi dòng "Đang khởi động bộ máy…" biến mất. Trên máy yếu hoặc đang bận, lần đầu có thể mất một đến hai phút.
3. Ở thẻ Camouwolf hoặc Camoucat, bấm **Tải bản mới nhất**. Muốn chọn phiên bản khác, bấm **Tải về** rồi chọn trong danh sách (bật **Hiện bản thử nghiệm** để thấy cả bản alpha, beta).
4. Theo dõi tiến độ: tải, kiểm tra SHA-256 (đối chiếu file với mã nhà phát hành công bố), giải nén. Có thể hủy giữa chừng.
5. Bấm **Đặt làm mặc định** ở nhân bạn dùng nhiều nhất. Nhân đó có nhãn **Mặc định cho hồ sơ mới**.

Nên cài cả hai nhân nếu định dùng cả hai. Có thể cài nhiều phiên bản của một nhân. Ở mỗi phiên bản đã cài:

- Nút ngôi sao có chú thích **Dùng phiên bản này cho mọi hồ sơ chưa chọn phiên bản riêng**: chọn phiên bản mặc định. Mọi profile không chọn phiên bản riêng, kể cả profile đã có, mở bằng bản này từ lần mở sau. Nếu bản này cũ hơn bản đã mở profile lần trước, profile vẫn mở được và ứng dụng báo một lần; muốn giữ bản cũ cho một profile, hãy chọn phiên bản trong cài đặt của profile đó.
- **Kiểm tra tệp**: kiểm tra bản cài còn đủ tệp và nội dung không bị thay đổi (so mã SHA-256 từng tệp). Bản cài từ phiên bản ứng dụng cũ hơn chỉ so được kích thước; bấm **Sửa (tải lại)** một lần để có mã băm.
- **Sửa (tải lại)**: tải lại bản bị lỗi, ví dụ khi có nhãn **Hỏng** hoặc **Chưa xác minh**, hoặc khi mở profile báo bản trình duyệt bị hỏng.
- **Mở thư mục** và **Gỡ**. Gỡ một phiên bản thì profile đang chọn nó sẽ dùng bản mặc định của nhân. Bản đang có profile mở trên đó thì không gỡ hay sửa được: hãy đóng profile trước.

Khi có bản mới, thẻ của nhân hiện dòng báo và nút **Cập nhật**. Bấm **Kiểm tra bản mới** để kiểm tra ngay. Các tùy chọn tự tải bản mới nằm ở **Cài đặt** → **Trình duyệt và GeoIP** (nút **Tùy chọn** trên trang này dẫn tới đó).

Thẻ **Công cụ mạng** trên cùng trang có Xray (cho link V2Ray/Xray và WireGuard) và wireproxy (cho AmneziaWG). Ứng dụng tự tải chúng lần đầu một profile cần đến; bạn cũng có thể bấm **Cài** trước.

### Tải cơ sở dữ liệu GeoIP

GeoIP giúp profile tự lấy múi giờ, ngôn ngữ và vị trí khớp với IP của proxy. Thiếu GeoIP, các giá trị để **Tự động** sẽ lấy theo máy của bạn, dễ lệch với IP proxy.

1. Ở trang **Trình duyệt**, tìm thẻ **Cơ sở dữ liệu GeoIP**.
2. Bấm **Tải về**.
3. Muốn thử: nhập một IP (để trống là IP của máy này) rồi bấm **Tra cứu** để xem ngôn ngữ, múi giờ, tọa độ.

Tùy chọn **Tự cập nhật GeoIP** (bật sẵn, trong **Cài đặt** → **Trình duyệt và GeoIP**) cập nhật khi dữ liệu cũ hơn một tuần. Muốn cập nhật ngay, bấm **Cập nhật ngay**.

## 3. Làm quen với giao diện

### Thanh bên và thanh tiêu đề

Thanh bên trái có các trang:

| Trang | Dùng để |
|---|---|
| **Profile** | Tạo, sắp xếp, mở và quản lý profile |
| **Proxy** | Kho proxy và VPN dùng chung |
| **Extension** | Kho extension, gán cho profile hoặc nhóm |
| **Cookie** | Cookie, dữ liệu trang, kiểm tra đăng nhập, nuôi cookie |
| **Tự động hóa** | Kịch bản, Trợ lý AI, lịch chạy, bảng dữ liệu, API |
| **Trình duyệt** | Tải và cập nhật nhân trình duyệt, GeoIP, công cụ mạng |
| **Team** | Làm việc nhóm và phiên chia sẻ (cần đăng nhập đồng bộ) |

Phía dưới thanh bên có trạng thái đồng bộ (khi đã đăng nhập Camou Sync), **Nhật ký**, **Phím tắt**, **Cài đặt** và số phiên bản. Bấm **Thu gọn thanh bên** để chỉ còn biểu tượng; bấm **Mở rộng thanh bên** để mở lại (Ctrl+B).

Thanh tiêu đề trên cùng có ô "Tìm lệnh…" để mở bảng lệnh nhanh, nhãn "Có bản cập nhật" kèm số phiên bản khi có bản mới (bấm vào để tới phần cập nhật), và các nút **Thu nhỏ**, **Phóng to**, **Đóng** cửa sổ.

### Bảng lệnh nhanh

Nhấn Ctrl+K ở bất cứ đâu, hoặc bấm ô "Tìm lệnh…". Gõ vài chữ của tên trang hoặc tên lệnh, dùng phím mũi tên để chọn, Enter để chạy, Esc để đóng. Lệnh chia làm ba nhóm:

- **Đi tới**: các trang của ứng dụng.
- **Thao tác**: **Tạo profile mới**, **Đổi sáng/tối**, **Thu gọn/mở rộng thanh bên**, **Phóng to giao diện**, **Thu nhỏ giao diện**, **Cỡ giao diện mặc định**.
- **Ứng dụng**: **Kiểm tra cập nhật**, **Xuất báo cáo lỗi**, **Mở thư mục dữ liệu**, **Xem có gì mới**, **Xem lại hướng dẫn**, **Ẩn xuống khay**, **Thoát ứng dụng**.
- **Ngôn ngữ**: chỉ hiện khi đã gõ chữ. Gõ tên ngôn ngữ (bằng chính ngôn ngữ đó, như "Deutsch", hoặc tên tiếng Anh, như "German") rồi Enter để đổi ngay.

### Đổi phím tắt

1. Mở trang **Phím tắt** (thanh bên, hoặc Ctrl+/).
2. Bấm vào phím tắt muốn đổi rồi nhấn tổ hợp phím mới. Esc để hủy, Backspace để xóa phím tắt đó.
3. Nếu trùng với lệnh khác, dòng đó báo "Trùng với" kèm tên lệnh bị trùng.
4. **Đặt lại tất cả** đưa mọi phím tắt về mặc định.

Phím tắt phải có Ctrl (⌘ trên macOS) hoặc Alt đi kèm; riêng F1 đến F12 dùng một mình được. Bảng phím mặc định ở [mục 14](#14-phím-tắt-mặc-định).

### Sáng, tối, màu và cỡ chữ

**Cài đặt** → **Giao diện**:

- **Chế độ màu**: **Theo hệ thống**, **Sáng** hoặc **Tối**. Đổi nhanh bằng Ctrl+Shift+L.
- **Màu chủ đạo**: chọn một màu có sẵn hoặc tự chọn màu. Mặc định là màu xanh dương.
- **Cỡ giao diện**: từ 80% đến 140%. Phím nhanh: Ctrl+= (to hơn), Ctrl+- (nhỏ hơn), Ctrl+0 (về mặc định).

### Đổi ngôn ngữ

**Cài đặt** → **Chung** → **Ngôn ngữ**: chọn một trong 11 ngôn ngữ, mỗi ngôn ngữ ghi bằng chính tiếng của nó: Tiếng Việt, English, Deutsch (Đức), Español (Tây Ban Nha), Français (Pháp), 日本語 (Nhật), 한국어 (Hàn), Português (Brasil), Русский (Nga), Türkçe (Thổ Nhĩ Kỳ), 简体中文 (Trung giản thể). Giao diện đổi ngay, không cần mở lại ứng dụng.

Ngôn ngữ áp dụng cho giao diện, menu ở khay hệ thống, tin báo khi lịch chạy xong (Slack, Telegram, webhook), cách ghi ngày giờ và số (ví dụ 23.12.2026 với tiếng Đức, 2026/12/23 với tiếng Nhật), thứ tự xếp tên profile, và tên, mô tả extension khi extension có bản dịch.

Cách khác: nhấn Ctrl+K rồi gõ tên ngôn ngữ, hoặc chọn ở bước đầu của hộp chào mừng. Lỡ chọn nhầm một tiếng không đọc được: ô chọn luôn ghi tên các ngôn ngữ bằng chính tiếng của chúng, nên vẫn tìm lại được "Tiếng Việt" (hoặc nhấn Ctrl+K, gõ "Tiếng Việt" rồi Enter).

Lần đầu mở, ứng dụng chọn sẵn ngôn ngữ theo máy: máy dùng một trong 11 ngôn ngữ trên thì theo ngôn ngữ đó (máy tiếng Đức mở bằng tiếng Đức, máy tiếng Anh mở bằng tiếng Anh); máy dùng ngôn ngữ khác (tiếng Ý, tiếng Thái…) thì dùng tiếng Anh; không đọc được ngôn ngữ của máy thì dùng tiếng Việt. Bản đã cài từ trước giữ nguyên ngôn ngữ đang dùng.

Vài điều cần biết:

- Tiếng Bồ Đào Nha là bản Brasil, tiếng Trung là chữ giản thể; máy đặt tiếng Bồ Đào Nha (Bồ Đào Nha) hay tiếng Trung phồn thể cũng được chọn sẵn hai bản này.
- Tên trạng thái có sẵn (Mới, Đang dùng, Đang nuôi, Bị khóa) được đặt theo ngôn ngữ lúc mở ứng dụng lần đầu và không tự đổi khi đổi ngôn ngữ sau đó; muốn đổi thì sửa tên trạng thái như bình thường.

### Khay hệ thống và chạy ngầm

Mặc định, bấm nút đóng cửa sổ thì Camou Manager thu xuống khay hệ thống (vùng biểu tượng cạnh đồng hồ) chứ không thoát. Nhờ vậy các profile đang mở, lịch chạy và robot nuôi cookie vẫn chạy tiếp. Ctrl+W cũng ẩn cửa sổ xuống khay.

Bấm vào biểu tượng ở khay để mở lại cửa sổ. Bấm chuột phải vào biểu tượng để mở menu: "Mở Camou Manager", danh sách "Profile đang chạy" (chọn một profile để xem chi tiết của nó), "Tạo profile mới", "Cài đặt" và "Thoát".

Thoát hẳn: chọn "Thoát" ở khay, hoặc nhấn Ctrl+Q. Khi thoát, ứng dụng đóng mọi trình duyệt đang mở trước, rồi mới tắt. Mở Camou Manager lần nữa khi nó đang chạy ngầm thì cửa sổ cũ hiện lên, không có bản thứ hai.

Các tùy chọn ở **Cài đặt** → **Khởi động và khay hệ thống**:

- **Hiện biểu tượng ở khay hệ thống**.
- **Đóng cửa sổ thì thu xuống khay**: tắt đi thì đóng cửa sổ là thoát hẳn. Chỉ có tác dụng khi biểu tượng khay đang hiện.
- **Tự khởi động cùng máy**: mở Camou Manager khi bạn đăng nhập vào máy.
- **Khi tự khởi động, chỉ hiện ở khay**: tự khởi động mà không bật cửa sổ.

Trên một số môi trường Linux (ví dụ GNOME không có tiện ích AppIndicator), biểu tượng khay có thể không hiện.

### Âm thanh, mẹo và có gì mới

- **Cài đặt** → **Chung** → **Âm thanh thông báo**: phát tiếng khi profile mở xong, gặp lỗi hoặc có thông báo. Chỉnh **Âm lượng**, bấm **Nghe thử**.
- **Hiện mẹo sử dụng**: bật hoặc tắt dòng "Mẹo" trên các trang. Trên dòng mẹo có **Mẹo khác** và **Ẩn mẹo này**. **Hiện lại các mẹo đã ẩn** đưa các mẹo đã ẩn trở lại.
- Sau mỗi lần cập nhật, hộp thoại "Có gì mới" liệt kê thay đổi. Xem lại: **Cài đặt** → **Cập nhật** → **Có gì mới**.

## 4. Profile

Hầu hết thao tác với profile nằm trong menu chuột phải của nó. Chọn nhiều profile rồi chuột phải để làm hàng loạt.

### Tạo profile đầu tiên

1. Kiểm tra đã cài ít nhất một nhân trình duyệt ([Tải nhân trình duyệt](#tải-nhân-trình-duyệt)).
2. Vào trang **Profile**, bấm **Tạo profile** (hoặc Ctrl+N).
3. Thẻ **Chung**: gõ **Tên** (để trống thì profile có tên "Profile"), chọn **Nhân trình duyệt**. Có thể chọn luôn **Nhóm**, **Trạng thái**, **Thẻ**.
4. Thẻ **Proxy**: chọn proxy đã lưu hoặc dán proxy (xem [Gắn proxy cho một profile](#gắn-proxy-cho-một-profile)). Chưa có proxy thì bỏ qua.
5. Thẻ **Vân tay**: chọn **Hệ điều hành giả lập** mà trang web sẽ thấy. Chưa rõ thì để mặc định.
6. Bấm **Tạo**. Profile mới hiện trong danh sách.
7. Bấm **Mở** ở dòng của profile. Cửa sổ trình duyệt riêng của profile hiện ra.

Mọi lựa chọn đều sửa lại được sau ([Sửa, đổi tên và đổi nhân](#sửa-đổi-tên-và-đổi-nhân)).

### Các thẻ trong form profile

| Thẻ | Nội dung |
|---|---|
| **Chung** | **Tên**, **Số lượng**, **Nhân trình duyệt**, **Phiên bản** (để mặc định thì luôn dùng bản mặc định của nhân), **Nhóm**, **Trạng thái**, **Thẻ** (gõ rồi nhấn Enter), **Dùng mẫu** |
| **Proxy** | Không dùng proxy, chọn proxy đã lưu hoặc nhập tay; danh sách đi thẳng không qua proxy; xoay IP; chứng chỉ CA |
| **Vị trí và ngôn ngữ** | **Ngôn ngữ**, **Múi giờ**, **Vị trí**: **Tự động** (theo IP ra mỗi lần mở, cần GeoIP), **Tự đặt**, hoặc **Chặn** (riêng vị trí) |
| **Vân tay** | Hệ điều hành giả lập, màn hình, CPU, nguồn vân tay, GPU, giữ khi tạo lại, font thêm và profile màu (chỉ Camoucat), đặt tay thông số, kiểm tra vân tay |
| **Trang khởi động** | **Trang mở khi khởi động**, mỗi dòng một địa chỉ |
| **Riêng tư** | Chặn WebRTC, chặn ảnh, tắt WebGL, nhiễu canvas, chặn quảng cáo, DNS qua HTTPS, cho extension mở tab, mục **Nâng cao** (tham số dòng lệnh, pref), **Profile tạm**, **Xóa khi đóng**… |
| **Extension** | Tích chọn extension trong kho cho riêng profile này |
| **Mật khẩu** | Chỉ có khi tạo mới: đặt mật khẩu khóa profile |
| **Ghi chú** | Ghi chú có định dạng: đậm, tiêu đề, danh sách, danh sách việc, liên kết… |

Khi chọn **Tự đặt**:

- **Ngôn ngữ**: nhiều ngôn ngữ thì cách nhau bằng dấu phẩy, ví dụ `vi-VN, en-US`.
- **Múi giờ**: chọn trong danh sách, ví dụ `Asia/Ho_Chi_Minh`.
- **Vị trí**: nhập **Vĩ độ**, **Kinh độ**, **Sai số (m)**.

Chưa cài nhân đã chọn thì vẫn tạo được profile, nhưng phải cài trước khi mở (nút **Đến trang Trình duyệt**).

### Tạo nhiều profile cùng lúc

Ví dụ: tạo 120 profile tên `Shop-001` tới `Shop-120`.

1. Bấm **Tạo profile**.
2. Thẻ **Chung**: **Tên** gõ `Shop`, **Số lượng** gõ `120` (tối đa 500 một lần).
3. Ô mẫu tên hiện ra: gõ `{name}-{0n}`. Ô **bắt đầu từ** để `1`.
4. Chỉnh các thẻ khác như khi tạo một profile. Mọi profile nhận cùng cài đặt, nhưng mỗi cái một vân tay riêng.
5. Bấm nút "Tạo N profile". Thanh tiến độ hiện phía trên danh sách; bấm **Hủy** để dừng giữa chừng.

Các ký hiệu trong mẫu tên:

| Ký hiệu | Thay bằng | Ví dụ |
|---|---|---|
| `{name}` | Nội dung ô **Tên** | `Shop` |
| `{n}` | Số thứ tự | `1`, `2`, … `120` |
| `{0n}` | Số thứ tự có số 0 phía trước, dài bằng số cuối | `001`, `002`, … `120` |
| `{date}` | Ngày hôm nay, dạng năm-tháng-ngày | `2026-12-22` |

Để trống mẫu tên thì ứng dụng dùng `{name} {n}`. Mẫu không có `{n}` hay `{0n}` thì số thứ tự được thêm vào cuối tên.

Muốn mỗi profile một proxy khác nhau: tạo xong, chọn các profile mới rồi bấm **Proxy** trên thanh chọn (xem [Gán proxy cho nhiều profile](#gán-proxy-cho-nhiều-profile)), hoặc dùng **Sửa hàng loạt** → **Mỗi profile một proxy**.

### Dùng mẫu profile

Mẫu lưu sẵn một bộ cài đặt (nhân, proxy, ngôn ngữ, tùy chọn riêng tư, extension…) để tạo profile nhanh lần sau.

Lưu mẫu:

- Trong form tạo profile, chỉnh xong bấm **Lưu thành mẫu** và đặt tên mẫu.
- Hoặc nút **Thêm** (ba chấm, góc trên trang **Profile**) → **Mẫu profile** → **Mẫu mới**.

Dùng mẫu, một trong ba cách:

- Bấm mũi tên cạnh nút **Tạo profile** (**Tạo theo cách khác**) rồi chọn tên mẫu.
- Trong form tạo profile, thẻ **Chung** → **Dùng mẫu** → chọn mẫu.
- Trong danh sách **Mẫu profile**, bấm **Dùng** ở mẫu muốn dùng.

### Sửa, đổi tên và đổi nhân

- Sửa: bấm đúp vào dòng profile, hoặc chọn rồi nhấn Enter, hoặc chuột phải → **Sửa**. Xong bấm **Lưu**. Với profile đang mở, phần lớn thay đổi có hiệu lực từ lần mở sau; muốn đổi hệ điều hành giả lập hoặc nguồn vân tay thì phải đóng profile trước.
- Đổi tên: nhấn F2, hoặc chuột phải → **Đổi tên**, hoặc bấm vào tên ở khung chi tiết bên phải.
- Đổi nhân: chuột phải → **Đổi nhân trình duyệt** → chọn nhân → **Đổi nhân**. Mỗi profile nhận một vân tay mới hợp với nhân mới. Cookie và bookmark được chuyển sang nhân mới ở lần mở tới; lịch sử, mật khẩu đã lưu và extension của nhân cũ được giữ riêng trong thư mục profile.

Đổi **Nhân trình duyệt** ngay trong form sửa cũng tạo vân tay mới, nhưng dữ liệu duyệt web của nhân cũ không được chuyển sang. Muốn giữ đăng nhập, hãy dùng **Đổi nhân trình duyệt** ở menu chuột phải.

### Sửa hàng loạt

1. Chọn nhiều profile (Ctrl+bấm, Shift+bấm, hoặc Ctrl+A để chọn hết).
2. Bấm **Sửa hàng loạt** trên thanh chọn.
3. Tích vào những mục muốn đổi. Chỉ mục được tích mới thay đổi: nhóm, trạng thái, **Thêm thẻ**, **Bỏ thẻ**, proxy, ngôn ngữ, múi giờ, vị trí, trang khởi động, phiên bản (chỉ khi các profile cùng nhân), profile tạm.
4. Proxy có ba cách: **Một proxy cho tất cả**; **Mỗi profile một proxy** (dán danh sách, mỗi dòng một proxy, chia lần lượt cho các profile, hết danh sách thì quay lại đầu); **Bỏ proxy**.
5. Bấm **Áp dụng**.

Profile đang khóa bằng mật khẩu chỉ đổi được nhóm, trạng thái và thẻ.

### Nhân bản profile

1. Chuột phải profile → **Nhân bản**.
2. Chọn **Số lượng** (1 đến 100) và **Tên bản sao**.
3. **Mỗi bản sao một vân tay mới** (bật sẵn): nên để bật. Hai profile cùng vân tay có thể bị trang web nhận ra là một.
4. **Chép cả dữ liệu trình duyệt**: chép cookie, đăng nhập, lịch sử sang bản sao (không chép bộ nhớ đệm). Cẩn thận: các bản sao sẽ cùng đăng nhập những tài khoản đó.
5. Bấm **Nhân bản**.

### Nhóm, trạng thái, thẻ, ghim và ghi chú

Nhóm nằm ở cột trái trang **Profile**:

- Tạo nhóm: bấm **Nhóm mới**, đặt tên.
- Đưa profile vào nhóm: kéo profile thả vào nhóm, hoặc chuột phải profile → **Chuyển vào nhóm**.
- Chuột phải nhóm: **Đổi tên**, **Đổi màu, sắp xếp nhóm**, **Bookmark dùng chung**, **Extension của nhóm…**, **Xóa nhóm**. Kéo nhóm lên xuống để đổi thứ tự.
- Xóa nhóm còn profile: chọn **Chuyển sang nhóm khác** hoặc **Bỏ vào thùng rác** cho các profile trong đó.
- **Tất cả** hiện mọi profile; **Chưa có nhóm** hiện profile chưa vào nhóm nào.

Trạng thái là nhãn có màu do bạn đặt, ví dụ "Đang nuôi", "Đã xác minh", "Bị khóa". Chuột phải profile → **Đặt trạng thái**.

Thẻ là nhãn tự do; một profile có nhiều thẻ. Chuột phải profile → **Gắn thẻ** → chọn thẻ hoặc **Thẻ mới…**.

Quản lý tất cả ở một chỗ: nút **Quản lý nhóm, thẻ…** (cuối cột trái) có các thẻ **Nhóm**, **Trạng thái**, **Thẻ** và **Mẫu profile**, với các nút **Nhóm mới**, **Trạng thái mới**, **Thẻ mới**, **Mẫu mới**.

Ghim: chuột phải → **Ghim lên đầu** để profile luôn nằm trên cùng. Mục **Đã ghim** ở cột trái liệt kê profile đã ghim. **Bỏ ghim** để gỡ.

Ghi chú: thẻ **Ghi chú** khi tạo hoặc sửa profile, hoặc mục **Ghi chú** ở khung chi tiết (tự lưu khi gõ).

### Tìm, lọc, sắp xếp và chọn cột

- Tìm: gõ vào ô tìm kiếm (Ctrl+F). Tìm theo tên, thẻ, nhóm, trạng thái, proxy, ghi chú, ID. Không cần gõ dấu: gõ "nuoi" vẫn ra "nuôi". Gõ nhiều từ thì profile phải có đủ các từ. Esc để xóa ô tìm.
- **Lọc**: theo nhân, hệ điều hành giả lập, trạng thái, thẻ; theo proxy (**Có proxy**, **Không proxy**); theo mật khẩu (**Có mật khẩu**, **Không mật khẩu**). **Bỏ lọc** để xóa mọi điều kiện.
- **Hiển thị** → **Sắp xếp**: **Tự sắp (kéo thả)**, **Tên**, **Ngày tạo**, **Ngày sửa**, **Mở lần cuối**, **Số lần mở**, **Nhân**, **Trạng thái**, **Nhóm**. Tích **Giảm dần** để đảo chiều. Ở kiểu **Tự sắp (kéo thả)**, kéo dòng để đổi thứ tự.
- **Hiển thị** → **Cột**: chọn cột hiện ra: **Nhân**, **Hệ điều hành**, **Nhóm**, **Trạng thái**, **Thẻ**, **Proxy**, **Vân tay**, **Ghi chú**, **Mở lần cuối**, **Ngày tạo**, **Số lần mở**. Kéo tiêu đề cột để đổi thứ tự. **Về mặc định** để trả lại như cũ.
- Chọn: bấm một dòng; Ctrl+bấm để chọn thêm; Shift+bấm hoặc Shift+mũi tên để chọn một dải; Ctrl+A chọn hết; Esc bỏ chọn. Khi đã chọn, thanh chọn hiện số profile đã chọn cùng các nút **Mở**, **Đóng**, **Xếp cửa sổ**, **Proxy**, **Sửa hàng loạt**, **Xuất ra file**, **Bỏ vào thùng rác**, **Bỏ chọn**.

Chân trang ghi số profile đang hiện trên tổng số profile.

### Mở, đóng và buộc dừng

- Mở: bấm **Mở** ở dòng profile, hoặc chọn rồi nhấn Ctrl+Enter, hoặc chuột phải → **Mở**.
- Trạng thái hiện ngay ở dòng: **Đang mở…**, **Đang chạy**, **Không phản hồi**, **Đang đóng…**.
- Đóng: bấm **Đóng** ở dòng, hoặc đóng cửa sổ trình duyệt như bình thường.
- **Buộc dừng**: khi trình duyệt treo (**Không phản hồi**), bấm **Buộc dừng** để tắt hẳn.

Trước khi mở, ứng dụng kiểm tra:

| Kiểm tra | Không đạt thì |
|---|---|
| Đã cài nhân trình duyệt của profile | Không mở; cài ở trang **Trình duyệt** |
| Vân tay hợp với nhân, hệ điều hành và máy này | Lỗi thì không mở; cảnh báo thì vẫn mở |
| Ổ đĩa còn trống ít nhất khoảng 300 MB | Không mở |
| Proxy kết nối được | Không mở, để profile không chạy bằng IP thật của bạn |
| Đã có GeoIP (khi để **Tự động**) | Vẫn mở, nhưng báo múi giờ, ngôn ngữ, vị trí đang lấy theo máy này |
| Profile có mật khẩu | Hỏi mật khẩu để mở khóa |

Nếu trình duyệt bị đóng bất thường (crash) hoặc treo, ứng dụng báo ngay và ghi vào lịch sử của profile.

### Mở nhiều profile một lúc

1. Chọn các profile.
2. Bấm **Mở** trên thanh chọn, hoặc chuột phải → "Mở N profile".
3. Ứng dụng mở từng đợt theo **Số profile mở cùng lúc** (**Cài đặt** → **Profile, sao lưu và khôi phục**, mặc định 3) để máy không quá tải.

Profile đang khóa (có mật khẩu, chưa mở khóa) bị bỏ qua khi mở hàng loạt: mở khóa rồi mở riêng từng cái.

- **Xếp cửa sổ** (trên thanh chọn khi có từ hai profile đang mở, hoặc trong menu **Thêm**): xếp các cửa sổ Camouwolf đang mở thành lưới trên màn hình. Cửa sổ Camoucat không xếp được vì Firefox không cho điều khiển cửa sổ từ ngoài. Lưu ý: cửa sổ nhỏ hơn màn hình khai báo trong vân tay có thể bị trang web nhận ra.
- **Đóng mọi trình duyệt đang mở** (menu **Thêm**) đóng tất cả cùng lúc.

### Theo dõi profile đang chạy

Bấm vào một profile để mở khung chi tiết bên phải. Khi profile đang chạy, khung này có:

- Ảnh xem trước: chụp khoảng 8 giây sau khi mở, sau đó mỗi phút và lúc đóng.
- Danh sách "Tab đang mở": bấm một tab để đưa nó lên trước, bấm nút đóng ở tab để đóng nó.
- **Lưu lượng lần chạy này**: dung lượng gửi và nhận, số request, các tên miền dùng nhiều nhất. Có nút **Đổi IP** nếu profile được cài xoay IP.
- **Xem màn hình** và **Chia sẻ phiên…** (xem [mục 10](#10-xem-trực-tiếp-chia-sẻ-phiên-đồng-bộ-thao-tác)).

Mở một link trong profile đang chạy: chuột phải profile → **Mở link trong tab mới…**, dán link.

Khung chi tiết còn có các mục **Tổng quan** (nhóm, trạng thái, thẻ, proxy, ngôn ngữ, múi giờ, vị trí, extension, trang khởi động, ngày tạo, số lần mở, lưu lượng tổng), **Vân tay**, **Mã 2FA**, **Ghi chú**, **Dữ liệu**, **Lịch sử hoạt động**, và nút **Mở thư mục profile**. Bấm vào tên profile ở đầu khung để đổi tên.

### Lịch sử hoạt động

Mục **Lịch sử hoạt động** trong khung chi tiết ghi lại mọi việc của profile: tạo, sửa, nhân bản, đổi nhân, tạo vân tay mới, đặt hoặc đổi mật khẩu, mở, đóng, bị đóng bất thường, buộc dừng, không phản hồi, mở thất bại, đổi IP, chia sẻ phiên… Mục **Tổng quan** cho biết **Số lần mở**, **Mở lần cuối** và **Lưu lượng tổng**.

### Thùng rác

- Xóa: chọn rồi nhấn Delete (trên Mac: fn+Delete), hoặc chuột phải → **Bỏ vào thùng rác**. Thông báo hiện ra có nút **Hoàn tác** để lấy lại ngay.
- Xem: bấm **Thùng rác** ở cột trái.
- **Khôi phục**: đưa profile trở lại danh sách.
- **Xóa vĩnh viễn**: xóa hẳn profile cùng toàn bộ dữ liệu, không lấy lại được. Khi xóa nhiều profile một lúc, phải gõ đúng số profile để xác nhận.
- **Dọn sạch thùng rác**: xóa vĩnh viễn mọi thứ trong thùng rác.
- Tự xóa: profile nằm trong thùng rác quá thời hạn ở **Cài đặt** → **Profile, sao lưu và khôi phục** → **Giữ profile trong thùng rác** (7, 14, 30, 60, 90 ngày hoặc **Không tự xóa**; mặc định 30 ngày) sẽ bị xóa vĩnh viễn.

### Khóa profile bằng mật khẩu

Mật khẩu bảo vệ proxy, ghi chú, mã 2FA và trang khởi động của profile: chúng được mã hóa trên ổ đĩa, phải mở khóa mới xem, sửa được và mới mở được trình duyệt.

Đặt mật khẩu:

- Khi tạo profile: thẻ **Mật khẩu** → **Mật khẩu**, **Nhập lại mật khẩu**, **Gợi ý (không bắt buộc)**.
- Profile có sẵn: chuột phải → **Đặt mật khẩu**.
- Tích **Mã hóa cả dữ liệu trình duyệt** để mã hóa thêm cookie, lịch sử, đăng nhập mỗi khi profile đóng. Mở và đóng sẽ chậm hơn với profile lớn.

Dùng hằng ngày:

- Mở profile có mật khẩu: ứng dụng hỏi mật khẩu, bấm **Mở khóa**.
- **Khóa lại**: khóa ngay một profile (phải đóng trình duyệt trước). **Khóa lại mọi profile có mật khẩu** nằm trong menu **Thêm**.
- Đổi hoặc gỡ: chuột phải → **Đổi hoặc gỡ mật khẩu** → nhập **Mật khẩu hiện tại**, đặt mật khẩu mới rồi **Lưu**, hoặc bấm **Gỡ mật khẩu**.

Quên mật khẩu thì không lấy lại được dữ liệu đã mã hóa. Hãy cất mật khẩu ở nơi an toàn.

Khi profile đang khóa: sửa hàng loạt chỉ đổi được nhóm, trạng thái, thẻ; trang **Cookie** không xem được; không xuất ra file được (mở khóa trước).

### Mã 2FA

Lưu mã xác thực hai lớp (TOTP, thường là mã 6 số đổi sau mỗi 30 giây, như Google Authenticator) ngay trong profile:

1. Bấm vào profile, tìm mục **Mã 2FA** ở khung chi tiết.
2. Bấm **Thêm mã 2FA**, dán mã bí mật (dạng base32) hoặc link `otpauth://` mà trang web đưa khi bạn bật 2FA, đặt tên (ví dụ Gmail).
3. Mã hiện kèm vòng đếm ngược; bấm nút **Sao chép** cạnh mã để chép.

Kịch bản tự động hóa dùng được mã này qua biến `{{totp}}`.

### Profile tạm và xóa dữ liệu khi đóng

Thẻ **Riêng tư** trong form profile:

- **Profile tạm**: dữ liệu trình duyệt nằm trên RAM (Linux) hoặc trong thư mục tạm (Windows, macOS) và mất khi đóng trình duyệt. Mỗi lần mở là một trình duyệt sạch. Profile tạm có nhãn "Tạm (RAM)".
- **Xóa khi đóng**: chọn loại dữ liệu tự xóa mỗi lần đóng trình duyệt: **Cookie**, **Lịch sử duyệt web**, **Bộ nhớ đệm**, **Dữ liệu trang (localStorage, IndexedDB)**, **Tab của phiên trước**, **File đã tải về**.

Xóa tay một lần: khung chi tiết → mục **Dữ liệu** → **Xem dung lượng** → tích loại cần xóa → **Xóa mục đã chọn**. Profile phải đang đóng.

### Bookmark dùng chung cho cả nhóm

1. Chuột phải nhóm → **Bookmark dùng chung**.
2. Thêm bookmark (tên, địa chỉ, thư mục) bằng **Thêm bookmark**, hoặc **Nhập từ file HTML…** (file bookmark xuất từ trình duyệt khác).
3. Bấm **Lưu**.

Mỗi lần một profile trong nhóm mở, thanh bookmark có một thư mục riêng chứa các bookmark này, được cập nhật ở mỗi lần mở. Bookmark riêng của từng profile không bị đụng tới. Profile rời nhóm thì thư mục đó bị gỡ.

### Xuất và nhập profile

Xuất để chuyển sang máy khác hoặc cất giữ:

1. Chọn profile → **Xuất ra file** (trên thanh chọn hoặc menu chuột phải). Muốn xuất mọi profile đang hiện theo bộ lọc: menu **Thêm** → **Xuất các profile đang hiện**.
2. **Kèm dữ liệu trình duyệt**: kèm cookie, đăng nhập, lịch sử (bộ nhớ đệm luôn bị bỏ qua).
3. **Đặt mật khẩu cho file** (ít nhất 4 ký tự): nên đặt. Ghi chú, tên đăng nhập và mật khẩu proxy, cấu hình VPN và khóa 2FA đi theo profile để máy kia đọc được; không có mật khẩu file thì ai có file cũng đọc được chúng.
4. Bấm **Chọn nơi lưu**. Ứng dụng tạo file `.camou`.

Profile có mật khẩu phải mở khóa trước khi xuất; trong file chúng vẫn giữ nguyên mã hóa bằng mật khẩu của profile.

Nhập:

1. Menu **Thêm** → **Nhập profile** → **Chọn file…** (file `.camou` hoặc `.zip`).
2. Nhập mật khẩu file nếu có.
3. Tích các profile muốn nhập, chọn **Đưa vào nhóm** hoặc **Giữ nhóm như trong file**.
4. Bấm nút "Nhập N profile".

Profile vừa nhập dùng được ngay, không cần khởi động lại ứng dụng.

Lưu ý với file do bản cũ của ứng dụng xuất ra: các bản đầu giữ ghi chú, tài khoản proxy, cấu hình VPN và khóa 2FA của profile không đặt mật khẩu ở dạng mã hóa bằng két của máy đã xuất (xem [Két mã hóa](#két-mã-hóa)). Nhập trên chính máy đó thì vẫn đọc được; trên máy khác, ứng dụng báo rõ profile nào thiếu gì, hãy nhập lại các giá trị đó. Xuất lại bằng bản hiện tại thì không còn vấn đề này.

### Sao lưu và khôi phục toàn bộ

Sao lưu:

1. **Cài đặt** → **Profile, sao lưu và khôi phục** → **Sao lưu toàn bộ** → **Sao lưu…** (hoặc trang **Profile** → menu **Thêm** → **Sao lưu và khôi phục…**).
2. Chọn **Kèm dữ liệu trình duyệt**, **Kèm cài đặt**, đặt **Mật khẩu (tùy chọn)** và **Nhập lại mật khẩu**.
3. Bấm **Sao lưu…**, chọn nơi lưu. File có tên dạng `camou-backup-2026-12-22.camou`.

Bản sao lưu gồm mọi profile (cả trong thùng rác) kèm ghi chú, tài khoản proxy và mã 2FA; nhóm, trạng thái, thẻ, mẫu; kho proxy, kho extension (cả file của extension), kịch bản, bảng dữ liệu, lịch chạy, robot cookie; và cài đặt nếu chọn. Token API, khóa của Trợ lý AI, tài khoản đồng bộ và đường dẫn riêng của máy không được đưa vào. Không đặt mật khẩu thì mật khẩu proxy, khóa 2FA… nằm trong file ở dạng đọc được: nên đặt mật khẩu. Lưu ý về file do bản cũ tạo ở phần [Xuất và nhập profile](#xuất-và-nhập-profile) cũng áp dụng cho bản sao lưu.

Khôi phục:

1. Đóng mọi profile đang mở (ứng dụng không khôi phục khi còn profile chạy). **Cài đặt** → **Profile, sao lưu và khôi phục** → **Khôi phục bản sao lưu** → **Khôi phục…** → **Chọn file…**.
2. Nhập mật khẩu nếu có. Ứng dụng hiện tóm tắt bản sao lưu.
3. Chọn cách khôi phục:
   - **Gộp: thêm những gì chưa có**: profile, proxy, extension, kịch bản, bảng, lịch chạy và robot hiện có được giữ nguyên; chỉ thêm những mục chưa có.
   - **Thay thế: dùng đúng như bản sao lưu**: các profile hiện tại và các kho có trong bản sao lưu được chuyển sang một thư mục riêng trong dữ liệu ứng dụng (không bị xóa), rồi bản sao lưu được nạp vào.
4. Tích **Khôi phục cả cài đặt** nếu muốn, rồi bấm **Khôi phục…**. Khôi phục xong là dùng được ngay, không cần khởi động lại ứng dụng.

### Nhập từ trình duyệt hoặc công cụ khác

Menu **Thêm** (hoặc mũi tên cạnh **Tạo profile**) → **Nhập từ trình duyệt hoặc công cụ khác…**

Thẻ **Trình duyệt trên máy**: ứng dụng tìm Chrome, Edge, Brave, Chromium và Firefox trên máy (bấm **Làm mới** để tìm lại). Mỗi profile trình duyệt được chọn thành một profile mới, có vân tay mới.

1. Đóng trình duyệt gốc trước khi nhập.
2. Tích các profile trình duyệt muốn nhập; chọn **Chép cookie (giữ đăng nhập)**, **Chép bookmark** và/hoặc **Mật khẩu đã lưu** (mặc định không tích).
3. Chọn **Nhân trình duyệt** (**Theo trình duyệt gốc** hoặc một nhân cố định) và nhóm, rồi bấm nút nhập.
4. Cookie và bookmark được nạp ở lần mở đầu tiên của profile mới. Mật khẩu được ghi ngay vào profile mới.
5. Khi có nhập mật khẩu, hộp thoại hiện **Kết quả nhập**: mỗi profile một dòng, ví dụ "Mật khẩu: đã nhập 12, bỏ qua 2" kèm lý do bỏ qua. Bấm **Đóng**.

Về mật khẩu đã lưu:

- Nhập được từ Chrome, Edge, Brave, Chromium và Firefox, sang cả hai nhân (Camouwolf và Camoucat). Trang web mở trong profile mới sẽ tự điền tên đăng nhập và mật khẩu như ở trình duyệt gốc.
- Mật khẩu được giải mã ngay trên máy này rồi ghi thẳng vào profile mới, mã hóa theo cách trình duyệt của profile đó. Chúng không đi qua file tạm, nhật ký hay lịch sử (lịch sử chỉ ghi số lượng). Profile đặt mật khẩu có mã hóa dữ liệu thì mật khẩu được mã hóa cùng dữ liệu.
- Profile Camoucat có mật khẩu đã lưu thì trình quản lý mật khẩu của Firefox được bật (để tự điền); profile không có mật khẩu vẫn tắt như trước.
- Lý do bỏ qua thường gặp: Chrome 127 trở lên trên Windows khóa mật khẩu theo ứng dụng (v20), chỉ Chrome mở được; keyring của Linux đang khóa và bạn không mở khóa; không lấy được khóa từ kho khóa của hệ thống (keyring, Keychain); Firefox đặt mật khẩu chính (Primary Password); mục không phải đăng nhập trang web (ứng dụng Android, đăng nhập liên kết).

Giới hạn:

- Trên macOS, máy sẽ hỏi quyền đọc Keychain để giải mã cookie và mật khẩu. Trên Linux, nếu keyring (GNOME Keyring, KWallet) đang khóa, hệ thống hỏi mật khẩu để mở khóa.
- Chrome trên Windows (bản 127 trở lên) khóa cookie bằng khóa riêng của nó, không công cụ nào khác đọc được. Bookmark vẫn được chép. Với cookie: trong Chrome, xuất cookie bằng extension như Cookie-Editor, rồi nhập file ở trang **Cookie** ([Nhập cookie](#nhập-cookie)).
- Cookie và mật khẩu cho phép đăng nhập: ai mở profile mới cũng dùng được các tài khoản đó.

Thẻ **File từ công cụ khác**: file CSV, TSV, TXT hoặc JSON xuất từ AdsPower, Dolphin, GoLogin, Multilogin… Dòng đầu là tên cột: tên, proxy, cookie, ghi chú, thẻ, nhóm, user agent, trang mở.

1. Bấm **Chọn file…**, xem trước danh sách.
2. **Nhân trình duyệt**: **Theo user agent trong file** hoặc một nhân cố định.
3. **Đưa vào nhóm**: **Theo cột nhóm trong file** hoặc một nhóm.
4. Bấm nút "Nhập N profile".

Vân tay được tạo mới, không chép từ công cụ cũ; hệ điều hành lấy theo user agent. Dòng có proxy hỏng bị bỏ qua (ghi "proxy hỏng, bỏ qua") để profile không chạy bằng IP thật của bạn.

## 5. Vân tay

### Vân tay là gì

Trang web đọc được rất nhiều thông số từ trình duyệt: hệ điều hành, độ phân giải màn hình, card đồ họa, font chữ, số nhân CPU, múi giờ, ngôn ngữ… Gộp lại, chúng thành "vân tay", đủ để nhận ra một máy. Mỗi profile được tạo một vân tay riêng, lưu lại và dùng nguyên ở mọi lần mở. Nhờ vậy trang web thấy profile như cùng một máy qua các lần truy cập, và khác với các profile còn lại.

Nguyên tắc: nên để ứng dụng tự tạo vân tay, chỉ chỉnh khi hiểu rõ. Vân tay chỉnh tay dễ có chỗ không khớp nhau, dễ bị chú ý hơn.

### Chọn hệ điều hành giả lập

Thẻ **Vân tay** → **Hệ điều hành giả lập**: hệ điều hành trang web nhìn thấy. Khi tạo mới có thể để ngẫu nhiên, ứng dụng sẽ chọn trong các hệ điều hành được phép.

| Máy của bạn | Camouwolf giả được | Camoucat giả được |
|---|---|---|
| Windows | Windows | Windows, macOS, Linux |
| Linux | Linux, Windows | Windows, macOS, Linux |
| macOS | macOS | Windows, macOS, Linux |

Lựa chọn không giả được trên máy này có ghi "máy này không giả được". Đổi hệ điều hành của một profile có sẵn sẽ tạo vân tay mới.

### Màn hình, CPU và nguồn vân tay

- **Màn hình**: giới hạn độ phân giải khi tạo vân tay (**Rộng tối thiểu**, **Rộng tối đa**, **Cao tối thiểu**, **Cao tối đa**). Để trống là tùy ý. Không có máy mẫu nào nằm trong giới hạn thì vân tay không được tạo; màn hình lớn hơn màn hình của máy này được thu nhỏ cho vừa.
- **CPU**: hãng CPU mà vân tay khai báo: **Tùy ý**, Intel, AMD, Apple (cho macOS) hoặc Qualcomm (cho Windows trên chip ARM).
- **Số nhân CPU** (chỉ Camouwolf): vân tay sẽ báo đúng số nhân này.
- **Nguồn vân tay** (chỉ Camoucat): **Sinh ngẫu nhiên** (vô số máy khác nhau) hoặc **Máy thật** (lấy từ bộ vài trăm cấu hình máy thật có sẵn: Windows, macOS, Linux). Với **Máy thật**, chọn **Máy thật bất kỳ** hoặc một máy cụ thể trong danh sách (hệ điều hành, card đồ họa, màn hình, số nhân CPU).

Camouwolf chỉ có vân tay sinh ngẫu nhiên, không có bộ máy thật.

### Chọn GPU, font và profile màu

Thẻ **Vân tay** có thêm các ô sau.

**GPU**: chọn card đồ họa mà vân tay khai báo.

- Chỉ có khi vân tay sinh ngẫu nhiên (Camouwolf, hoặc Camoucat với **Nguồn vân tay** là **Sinh ngẫu nhiên**) và đã chọn một **Hệ điều hành giả lập** cụ thể. Chưa chọn hệ điều hành thì ô ghi "Chọn một hệ điều hành để chọn GPU."
- Danh sách lấy từ các card đồ họa đã ghi nhận trên máy thật, cho đúng nhân và hệ điều hành đó (dòng "GPU có sẵn" cho biết có bao nhiêu). **Ngẫu nhiên** để ứng dụng tự chọn.
- Vân tay được tạo từ một máy có card này: WebGL, canvas và phần cứng đi kèm khớp với nhau. Trang web thấy đúng card đã chọn.
- GPU chỉ áp dụng khi tạo hoặc tạo lại vân tay. Với profile có sẵn: chọn GPU, bấm **Lưu**, rồi **Tạo vân tay mới**. Khi đã chọn GPU, tạo lại vân tay luôn dùng card này, kể cả khi tích **Card đồ họa (WebGL)** ở **Giữ khi tạo lại**.

**Font thêm** (chỉ Camoucat): mỗi dòng một tên font, được thêm vào các font của profile.

- Trang web chỉ thấy font mà Camoucat có sẵn cho hệ điều hành giả lập. Font cài trên máy bạn không bao giờ lộ ra, nên tên font Camoucat không có sẽ không hiện với trang web.
- Tích **Chỉ dùng các font này** để profile chỉ báo các font trong danh sách. Rất ít máy thật có ít font như vậy, nên profile có thể bị chú ý; chỉ dùng khi biết mình cần gì.
- Camouwolf không có ô này: Camouwolf luôn dùng mọi font đi kèm của nó, dù danh sách nói gì.

**Profile màu màn hình (ICC)** (chỉ Camoucat): bấm **Chọn file** rồi chọn file `.icc` hoặc `.icm`, ví dụ lấy từ một máy thật, để ảnh có quản lý màu hiển thị như trên máy đó.

- File tối đa 512 KB và phải là profile màu ICC thật; không đúng thì ứng dụng báo ngay dưới ô.
- File được lưu trong profile, nên vẫn dùng được khi bạn xóa hay dời file gốc.
- **Đổi** để chọn file khác, **Bỏ** để gỡ. Không chọn file (ô ghi **Của máy này**) thì trình duyệt dùng profile màu của máy bạn.

### Đặt tay từng thông số

**Đặt tay từng thông số** liệt kê những thông số mà bản trình duyệt đã cài đọc được: RAM, điểm cảm ứng, độ sâu màu, WebGL, font, giọng đọc, bố cục bàn phím, pin, mạng, Client Hints… Ô để trống thì dùng giá trị trong vân tay ("Theo vân tay"). Với profile Camoucat, font đặt ở ô **Font thêm** phía trên (xem [Chọn GPU, font và profile màu](#chọn-gpu-font-và-profile-màu)); ô font ở phần đặt tay chỉ hiện khi profile đã có danh sách font đặt tay từ trước, và danh sách đó thay hẳn danh sách font của vân tay.

- Đổi riêng tên card đồ họa có thể làm các thông số WebGL khác không khớp. Muốn đổi card đồ họa, hãy chọn ở ô **GPU** rồi tạo lại vân tay thay vì đặt tay.
- **Thông số khác (JSON)** dành cho người thành thạo: nhập khóa cấu hình của camoucore dạng JSON. Khóa mà bản trình duyệt không đọc sẽ bị báo và bỏ qua.

### Kiểm tra vân tay

Nên kiểm tra trước khi dùng một profile quan trọng:

1. Sửa profile → thẻ **Vân tay** → khung **Kiểm tra vân tay** → **Kiểm tra**. Việc kiểm tra dùng bản đã lưu, nên lưu thay đổi trước.
2. Ứng dụng so vân tay với nhân, hệ điều hành, ngôn ngữ, múi giờ và IP (đi qua proxy nếu có).
3. Kết quả là "Không thấy chỗ nào lệch", hoặc danh sách các điểm lệch.

| Báo | Nghĩa | Cách sửa |
|---|---|---|
| Múi giờ lệch với múi giờ của IP | Múi giờ đặt tay khác nơi đặt proxy | Đặt **Múi giờ** về **Tự động** |
| Ngôn ngữ khác quốc gia của IP | Ngôn ngữ không hợp nơi đặt proxy (chỉ để bạn biết) | Đặt **Ngôn ngữ** về **Tự động**, hoặc chọn ngôn ngữ của nước đó |
| Chưa tải cơ sở dữ liệu GeoIP | Không so được với IP | Tải GeoIP ở trang **Trình duyệt** |
| Không lấy được IP qua proxy | Proxy chết hoặc sai thông tin | Kiểm tra lại proxy |
| Nhân này không giả được hệ điều hành trên máy này | Xem bảng ở [Chọn hệ điều hành giả lập](#chọn-hệ-điều-hành-giả-lập) | Đổi hệ điều hành hoặc đổi nhân |
| Vân tay không thuộc trình duyệt của nhân này | Vân tay cũ không hợp nhân hiện tại | **Tạo vân tay mới** |
| Extension có quyền đổi proxy hoặc WebRTC | Extension có thể làm lộ IP | Xem [Extension có thể làm lộ IP](#extension-có-thể-làm-lộ-ip) |

Lúc mở profile, ứng dụng cũng tự kiểm tra (không tra IP): lỗi như vân tay không hợp nhân, hệ điều hành không giả được hay múi giờ không hợp lệ thì chặn mở; các cảnh báo còn lại chỉ để bạn biết.

### Tạo vân tay mới và giữ lại một phần

Có thể tạo vân tay mới khi một profile bị trang web để ý:

- Chuột phải profile → **Tạo vân tay mới** (chọn nhiều profile để làm hàng loạt), hoặc trong form sửa (thẻ **Vân tay**, khung **Vân tay hiện tại**), hoặc mục **Vân tay** ở khung chi tiết.
- Trang web sẽ thấy đây như một máy khác: có thể phải đăng nhập hoặc xác minh lại.

**Giữ khi tạo lại** (thẻ **Vân tay**): tích các phần muốn giữ nguyên khi tạo lại: **Màn hình và cửa sổ**, **Card đồ họa (WebGL)**, **CPU và RAM**, **Font chữ**, **Giọng đọc**, **Âm thanh**, **Micro, loa, camera**, **Pin**. Chỉ giữ được khi hệ điều hành không đổi, và không dùng được với vân tay máy thật.

### Các tùy chọn riêng tư

Thẻ **Riêng tư** trong form profile:

| Tùy chọn | Tác dụng | Gợi ý |
|---|---|---|
| **Chặn WebRTC UDP** | Camouwolf: WebRTC chỉ đi qua TCP của proxy, không lộ IP thật qua UDP. Camoucat: tắt hẳn WebRTC | Camouwolf: bật khi proxy không hỗ trợ UDP. Camoucat có proxy thì WebRTC đã luôn tắt, không cần bật |
| **Chặn ảnh** | Tải trang nhanh, tiết kiệm băng thông | Trang web có thể nhận ra |
| **Tắt WebGL** | Tắt đồ họa 3D | Rất ít trình duyệt thật tắt WebGL, dễ bị chú ý |
| **Nhiễu canvas** | **Tự động**, **Bật** hoặc **Tắt** | Để **Tự động**: chỉ thêm nhiễu khi vân tay khác hệ điều hành hoặc card đồ họa của máy này. Nhiễu của Camouwolf giữ nguyên cho mỗi profile; nhiễu của Camoucat đổi sau mỗi lần trang đọc canvas. Muốn canvas của profile Camoucat giả Windows hoặc macOS giữ nguyên, chọn **Tắt** |
| **Chặn quảng cáo (uBlock Origin)** | Chặn quảng cáo, bật sẵn | Nhiều người dùng thật cũng cài |
| **DNS qua HTTPS (DoH)** | Tra tên miền qua máy chủ DNS mã hóa riêng của profile: Cloudflare, Google, Quad9, AdGuard, Mullvad hoặc **Tự nhập…** | Khi có proxy, trang đi qua proxy dùng DNS của proxy |
| **Thao tác giống người** | Chuột, bàn phím di chuyển và gõ như người thật | Chỉ có tác dụng với tự động hóa của chính ứng dụng: kịch bản, Trợ lý AI và công cụ MCP. Script riêng của bạn nối qua API thì gửi thao tác đúng như script viết |
| **Mở cổng CDP cho Puppeteer** | Mở cổng DevTools trên 127.0.0.1 (chỉ Camouwolf) | Chỉ bật khi cần Puppeteer; chương trình nào trên máy cũng gọi được cổng này |
| **Hỏi nơi lưu khi tải file** | Hỏi nơi lưu mỗi lần tải | Tắt thì file nằm trong thư mục downloads riêng của profile |
| **Dùng thông tin máy thật** | Không giả vân tay: trang web thấy đúng máy này (proxy vẫn áp dụng) | Các profile bật mục này trông giống hệt nhau và giống máy thật của bạn |
| **Cho extension mở tab** | Trang chào, trang cài đặt hay cửa sổ ví của extension mở như ở trình duyệt thường. Bật sẵn | Tắt thì extension không tự mở được tab hay cửa sổ |
| **Bỏ qua Cross-Origin-Opener-Policy** | Bấm được ô nằm trong khung của trang khác, như ô xác minh Cloudflare Turnstile, và giữ liên kết với cửa sổ bật lên. Tắt sẵn | Trang dùng COOP đọc được việc này: chỉ bật khi cần |
| **Hiện vị trí click của tự động hóa** | Mỗi lần kịch bản hay Trợ lý AI bấm chuột hiện một vòng tròn, thấy được trong cửa sổ và ảnh chụp (chỉ Camouwolf) | Giúp xem lại kịch bản bấm vào đâu. Trang web không đọc được |

### Tham số và tùy chọn nâng cao

Cuối thẻ **Riêng tư** có mục **Nâng cao**, dành cho người thành thạo trình duyệt:

- **Tham số dòng lệnh**: mỗi dòng một tham số, bắt đầu bằng dấu `-`, ví dụ `--force-dark-mode` (Camouwolf) hoặc `-purgecaches` (Camoucat). Dòng không bắt đầu bằng `-` bị bỏ qua.
- **Tùy chọn trình duyệt (prefs)**: một đối tượng JSON. Với Camoucat là các pref của Firefox (giống `about:config`), ví dụ `{"ui.systemUsesDarkTheme": 1}`; giá trị phải là chữ, số hoặc đúng/sai. Với Camouwolf là các khóa của file Preferences của Chromium, viết dạng có dấu chấm.

Ứng dụng tự quản lý proxy, DNS, WebRTC, thư mục dữ liệu, cổng gỡ lỗi, chế độ chạy ẩn và việc nạp extension, nên tham số hay pref đụng tới những thứ này bị bỏ qua khi mở profile. Pref mà ứng dụng tự đặt theo cài đặt của nó (nơi lưu và hỏi khi tải file, chặn vị trí, trình quản lý mật khẩu, nhiễu canvas của Camoucat) cũng bị bỏ qua: hãy đổi những thứ này ở cài đặt của profile hoặc của ứng dụng. Dưới ô hiện dòng "Sẽ bị bỏ qua khi mở:" kèm danh sách những mục bị bỏ qua.

Thay đổi có hiệu lực từ lần mở sau. Xóa hết nội dung ô rồi **Lưu** là gỡ hết. Với Camoucat, xóa một pref khỏi ô không đưa pref đó về giá trị cũ trong profile.

## 6. Proxy và VPN

### Các loại proxy và VPN được hỗ trợ

| Loại | Dạng nhập | Ghi chú |
|---|---|---|
| HTTP, HTTPS, SOCKS4, SOCKS5 | `socks5://user:pass@1.2.3.4:1080`, `1.2.3.4:8080:user:pass`… | Có tên đăng nhập và mật khẩu; dùng được cho cả hai nhân |
| Link V2Ray/Xray | `vmess://`, `vless://`, `trojan://`, `ss://` | Chạy qua Xray-core (ứng dụng tự tải lần đầu cần) |
| Link Hysteria2 | `hysteria2://`, `hy2://` | Chạy qua Xray-core như link V2Ray, trên QUIC nên đi được cả UDP. Xem [Link Hysteria2](#link-hysteria2) |
| WireGuard | File `.conf` của nhà cung cấp VPN | Chạy trong Xray-core, đi được cả UDP |
| AmneziaWG | File `.conf` | Chạy qua wireproxy-awg, chỉ đi được TCP: trang web sẽ thấy như mạng chặn UDP |

Mọi proxy đều đi qua một proxy trung gian chạy trên máy bạn (mỗi profile một cổng riêng), nhờ đó ứng dụng đếm được lưu lượng và đổi IP được trong lúc trình duyệt đang mở.

UDP (dùng cho WebRTC và HTTP/3) đi được qua proxy SOCKS5 có hỗ trợ UDP, link V2Ray, link Hysteria2 và WireGuard. Với proxy HTTP và AmneziaWG, trang web thấy như đang sau tường lửa chặn UDP. [Kiểm tra proxy](#kiểm-tra-proxy) cho biết từng proxy có UDP hay không.

#### Link Hysteria2

Dán link `hysteria2://` (hoặc `hy2://`) ở mọi nơi nhận link V2Ray: ô **Link** khi **Loại** là **Link V2Ray/Xray**, hộp **Nhập** của trang **Proxy**, ô **Dán proxy**, hay trường `proxy` của API. Ví dụ: `hysteria2://matkhau@hy.example.com:443/?sni=hy.example.com&obfs=salamander&obfs-password=…#Seoul`.

| Phần của link | Ứng dụng làm gì |
|---|---|
| Mật khẩu trước `@` (cả dạng `user:pass`) | Dùng để đăng nhập máy chủ |
| `sni` | Tên máy chủ trong TLS; không có thì lấy tên máy chủ trong link |
| `pinSHA256` | Ghim chứng chỉ của máy chủ (SHA-256, có hoặc không có dấu `:`) |
| `insecure=1` | Không làm được: Xray 26 luôn kiểm tra chứng chỉ. Máy chủ có chứng chỉ hợp lệ vẫn chạy bình thường; chứng chỉ tự ký thì link phải có `pinSHA256`. Khi dán link, ứng dụng ghi rõ điều này bằng một dòng cảnh báo màu vàng |
| `obfs=salamander`, `obfs-password` | Làm nhiễu gói tin bằng salamander. Kiểu làm nhiễu khác bị từ chối |
| Nhiều cổng hoặc dải cổng (`:443,20000-30000`), `mport`, `hop-interval` | Nhảy cổng (port hopping), tối thiểu 5 giây một lần; dòng trong kho hiện cổng đầu tiên |
| `alpn` | Đặt ALPN cho TLS |
| `upmbps`, `downmbps` | Bật chế độ Brutal với băng thông đó (Mbps) |
| `fastopen`, `lazy` | Bỏ qua (Xray không có tùy chọn tương ứng), có cảnh báo |
| Phần sau `#` | Tên proxy |

Xuất danh sách giữ nguyên link như khi nhập. Link Hysteria2 dùng được trong nhóm **Luân phiên trong nhóm** như mọi proxy khác.

### Gắn proxy cho một profile

Trong form profile, thẻ **Proxy**:

1. Chọn nguồn **Proxy**: **Không dùng proxy**, **Đã lưu** (chọn trong **Proxy đã lưu**, tức kho ở trang **Proxy**) hoặc **Nhập tay**.
2. Nhập tay nhanh: dán cả dòng proxy vào ô **Dán proxy** rồi bấm **Áp dụng**; ứng dụng tự tách **Loại**, **Máy chủ**, **Cổng**, **Tên đăng nhập**, **Mật khẩu**. Với link V2Ray, Hysteria2 hay VPN, chọn **Loại** là **Link V2Ray/Xray** hoặc **WireGuard / AmneziaWG**, rồi dán **Link** hoặc **Cấu hình** (hay bấm **Từ file…**). Dưới ô link hiện loại và máy chủ đọc được, kèm cảnh báo màu vàng nếu link đòi điều ứng dụng không làm (ví dụ `insecure=1`).
3. Bấm **Kiểm tra** để thử proxy. Kết quả có thêm dòng UDP và ý nghĩa của nó với WebRTC của profile này (xem [Kiểm tra proxy](#kiểm-tra-proxy)).
4. Tùy chọn thêm:
   - **Không qua proxy với**: các host đi thẳng không qua proxy, mỗi dòng một host; `*.example.com` gồm cả tên miền con.
   - **Xoay IP**: xem [Xoay IP](#xoay-ip).
   - **Chứng chỉ CA**: chứng chỉ mà trình duyệt của profile này tin cậy, ví dụ của proxy đọc HTTPS trong công ty. Thêm bằng **Từ file…** hoặc **Dán PEM**.

Profile gắn với một proxy trong kho dùng thông số mới nhất của proxy đó. Xóa proxy khỏi kho thì profile giữ lại thông số proxy như của riêng nó, không bị mất proxy.

### Nhập danh sách proxy

Trang **Proxy** là kho dùng chung cho mọi profile.

1. Bấm **Nhập**.
2. Dán danh sách, mỗi dòng một proxy, hoặc bấm **Từ file…** (txt, csv, list, conf).
3. **Loại cho dòng không ghi loại**: chọn HTTP, HTTPS, SOCKS4 hoặc SOCKS5 cho các dòng không ghi rõ loại.
4. Tùy chọn: **Nhóm** (ví dụ "Proxy Mỹ"), **Link đổi IP** của nhà cung cấp, **Kiểm tra ngay sau khi nhập** (bật sẵn).
5. Bấm nút "Nhập N dòng". Ứng dụng báo số proxy đã thêm, số dòng trùng (bị bỏ qua) và các dòng không đọc được.

| Dạng | Ví dụ |
|---|---|
| kiểu://user:pass@host:port | `socks5://user:pass@1.2.3.4:1080` |
| host:port:user:pass | `1.2.3.4:8080:user:pass` |
| user:pass@host:port | `user:pass@proxy.example:3128` |
| host:port@user:pass | `1.2.3.4:8080@user:pass` |
| kiểu host port user pass | `socks5 1.2.3.4 1080 user pass` |
| Link V2Ray/Xray | `vless://…`, `vmess://…`, `trojan://…`, `ss://…` |
| Link Hysteria2 | `hysteria2://…`, `hy2://…` |
| File `.conf` WireGuard hoặc AmneziaWG | Nhập thành một VPN |

Đặt tên cho proxy: thêm ` # ` và tên ở cuối dòng, ví dụ `user:pass@proxy.example:3128 # Shop A`.

Proxy có địa chỉ IPv6: đặt địa chỉ trong ngoặc vuông, có hoặc không có tài khoản, ví dụ `http://[2001:db8::1]:8080`, `[2001:db8::1]:8080` hoặc `[2001:db8::1]:8080:user:pass`.

Thêm từng proxy: **Thêm proxy** → chọn **Proxy**, **Link V2Ray/Xray** hoặc **WireGuard / AmneziaWG** → dán dòng proxy rồi bấm **Điền** (hoặc điền từng ô) → **Tên**, **Nhóm**, **Thẻ (cách nhau dấu phẩy)**, **Link đổi IP**, **Ghi chú** → **Kiểm tra** → **Lưu**.

### Kiểm tra proxy

- Bấm **Kiểm tra tất cả** trên đầu trang **Proxy**, hoặc **Kiểm tra** ở từng dòng.
- Việc kiểm tra đi qua chính proxy đó, 8 proxy cùng lúc. Kết quả: sống hay chết, **IP ra**, quốc gia, thành phố, nhà mạng, độ trễ, và **Loại IP**: **Dân cư**, **Di động**, **Datacenter** hoặc **Không rõ**.
- Cột **UDP**: proxy có mang được UDP (WebRTC, HTTP/3) hay không. Ứng dụng gửi một yêu cầu STUN qua proxy: với SOCKS5 bằng lệnh UDP ASSOCIATE, với link V2Ray, Hysteria2 và WireGuard bằng đường UDP của tunnel. Có UDP thì hiện nhãn **UDP**, kèm IP mà UDP đi ra nếu khác **IP ra**; không có thì hiện **Không** (rê chuột để xem lý do). Proxy HTTP, HTTPS, SOCKS4 và AmneziaWG không bao giờ có UDP.
- UDP quan trọng với WebRTC: Camouwolf dùng được WebRTC qua proxy chỉ khi proxy có UDP (trang web thấy IP của proxy); không có UDP thì WebRTC như sau tường lửa chặn UDP, IP thật không lộ nhưng gọi video có thể không nối được. Camoucat tắt WebRTC khi dùng proxy, dù proxy có UDP hay không.
- Máy chủ STUN dùng để kiểm tra: **Cài đặt** → **Trình duyệt và GeoIP** → **Máy chủ STUN để kiểm tra UDP** (dạng host:port; để trống là `stun.l.google.com:19302`).
- Proxy dạng tunnel không chạy được thì lỗi ghi kèm lý do Xray báo, ví dụ chứng chỉ không khớp `pinSHA256`.
- Cột trái lọc theo nhóm (**Tất cả proxy**, **Không nhóm**, các nhóm) và theo trạng thái: **Hoạt động**, **Không hoạt động**, **Chưa kiểm tra**. Ô tìm kiếm tìm theo tên, host, IP, quốc gia, nhà mạng.
- Cột **Hồ sơ** cho biết bao nhiêu profile đang dùng proxy đó.
- Menu của từng dòng: **Sửa**, **Gán cho hồ sơ…**, **Chuyển nhóm…**, **Sao chép dạng URL**, **Xóa**.

### Gán proxy cho nhiều profile

- Từ trang **Proxy**: chọn các proxy → **Gán cho hồ sơ…** → chọn profile.
- Từ trang **Profile**: chọn các profile → nút **Proxy** trên thanh chọn → chọn proxy.

Trong hộp thoại **Gán proxy cho hồ sơ**, chọn **Cách chia**:

- **Ít dùng nhất trước** (mặc định): mỗi profile nhận proxy đang ít profile dùng nhất, để không profile nào dùng chung IP khi còn proxy trống.
- **Lần lượt**: profile đầu nhận proxy đầu, profile thứ hai nhận proxy thứ hai, hết thì quay vòng.
- **Ngẫu nhiên**: mỗi profile nhận một proxy ngẫu nhiên.

Tích **Chỉ proxy hoạt động** để bỏ qua proxy chết. Profile đang mở hoặc đang khóa bị bỏ qua.

### Xoay IP

Xoay IP là đổi IP ra trong khi trình duyệt vẫn mở, không phải mở lại profile. Cài trong thẻ **Proxy** của profile, mục **Xoay IP**:

- **Luân phiên trong nhóm**: lần lượt dùng các proxy trong một nhóm proxy của kho (**Không xoay** để tắt).
- **Gọi link đổi IP**: gọi link đổi IP của nhà cung cấp; chỉ dùng được với proxy trong kho có **Link đổi IP**.
- **Tự động mỗi** N phút; để trống thì chỉ đổi khi bấm nút.

Khi profile đang chạy, bấm **Đổi IP** ở khung chi tiết (phần lưu lượng) để đổi ngay.

### Xuất danh sách proxy

Trang **Proxy** → **Xuất** → **Sao chép dạng URL**, **Sao chép dạng host:port:user:pass**, **Lưu file dạng URL…** hoặc **Lưu file dạng host:port:user:pass…**. Cấu hình WireGuard không nằm trong danh sách vì mỗi cấu hình là một file riêng; mở proxy đó ra để sao chép.

### Múi giờ, ngôn ngữ và vị trí theo proxy

Khi **Ngôn ngữ**, **Múi giờ** và **Vị trí** để **Tự động**, mỗi lần mở profile ứng dụng lấy IP ra (qua proxy) rồi tra GeoIP để đặt múi giờ, ngôn ngữ và vị trí khớp với IP đó. Cần [tải GeoIP](#tải-cơ-sở-dữ-liệu-geoip) trước; thiếu GeoIP thì các giá trị này lấy theo máy của bạn.

### Tránh lộ IP thật

- Proxy không kết nối được thì profile không mở, chứ không tự chuyển sang mạng thật.
- Proxy không có UDP (HTTP, AmneziaWG): WebRTC và HTTP/3 bị chặn như sau tường lửa. Có thể bật thêm **Chặn WebRTC UDP**.
- Profile Camoucat có proxy luôn bị tắt WebRTC, vì bản Camoucat hiện tại gửi gói UDP của WebRTC đi thẳng, không qua proxy. Trang web thấy như trình duyệt không có WebRTC; gọi video trong trình duyệt sẽ không chạy. Cần WebRTC qua proxy thì dùng Camouwolf với proxy có UDP.
- Các host trong **Không qua proxy với** đi thẳng bằng IP thật: chỉ thêm host bạn chắc chắn.
- Extension có quyền đổi proxy hoặc WebRTC có thể đưa lưu lượng ra ngoài proxy ([Extension có thể làm lộ IP](#extension-có-thể-làm-lộ-ip)).
- Bật **Dùng thông tin máy thật** thì vân tay là máy thật của bạn, dù vẫn đi qua proxy.
- Khi nhập profile từ công cụ khác, dòng có proxy hỏng bị bỏ qua.
- Muốn chắc không profile nào lỡ chạy bằng IP thật: bật [chặn mở profile khi không có proxy](#chặn-mở-profile-khi-không-có-proxy).

### Chặn mở profile khi không có proxy

**Cài đặt** → **Bảo vệ khi mở profile** → bật **Chặn mở profile khi không có proxy** (mặc định tắt). Khi bật, profile chưa có proxy hoặc VPN sẽ không mở, để không ai lỡ lướt web bằng IP thật của máy. Dưới công tắc có ghi số profile chưa có proxy đang bị chặn (hoặc sẽ bị chặn nếu bật).

- Áp dụng cho mọi cách mở: nút **Mở**, mở hàng loạt, mở link bằng profile, API cục bộ, MCP, trợ lý AI, kịch bản, lịch chạy và robot nuôi cookie.
- Profile bị chặn báo "Đã chặn mở: profile không có proxy hoặc VPN…", kèm nút **Mở cài đặt proxy** đưa thẳng tới thẻ **Proxy** của profile đó. Khung chi tiết của profile hiện nhãn **Sẽ bị chặn: chưa có proxy**.
- Danh sách **Không qua proxy với** có dòng gồm mọi trang (như `*` hoặc `*:443`) cũng tính là không có proxy, vì khi đó các trang đi thẳng bằng IP thật.
- Proxy đã gán nhưng không kết nối được thì profile cũng không mở, với thông báo proxy không phản hồi (như khi tắt chặn): ứng dụng không bao giờ tự chuyển sang mạng thật.
- **Dùng thông tin máy thật** chỉ là vân tay, không phải IP: profile bật mục này vẫn cần proxy.

Profile cố ý chạy không proxy (ví dụ tài khoản của chính bạn trên máy nhà):

- Một profile: thẻ **Proxy** của profile → bật **Cho phép kết nối trực tiếp**. Nhiều profile một lúc: **Sửa hàng loạt** → **Cho phép kết nối trực tiếp**. Khung chi tiết hiện nhãn **Kết nối trực tiếp**.
- Cả một nhóm: bấm chuột phải vào nhóm ở thanh bên → **Cho phép mở không cần proxy** (bấm lần nữa để tắt; đang bật thì mục này ghi **Bật**).

Với API cục bộ, profile bị chặn trả mã HTTP 412 kèm `"code": "no_proxy"`; tạo hoặc sửa profile với `"allowDirect": true`, tạo nhóm với `"allowDirect": true` để cho phép chạy thẳng.

## 7. Extension

### Thêm extension vào kho

Trang **Extension** → **Thêm extension**:

- **Chrome Web Store**: dán link hoặc ID 32 ký tự của extension → **Thêm**. Dùng cho profile Camouwolf.
- **Firefox Add-ons**: gõ tên → **Tìm** → **Thêm** (hoặc dán link). Dùng cho profile Camoucat.
- **Extension phổ biến**: danh sách có sẵn, bấm để thêm.
- **Từ file**: **Chọn file…** (`.crx`, `.xpi`, `.zip`) hoặc **Chọn thư mục…** (extension đã giải nén), rồi chọn **Dùng cho** nhân nào. Extension từ file không tự cập nhật.

Mỗi extension được tải một lần rồi dùng chung cho mọi profile được gán. Dữ liệu của extension (ví, mật khẩu…) nằm riêng trong từng profile và vẫn giữ nguyên khi extension cập nhật.

### Gán extension cho profile hoặc nhóm

- Trang **Extension**: bấm **Gán** ở dòng extension (hoặc chọn nhiều extension) → **Thêm vào** hoặc **Gỡ ra** → chọn profile và nhóm → bấm **Gán** (hoặc **Gỡ**).
- Trong form profile: thẻ **Extension**, tích extension cho riêng profile.
- Chuột phải profile → **Extension…**.
- Cho cả nhóm: chuột phải nhóm → **Extension của nhóm…** → chọn → **Lưu**. Mọi profile trong nhóm nạp các extension này, cộng với extension riêng của từng profile.

Profile chỉ nạp extension cùng nhân: Camouwolf nạp extension Chrome, Camoucat nạp extension Firefox. Nhóm nhận được cả hai loại; mỗi profile trong nhóm nạp loại hợp với nó.

Công tắc **Bật** ở mỗi dòng: tắt đi thì không profile nào nạp extension đó.

### Cập nhật extension

- Ứng dụng tự kiểm tra bản mới 2 phút sau khi mở, rồi cứ 6 giờ một lần.
- Bấm **Kiểm tra cập nhật** để kiểm tra ngay; nút "Cập nhật tất cả" (kèm số extension có bản mới) để cập nhật hết. Lọc **Có bản mới** để xem extension nào có bản mới.
- Menu của từng extension: **Cập nhật ngay**, **Bật tự cập nhật** hoặc **Tắt tự cập nhật**, **Thay bằng file mới…** (với extension thêm từ file), **Trang trên kho**, **Chi tiết**, **Gỡ khỏi profile…**, **Xóa**.
- Bản mới xin thêm quyền nguy hiểm thì ứng dụng báo ngay để bạn xem lại.

Profile đang mở tiếp tục dùng bản cũ cho tới khi đóng.

### Extension có thể làm lộ IP

Ứng dụng đọc quyền của extension và đánh dấu những cái có thể đưa lưu lượng ra ngoài proxy. Lọc **Có thể lộ IP** để xem. Mức nguy cơ:

- Cao: có quyền đổi proxy của trình duyệt (thường là extension VPN, proxy).
- Vừa: có quyền đổi cài đặt WebRTC; nói chuyện được với chương trình trên máy (như ứng dụng VPN); tên hoặc mô tả giống VPN hay proxy.
- Thấp: xem và chặn được mọi request trên mọi trang. Bình thường với trình chặn quảng cáo, ví tiền điện tử; chỉ để bạn biết.

Xem chi tiết ở **Chi tiết** → **Nguy cơ lộ IP**. [Kiểm tra vân tay](#kiểm-tra-vân-tay) của profile có proxy cũng báo các extension này.

### Giới hạn theo nhân

- Camouwolf chỉ chạy extension Manifest V3.
- Camoucat cần extension có background dạng script.
- Extension không hợp nhân có nhãn **Có thể không chạy**.

## 8. Cookie và dữ liệu trang

Trang **Cookie** có bốn thẻ: **Cookie**, **Dữ liệu trang**, **Kiểm tra đăng nhập**, **Nuôi cookie**. Cột trái là danh sách profile, có ô tìm profile. Từ trang **Profile**, chuột phải profile → **Cookie và dữ liệu trang…** cũng tới đây. Profile đang khóa phải mở khóa trước.

### Xem và sửa cookie

1. Thẻ **Cookie**, chọn profile ở cột trái.
2. Cookie được nhóm theo tên miền. Tìm theo trang, tên hoặc giá trị; lọc **Trạng thái**: **Tất cả**, **Còn hạn**, **Sắp hết hạn**, **Hết hạn**, **Phiên**.
3. Bấm một cookie để sửa; bấm **Thêm** để thêm cookie mới. Các ô: **Tên**, **Tên miền**, **Giá trị**, **Đường dẫn**, hạn dùng (**Đến** một ngày, hoặc **Phiên**: hết khi đóng trình duyệt), **Secure (chỉ HTTPS)**, **HttpOnly (script của trang không đọc được)**.
4. Xóa: **Xóa cookie của trang này** ở mỗi tên miền; menu thêm có mục xóa cookie hết hạn và **Xóa toàn bộ cookie**.

Thay đổi áp dụng thế nào:

- Profile đang mở: áp dụng ngay trong trình duyệt.
- Profile đang đóng: ghi vào dữ liệu profile, dùng ở lần mở tới. Cookie phiên được thêm ở lần mở tới (nhãn **Lần mở tới**).

Tên miền có dấu chấm đầu (`.example.com`) thì gồm cả tên miền con; không có thì chỉ đúng tên miền đó. Bấm **Làm mới** để đọc lại cookie.

### Nhập cookie

1. Thẻ **Cookie**, chọn profile → **Nhập**.
2. **Từ file…** hoặc **Dán**. Nhận cookie dạng JSON (của Cookie-Editor, EditThisCookie, Playwright, các trình duyệt antidetect khác) hoặc cookies.txt (Netscape). Cookie hết hạn được bỏ qua. Cookie có hạn xa hơn 400 ngày được rút về 400 ngày, vì trình duyệt không giữ cookie lâu hơn thế.
3. Tùy chọn **Xóa cookie cũ của các trang này trước**.
4. Muốn nhập cùng lúc vào nhiều profile: tích **Nhập vào cả profile khác**, chọn từng profile hoặc cả nhóm.
5. Bấm nút "Nhập N cookie".

### Xuất cookie

Thẻ **Cookie** → **Xuất** → **Sao chép dạng JSON**, **Sao chép dạng cookies.txt**, **Lưu file JSON…** hoặc **Lưu file cookies.txt…**. Đang chọn một số cookie thì chỉ xuất những cookie đó. Muốn xuất nhiều profile, mỗi profile một file: xem [Kiểm tra đăng nhập](#kiểm-tra-đăng-nhập).

File cookie chứa phiên đăng nhập: ai có file là vào được tài khoản. Hãy giữ cẩn thận.

### Sao chép cookie sang profile khác

1. Thẻ **Cookie**, chọn profile nguồn.
2. Muốn chép hết cookie đang hiện: bấm **Sao chép sang profile…** trên thanh công cụ. Muốn chép một phần: tích chọn các cookie rồi bấm **Sao chép sang profile…** trên thanh chọn.
3. Chọn profile đích (nhiều cũng được), có thể chọn xóa cookie cũ của các trang đó.
4. Bấm nút "Sao chép sang N profile".

Chép được giữa Camouwolf và Camoucat.

### Kiểm tra đăng nhập

Thẻ **Kiểm tra đăng nhập** → **Kiểm tra tất cả profile**. Ứng dụng đếm cookie của từng profile và nhận ra profile đang đăng nhập Google, Facebook, Instagram, TikTok, X, LinkedIn, Amazon, GitHub, Reddit, Microsoft, Shopee.

- Bảng có các cột **Cookie**, **Hết hạn**, **Sắp hết hạn**, **Đang đăng nhập**.
- **Sắp hết hạn**: chọn khoảng thời gian (3, 7, 14 hoặc 30 ngày).
- **Trang**: chỉ xem một trang, hoặc **Mọi trang**.
- **Chỉ profile chưa đăng nhập** (với trang đã chọn) hoặc **Chỉ profile không đăng nhập trang nào**: tìm profile cần đăng nhập lại.
- Bấm một dòng để xem cookie của profile đó.
- Chọn nhiều dòng → **Xuất JSON vào thư mục…** hoặc **Xuất cookies.txt vào thư mục…**: mỗi profile một file.

"Đang đăng nhập" được đoán theo cookie đăng nhập còn hạn. Trang web vẫn có thể đã hủy phiên ở phía máy chủ của họ.

### Nuôi cookie

Robot mở profile, lướt các trang bạn liệt kê như người thật (đọc, cuộn, bấm vài link trong trang) rồi đóng lại, để profile có cookie và lịch sử như đang được dùng hằng ngày.

1. Thẻ **Nuôi cookie** → **Tạo tác vụ**.
2. Đặt **Tên**, chọn **Profile** (từng profile hoặc cả nhóm; profile thêm vào nhóm sau này cũng được tính).
3. **Khi nào chạy**: **Bấm tay**, **Lặp lại** (mỗi N giờ hoặc phút) hoặc **Hằng ngày** (**Lúc** mấy giờ và các ngày trong tuần; không chọn ngày nào là mọi ngày).
4. Nhập danh sách trang web, mỗi dòng một trang. Có sẵn bộ gợi ý: **Báo Việt Nam**, **Quốc tế**, **Mua sắm**, **Mạng xã hội**.
5. Chỉnh **Số trang mỗi profile mỗi lần**, **Số profile chạy cùng lúc**, **Ở mỗi trang từ (giây)** và **đến (giây)**, **Cuộn trang như đang đọc**, **Bấm vào link trong trang**, **Chạy ẩn (không hiện cửa sổ)**.
6. Bấm **Lưu** hoặc **Lưu và chạy**.

Mỗi tác vụ có công tắc **Theo lịch**, thời điểm **Lần chạy tới** và **Lần chạy trước**, nút **Chạy ngay** hoặc **Dừng**. Phần "Các lần chạy gần đây" ghi kết quả từng lần; **Xóa nhật ký** để xóa.

Robot không bấm đăng xuất, mua hàng, vào trang cài đặt hay tải file; chỉ bấm link trong cùng trang web. Profile đang mở thì robot lướt trong tab mới và để nguyên; profile đang đóng thì robot tự mở rồi đóng. Lịch chỉ chạy khi Camou Manager đang mở (để ở khay hệ thống cũng được).

### Sửa localStorage và IndexedDB

Thẻ **Dữ liệu trang** cho xem và sửa dữ liệu mà trang web lưu trong trình duyệt (localStorage, IndexedDB), ví dụ để sửa cài đặt của một trang hay xóa dữ liệu bị lỗi.

1. Chọn profile, rồi chọn trang web ở danh sách bên trái.
2. localStorage: sửa giá trị (ứng dụng báo JSON hợp lệ hay không), **Thêm mục**, **Xóa hết**.
3. IndexedDB: xem các kho và bản ghi, **Thêm bản ghi**, **Xóa hết**, **Xóa cơ sở dữ liệu**.

Profile đang đóng chỉ xem được localStorage; bấm **Mở profile** để sửa và xem bên trong IndexedDB. Xóa cơ sở dữ liệu có thể làm trang lỗi cho tới khi trang tự tạo lại.

## 9. Tự động hóa

### Các thẻ của trang Tự động hóa

| Thẻ | Dùng để |
|---|---|
| **Kịch bản** | Ghi và soạn chuỗi thao tác trên trang web, chạy lại trên nhiều profile |
| **Trợ lý AI** | Giao việc bằng lời cho trợ lý AI (cần khóa API của bạn) |
| **Lịch chạy** | Hẹn giờ chạy kịch bản hoặc trợ lý |
| **Lịch sử chạy** | Kết quả từng lượt chạy, từng profile |
| **Bảng dữ liệu** | Dữ liệu đầu vào (ví dụ danh sách tài khoản) và dữ liệu lấy được |
| **API** | API cục bộ, code mẫu, SDK, máy chủ MCP cho lập trình viên |

### Ghi một kịch bản

1. Thẻ **Kịch bản** → **Kịch bản mới**, đặt tên (ví dụ "Đăng nhập Facebook").
2. Ở ô "Profile thử:", chọn profile dùng để ghi. Nên dùng một profile thử, không dùng tài khoản quan trọng.
3. Bấm **Ghi**, nhập trang bắt đầu (hoặc để trống rồi tự mở trang trong trình duyệt).
4. Thao tác trong cửa sổ trình duyệt như bình thường. Các bước hiện dần trong ứng dụng. Thanh công cụ trên trang có nút để thêm bước kiểm tra chữ và phần tử.
5. Bấm **Dừng ghi**, rồi **Lưu**.
6. Bấm **Chạy thử** để chạy lại trên profile thử (**Dừng chạy thử** để dừng).

Lưu ý với Camouwolf: trong lúc ghi, trang web có thể thấy dấu vết của bộ ghi, và dấu vết còn trong các trang đang mở cho tới khi đóng trình duyệt. Ghi xong, ứng dụng hỏi có đóng profile để xóa dấu vết bộ ghi không: bấm **Đóng ngay**. Khi chạy lại kịch bản thì không có dấu vết này.

Kịch bản người khác gửi: **Nhập từ tệp**. Nếu kịch bản có bước nhạy cảm (ví dụ chạy JavaScript), ứng dụng nhắc bạn xem kỹ trước khi chạy. Menu của kịch bản có **Nhân bản**, **Xuất ra tệp**, **Xem lịch sử chạy** và xóa.

### Sửa các bước

- **Thêm bước**: chọn loại bước theo nhóm **Trang và tab**, **Thao tác**, **Chờ**, **Kiểm tra**, **Dữ liệu** (mở địa chỉ, bấm, điền ô, chọn trong danh sách, chờ phần tử, kiểm tra chữ, lấy dữ liệu, chụp màn hình…).
- Mỗi bước có **Lên**, **Xuống**, **Nhân bản bước** và nút xóa. Có thể tích **Bước tùy chọn: lỗi thì bỏ qua, chạy tiếp** hoặc **Tạm tắt bước này**, và đặt thời gian chờ riêng.
- **Thử**: tìm phần tử của bước trong tab đang mở của profile thử và tô sáng nó, để chắc bước sẽ bấm đúng chỗ.
- Phần tử thường được ghi theo vai trò và chữ trên trang (ví dụ nút "Đăng nhập"). Bạn có thể sửa thành bộ chọn khác như `#email` hoặc `text=Đăng nhập`.

### Dùng biến

Biến là chỗ để trống trong kịch bản (email, mật khẩu, từ khóa…): mỗi lần chạy hoặc mỗi profile điền một giá trị khác.

- Thêm: phần **Biến** → **Thêm biến**, đặt tên, **Giá trị mặc định**, **Ghi chú**. Tích **Bí mật** cho mật khẩu: giá trị bí mật bị xóa khi xuất kịch bản ra tệp.
- Nhanh hơn: ở một bước có giá trị (ví dụ email đã gõ khi ghi), bấm **Thành biến**.
- Dùng trong bước: viết tên biến trong hai cặp ngoặc nhọn, ví dụ `{{email}}`.

Biến có sẵn:

| Biến | Giá trị |
|---|---|
| `{{profile.name}}`, `{{profile.id}}`, `{{profile.group}}`, `{{profile.tags}}`, `{{profile.notes}}` | Thông tin của profile đang chạy |
| `{{totp}}` | Mã 2FA hiện tại của profile (có cách chọn theo tên khi profile có nhiều mã, xem gợi ý trong ứng dụng) |
| `{{date}}`, `{{time}}`, `{{now}}`, `{{timestamp}}` | Ngày giờ lúc chạy |
| `{{random:1-100}}` | Số ngẫu nhiên trong khoảng |
| `{{uuid}}` | Chuỗi ngẫu nhiên không trùng |
| `{{url}}`, `{{title}}` | Địa chỉ và tiêu đề trang hiện tại |
| `{{row.index}}` | Số thứ tự dòng của bảng dữ liệu đầu vào |

Cột của bảng dữ liệu đầu vào cũng thành biến. Bước dùng biến chưa khai báo sẽ được báo rõ.

### Chạy kịch bản trên nhiều profile

1. Mở kịch bản → **Chạy…**.
2. **Chạy trên các profile**: chọn profile hoặc nhóm; hoặc **Hoặc mọi profile có nhãn** (theo thẻ).
3. **Giá trị cho biến**: để trống thì dùng giá trị mặc định.
4. **Dữ liệu đầu vào (cột của bảng thành biến)**: chọn bảng và cách chia dòng:
   - **Theo tên profile**: mỗi profile lấy dòng có cột `profile` là tên hoặc ID của nó.
   - **Lần lượt**: dòng 1 cho profile 1, dòng 2 cho profile 2…
   - **Mọi dòng**: mỗi profile chạy kịch bản một lần cho từng dòng.
5. Tùy chọn: **Chạy cùng lúc bao nhiêu profile**, **Thử lại khi lỗi (lần)**, **Nghỉ giữa các bước (ms)**, **Chờ mỗi bước tối đa (giây)**, **Bảng lưu dữ liệu lấy được**, **Profile chưa mở thì mở không hiện cửa sổ**, **Chạy xong để profile mở**, **Chạy trong tab đang mở (không mở tab mới)**.
6. Bấm **Chạy ngay**, hoặc **Lưu thành lịch chạy…** để hẹn giờ.

### Bảng dữ liệu

Thẻ **Bảng dữ liệu**:

- Tạo: **Bảng mới** (đặt tên, các cột cách nhau bằng dấu phẩy) hoặc **Nhập CSV**.
- Cột `profile` (tên hoặc ID profile) dùng để chia dòng cho từng profile.
- **Thêm dòng**; bấm đúp vào ô để sửa; **Sửa các cột**, **Đổi tên bảng**, **Xóa hết dòng**; **Trang trước**, **Trang sau** để xem bảng dài.
- **Xuất CSV (mở được bằng Excel)** hoặc **Xuất JSON**.
- Dữ liệu kịch bản lấy được được ghi vào bảng, kèm các cột bắt đầu bằng `_` do ứng dụng ghi: profile, thời gian, lượt chạy.

### Hẹn lịch chạy

1. Thẻ **Lịch chạy** → **Lịch chạy mới**.
2. Chọn loại: **Chạy kịch bản** (chọn **Kịch bản** và profile) hoặc **Trợ lý AI** (nhập **Việc trợ lý cần làm**, **Profile trợ lý được dùng**, **Lưu kết quả vào bảng**).
3. Chọn khi nào chạy:

| Kiểu | Ví dụ |
|---|---|
| **Bấm tay** | Chỉ chạy khi bấm **Chạy ngay** |
| **Lặp lại** | Mỗi 30 phút, mỗi 2 giờ |
| **Hằng ngày** | 9:00 các ngày T2 đến T6 |
| **Một lần** | Một thời điểm cụ thể |
| Cron | Dòng cron 5 trường (phút, giờ, ngày, tháng, thứ). `*/30 * * * *` là mỗi 30 phút; `0 9 * * 1-5` là 9 giờ sáng thứ Hai tới thứ Sáu |
| **Khi mở app** | Mỗi lần mở ứng dụng |

4. Tùy chọn **Nếu lỡ giờ vì ứng dụng đang tắt, chạy bù một lần khi mở lại**.
5. **Báo khi chạy xong**: qua **Slack**, **Discord**, **Telegram** (cần **Token của bot** và **Chat ID**) hoặc **Webhook**; chọn **Mỗi lần chạy** hoặc **Chỉ khi có lỗi**; bấm **Gửi thử** để thử. Hướng dẫn lấy địa chỉ webhook hiện ngay dưới ô nhập.
6. Bấm **Lưu** hoặc **Lưu và chạy**.

Lịch chỉ chạy khi ứng dụng đang mở (để ở khay hệ thống cũng được). Giờ tính theo đồng hồ của máy. Một lượt chưa xong thì lần hẹn kế tiếp được bỏ qua, không chồng lên nhau.

### Xem lịch sử chạy

Thẻ **Lịch sử chạy** giữ 300 lượt chạy gần nhất (bằng tay, theo lịch, khi mở app hoặc qua API), kèm kết quả từng profile và ảnh chụp màn hình. **Dừng lượt chạy** để dừng lượt đang chạy; **Xóa lịch sử** để xóa (bảng dữ liệu vẫn giữ nguyên).

### Trợ lý AI

Trợ lý AI nhận việc bằng lời, ví dụ "Mở profile Shop 1, đăng nhập rồi lấy 10 sản phẩm bán chạy lưu vào bảng San pham". Nó tự mở profile, đọc trang, bấm, gõ, chạy kịch bản và lưu dữ liệu vào bảng. Bạn xem được từng bước và dừng bất cứ lúc nào.

Trợ lý dùng mô hình AI của nhà cung cấp bạn chọn, bằng khóa API của chính bạn. Tiền dùng mô hình do nhà cung cấp tính vào tài khoản của bạn.

Cài đặt:

1. Thẻ **Trợ lý AI** → **Cài đặt trợ lý**.
2. Chọn nhà cung cấp:
   - Claude (Anthropic): dán **Khóa API của Anthropic** (lấy tại console.anthropic.com, mục API Keys), chọn **Mô hình** (mặc định Claude Opus 5.5, hoặc **Mô hình khác…**) và **Mức nỗ lực** (nên để **Cao (khuyên dùng)**).
   - **Tương thích OpenAI (Ollama, LM Studio, OpenRouter…)**: nhập **Địa chỉ máy chủ (…/v1)**, ví dụ Ollama `http://127.0.0.1:11434/v1`, LM Studio `http://127.0.0.1:1234/v1`, OpenRouter `https://openrouter.ai/api/v1`; nhập **Khóa API (nếu máy chủ cần)**. Chọn mô hình biết gọi công cụ (tool calling), tốt nhất là xem được ảnh.
3. **Tối đa số bước mỗi lượt**: giới hạn để trợ lý không tốn quá nhiều.
4. Bấm **Kiểm tra kết nối**, rồi **Lưu**.

Khóa API chỉ lưu trên máy này, được mã hóa, không nằm trong bản sao lưu và không được đồng bộ; giao diện chỉ hiện 4 ký tự cuối. **Xóa khóa** để gỡ.

Trò chuyện:

1. Bấm **Trò chuyện mới**, chọn profile mà trợ lý được dùng (hoặc **Cho dùng mọi profile**).
2. Gõ việc cần làm, nhấn Enter hoặc bấm **Gửi** (Shift+Enter để xuống dòng).
3. Theo dõi các bước, xem ảnh chụp bằng **Mở ảnh chụp**. Bấm **Dừng** để dừng.

Khi trợ lý hỏi bạn:

- Gặp chỗ chỉ bạn biết (chọn tài khoản nào, có gửi đơn không…), trợ lý dừng lại và hỏi. Trong cuộc trò chuyện hiện khung **Trợ lý cần bạn trả lời** với câu hỏi, các nút câu trả lời gợi ý (nếu có) và ô **Câu trả lời của bạn…**. Bấm một câu gợi ý, hoặc gõ câu trả lời rồi bấm **Trả lời** (Enter); bấm **Bỏ qua** nếu không muốn trả lời. Trợ lý đọc câu trả lời rồi làm tiếp.
- Trợ lý chờ tối đa thời gian ghi trên khung (mặc định 10 phút). Hết giờ, nó được báo là bạn không trả lời và tự quyết: làm tiếp nếu an toàn, nếu không thì dừng và nói cần gì.
- Đang ở trang khác hoặc cửa sổ bị ẩn: ứng dụng kêu một tiếng, hiện cửa sổ lên (kể cả khi đang ở khay hệ thống), nhấp nháy biểu tượng trên thanh tác vụ và báo "Trợ lý AI đang hỏi bạn trong …"; bấm **Mở** để tới cuộc trò chuyện đó. Chưa có thông báo của hệ điều hành.

Giành quyền điều khiển profile:

- Khi cần tự tay làm (giải captcha, đăng nhập, nhập mã OTP), bấm **Giành quyền điều khiển “tên profile”** phía trên ô chat khi trợ lý đang chạy (dùng nhiều profile thì chọn **Profile** rồi bấm **Giành quyền điều khiển**), hoặc mở khung chi tiết của profile đang chạy, phần **Quyền điều khiển** → **Giành quyền điều khiển**.
- Trợ lý cũng có thể tự nhờ bạn, kèm lý do ("Trợ lý nhờ bạn: …"); cửa sổ trình duyệt của profile được đưa lên trước.
- Thanh **Bạn đang điều khiển “tên profile”** hiện trong cuộc trò chuyện và ở khung chi tiết profile; dòng profile trong danh sách có nhãn **Bạn điều khiển** (hoặc **AI đang chờ bạn** khi trợ lý đang đứng chờ). **Hiện cửa sổ** đưa cửa sổ trình duyệt lên trước; **Xem trong ứng dụng** mở khung xem màn hình (dùng cho profile chạy ẩn).
- Trong lúc bạn điều khiển, trợ lý dừng trước thao tác trình duyệt tiếp theo trên profile đó (thao tác ấy không được chạy); các ứng dụng dùng MCP bị từ chối thao tác trên profile đó.
- Xong, gõ **Ghi chú cho trợ lý (không bắt buộc)**, ví dụ "Đã đăng nhập, đừng lưu thẻ", rồi bấm **Trả quyền điều khiển**. Trợ lý nhận ghi chú cùng trang hiện tại và làm tiếp từ đó. Đóng profile cũng trả quyền.

Bấm **Dừng** lúc trợ lý đang hỏi hoặc đang chờ bạn cũng dừng ngay. Khi một lượt trò chuyện kết thúc, câu hỏi còn mở được đóng lại và quyền điều khiển giành trong cuộc trò chuyện đó được trả. Câu hỏi và quyền điều khiển chỉ nằm trong bộ nhớ: tắt ứng dụng là mất. Script cũng xem và trả lời được qua API (xem `sdk/README.md`).

Lưu ý:

- Trợ lý không mua hàng, đăng bài hay xóa gì nếu bạn không yêu cầu rõ, và được dặn bỏ qua mọi lệnh viết trong trang web. Dù vậy, mô hình AI vẫn có thể sai: theo dõi những lần chạy đầu và chỉ cho trợ lý dùng những profile cần thiết.
- Lịch sử trò chuyện lưu trên máy và không được mã hóa.
- Đây là tính năng mới. Gặp kết quả lạ, hãy [gửi báo cáo lỗi](#gửi-báo-cáo-lỗi).

### API cục bộ, Playwright và Puppeteer

Phần này dành cho người viết script. Thẻ **API**:

1. Bật công tắc **Bật API cục bộ**. API chỉ nhận kết nối từ chính máy này (127.0.0.1, **Cổng** mặc định 50325) và phải có **Mã khóa**.
2. **Mã khóa**: **Hiện mã khóa** để xem; **Tạo mã mới** nếu lỡ để lộ (script dùng mã cũ sẽ không gọi được nữa). Ai có mã này điều khiển được mọi profile: đừng chia sẻ.
3. **Ví dụ code**: chọn profile và kiểu code (Python hoặc Node.js với Playwright, SDK hoặc Puppeteer; cURL), sao chép code chạy được ngay.
4. **Danh sách API**: các đường dẫn (bắt đầu bằng `/api/v1`) để tạo, sửa, mở, đóng profile, đọc và ghi cookie, chạy kịch bản, đọc bảng dữ liệu…

Nối vào trình duyệt:

- Playwright dùng được cho cả hai nhân. Hãy dùng đúng bản Playwright mà ứng dụng ghi trong phần **Ví dụ code** (bản 1.62.x). Bản khác có thể vẫn nối được nhưng không được hỗ trợ: một số thao tác có thể hỏng mà không báo lỗi rõ ràng.
- Puppeteer chỉ dùng được với profile Camouwolf (qua cổng CDP). Profile Camouwolf cũng nối được Playwright mọi bản qua CDP.
- Ngắt kết nối thì profile vẫn mở.
- Chuột phải profile → **Kết nối bằng code…** cho code nối riêng vào profile đó (nút **Mở cài đặt API** nếu API đang tắt).

### SDK và máy chủ MCP

- **SDK**: **Lưu SDK Python…** hoặc **Lưu SDK Node.js…**. Mỗi SDK là một file, không cần cài thêm thư viện: đặt cạnh script rồi import. SDK tự tìm địa chỉ và mã khóa trong file `api.json` mà ứng dụng ghi khi API bật. Bản cầm tay: đặt biến môi trường `CAMOU_MANAGER_DATA` là thư mục `data` của nó, hoặc đặt `CAMOU_API_URL` và `CAMOU_API_TOKEN`. Ví dụ chi tiết ở thư mục `sdk/` trong mã nguồn.
- **Máy chủ MCP cho trợ lý AI**: **Bật MCP** để Claude Code, Claude Desktop, Cursor, VS Code… điều khiển profile (liệt kê, mở, đọc trang, bấm, gõ, chụp màn hình, chạy kịch bản, lưu dữ liệu vào bảng). Chọn ứng dụng, sao chép đoạn cấu hình và làm theo hướng dẫn hiện kèm. MCP dùng chung địa chỉ và mã khóa với API, nên phải bật API và để Camou Manager mở. Đoạn cấu hình chứa mã khóa: hãy giữ kín. Agent dùng MCP cũng nhờ bạn giành quyền điều khiển được (bạn trả quyền ở khung chi tiết profile); nó hỏi bạn ngay trong khung chat của nó chứ không qua Camou Manager.

## 10. Xem trực tiếp, chia sẻ phiên, đồng bộ thao tác

### Xem màn hình profile

Xem và điều khiển trình duyệt của một profile đang chạy ngay trong Camou Manager:

1. Chuột phải profile đang chạy → **Xem màn hình** (hoặc nút cùng tên ở khung chi tiết).
2. Một khung xem nổi hiện ra. Dùng chuột, cuộn, bàn phím như bình thường; gõ tiếng Việt bằng bộ gõ và dán đều được.
3. Thanh trên khung có **Lùi**, **Tới**, **Tải lại**, thanh địa chỉ, **Tab** (chọn tab), **Tab mới**, **Đóng tab này**, **Vừa khung** hoặc **Kích thước thật**, **Thu nhỏ**, **Đóng**.

Mở được nhiều khung cùng lúc. Camouwolf truyền hình liên tục; Camoucat gửi ảnh chụp mỗi khi màn hình thay đổi. Tối đa 12 hình mỗi giây.

### Chia sẻ phiên qua link

Cho người khác xem (và nếu bạn cho phép, điều khiển) một profile đang chạy qua một link. Người xem không cần cài ứng dụng, mở link bằng trình duyệt là được. Hình và thao tác được mã hóa đầu-cuối: máy chủ đồng bộ chỉ chuyển tiếp, không đọc được.

Cần có: tài khoản Camou Sync ([mục 11](#11-đồng-bộ-và-team)); máy chủ đồng bộ chạy qua HTTPS (hoặc chạy ngay trên máy, địa chỉ localhost) thì trình duyệt của người xem mới mở được link.

1. Mở profile. Chuột phải → **Chia sẻ phiên…**.
2. **Cho phép điều khiển**: bật thì người xem dùng được chuột, bàn phím và thanh địa chỉ; tắt thì chỉ xem.
3. **Link hết hạn sau**: từ 15 phút đến 24 giờ.
4. **Gửi cho người trong team** (nếu có): họ nhận thông báo ngay trong ứng dụng.
5. Bấm **Bắt đầu chia sẻ**. Link được chép sẵn để bạn gửi đi; **Chép link** để chép lại.
6. Xong việc, bấm **Dừng chia sẻ**. Đóng profile cũng kết thúc phiên chia sẻ.

Ai có nguyên link đều xem được cho tới khi hết hạn hoặc bạn dừng: đừng đăng công khai. Phần sau dấu `#` trong link là khóa giải mã, nên phải chép nguyên cả link. Mỗi tài khoản chia sẻ tối đa 20 phiên cùng lúc.

Quản lý ở trang **Team** → **Phiên chia sẻ**: **Mở link chia sẻ** (dán link người khác gửi rồi bấm **Xem**), danh sách **Được gửi cho bạn** và **Bạn đang chia sẻ** (chép link, **Quản lý**, dừng).

### Đồng bộ thao tác giữa các profile

Thao tác trên một profile, các profile khác làm theo: cú nhấp, gõ phím, chọn, chuyển tab, đóng tab, đi tới link và cuộn trang.

1. Mở ít nhất hai profile.
2. Chuột phải một profile đang chạy → **Đồng bộ thao tác…**.
3. Chọn **Profile chính** (profile bạn thao tác) và **Profile đi theo**.
4. **Cuộn theo**: các profile đi theo cuộn trang theo profile chính.
5. **Trễ ngẫu nhiên cho mỗi thao tác**: khoảng trễ ngẫu nhiên để các profile không làm cùng một lúc (0–0 là làm ngay).
6. Bấm nút "Bắt đầu với N profile".

Thanh nổi dưới màn hình cho biết số thao tác đã làm và bỏ lỡ (**Xem từng profile** để xem riêng từng profile), có **Bỏ profile này ra** và **Dừng**. Đóng profile chính, hoặc khi không còn profile đi theo nào, thì tự dừng.

Giới hạn: thao tác tìm phần tử theo vị trí trên trang. Nếu trang ở profile đi theo khác đi (ngôn ngữ, bố cục) thì thao tác đó bị bỏ qua và đếm là bỏ lỡ. Không dùng cùng lúc với ghi kịch bản trên profile chính.

## 11. Đồng bộ và Team

### Camou Sync là gì

Camou Sync là máy chủ đồng bộ do bạn (hoặc người quản lý nhóm) tự chạy, trên máy chủ riêng hoặc trong mạng nội bộ. Nó đồng bộ profile, dữ liệu trình duyệt (cookie, đăng nhập…), proxy, extension, kịch bản và cài đặt giữa các máy, đồng thời là nền cho Team và chia sẻ phiên.

- Mọi thứ được mã hóa trên máy bạn trước khi gửi đi: máy chủ không đọc được gì.
- Cách dựng máy chủ (có sẵn Docker và HTTPS tự động) nằm ở `sync-server/README.md` trong mã nguồn. Phần dưới chỉ nói về việc dùng trong ứng dụng.

### Tạo tài khoản và đồng bộ lần đầu

1. **Cài đặt** → **Đồng bộ** → **Máy chủ đồng bộ**: nhập địa chỉ, ví dụ `https://sync.example.com`, bấm **Kiểm tra**.
2. Chọn **Tạo tài khoản**: nhập **Tên hiển thị**, **Email**, **Mật khẩu** (ít nhất 10 ký tự), **Nhập lại mật khẩu**, và **Mã mời** nếu máy chủ yêu cầu. Tài khoản đầu tiên trên máy chủ thành quản trị viên.
3. Hộp thoại **Mã khôi phục** hiện ra. Lưu mã ở nơi an toàn ngoài máy (trình quản lý mật khẩu, giấy); mã chỉ hiện một lần. Tích **Tôi đã lưu mã khôi phục ở nơi an toàn** → **Tôi đã lưu, tiếp tục**.
4. Hộp thoại "Đồng bộ lần đầu" hỏi làm gì với profile đang có:
   - **Đưa lên máy chủ**: gộp profile của máy này với những gì đã có trên máy chủ.
   - **Chỉ giữ trên máy này**: profile hiện có không được đồng bộ; profile tạo sau này thì có. Đổi lại được bất cứ lúc nào.

Mật khẩu là chìa khóa giải mã dữ liệu. Quên mật khẩu thì chỉ còn mã khôi phục; mất cả hai thì không ai, kể cả quản trị máy chủ, giải mã được dữ liệu.

Nếu địa chỉ máy chủ bắt đầu bằng `http://` và là máy khác, ứng dụng cảnh báo kết nối không mã hóa: chỉ dùng trong mạng nội bộ tin cậy.

### Thêm máy thứ hai

Cách 1, không cần gõ mật khẩu:

1. Trên máy mới: **Cài đặt** → **Đồng bộ**, nhập địa chỉ máy chủ, chọn **Từ máy khác**, bấm **Lấy mã**. Máy mới hiện một mã.
2. Trên máy đã đăng nhập: **Cài đặt** → **Đồng bộ** → **Đăng nhập máy khác**, nhập mã đó → **Tìm**.
3. So mã kiểm tra trên hai màn hình. Giống nhau thì bấm **Đồng ý**, khác thì bấm **Từ chối**.

Cách 2: trên máy mới chọn **Đăng nhập**, nhập email và mật khẩu.

**Mã kiểm tra khóa** trong cài đặt đồng bộ phải giống nhau trên mọi máy của bạn. Khác nhau nghĩa là có gì đó sai.

### Chọn những gì được đồng bộ

**Cài đặt** → **Đồng bộ** → **Đồng bộ những gì**:

| Mục | Gồm |
|---|---|
| **Profile** | Cấu hình, vân tay, nhóm, nhãn, trạng thái, mẫu và ảnh xem trước |
| **Dữ liệu trình duyệt** | Cookie, đăng nhập, lịch sử, bộ nhớ trang; chỉ gửi phần thay đổi, bỏ bộ nhớ đệm |
| **Proxy** | Danh sách proxy và nhóm proxy |
| **Extension** | Extension đã cài và tệp của chúng |
| **Kịch bản và bảng dữ liệu** | Không gồm lịch chạy và robot nuôi cookie (để không chạy hai lần) |
| **Cài đặt** | Ngôn ngữ, giao diện, phím tắt và vài lựa chọn khác; không gồm đường dẫn và khóa API |

Từng profile: chuột phải → **Chỉ giữ trên máy này** (không đồng bộ) hoặc **Đồng bộ profile này**. Danh sách **Profile chỉ giữ trên máy này** và nút **Đồng bộ tất cả** nằm trong cài đặt đồng bộ.

Thay đổi thường tới các máy khác sau vài giây. Các nút: **Đồng bộ ngay**; **Quét lại toàn bộ** (kiểm tra lại dữ liệu trình duyệt của mọi profile); **Tạm dừng** và **Tiếp tục**; **Đăng xuất** (profile và dữ liệu vẫn ở lại máy). Mục **Dung lượng trên máy chủ** cho biết bạn đang dùng bao nhiêu.

Trạng thái đồng bộ hiện ở cuối thanh bên: "Đã đồng bộ", "Đang đồng bộ…", "Không kết nối được máy chủ", "Đồng bộ lỗi", "Đang tạm dừng" hoặc "Đã bị đăng xuất". Bấm vào để mở cài đặt đồng bộ.

### Mở profile khi dùng nhiều máy

- Mỗi lúc chỉ một máy mở được một profile. Máy khác thử mở sẽ được báo profile đang mở ở máy nào.
- Nếu máy kia đã tắt hoặc bị treo: chuột phải profile → **Lấy quyền mở**. Chỉ làm khi chắc máy kia không còn mở profile; nếu không, những gì máy kia đổi sau đó có thể bị mất.
- Mất kết nối tới máy chủ vẫn mở được profile; dữ liệu được đồng bộ khi kết nối lại. Profile đóng lúc mất kết nối không giữ quyền mở lâu: quyền mở tự hết sau khoảng 2 phút, hoặc được trả ngay khi dữ liệu đã gửi xong.

### Xung đột, lịch sử và điểm khôi phục

- Hai máy cùng sửa một profile: ứng dụng gộp theo từng trường. Nếu cùng sửa một trường, bản sửa sau được giữ (tính theo lúc sửa, kể cả khi sửa lúc mất kết nối), bản kia nằm trong lịch sử và hiện trong mục xung đột. Khi không biết chắc bản nào sửa sau, ứng dụng lấy bản trên máy chủ và vẫn giữ bản của máy này trong lịch sử. Bấm **Dùng bản kia** để lấy lại bản bị bỏ qua, hoặc **Bỏ qua**, **Bỏ qua tất cả**.
- Lịch sử từng profile: khung chi tiết → **Lịch sử đồng bộ** → **Khôi phục** một phiên bản cũ (cấu hình hoặc dữ liệu trình duyệt).
- **Điểm khôi phục**: ảnh chụp mọi thứ trên máy chủ tại một thời điểm. Máy chủ tự tạo mỗi ngày và giữ 7 bản gần nhất. Bấm **Tạo điểm khôi phục** trước khi thay đổi lớn. **Khôi phục** đưa mọi máy về trạng thái đó; những gì tạo sau thời điểm đó bị xóa nhưng vẫn nằm trong lịch sử phiên bản.
- **Hoạt động gần đây**: ai, máy nào đã tạo, sửa, mở, đóng gì.

### Bảo vệ tài khoản đồng bộ

- **Đổi mật khẩu**: có thể tích **Đăng xuất mọi máy khác**. Mã khôi phục cũ vẫn dùng được.
- Quên mật khẩu: ở màn hình đăng nhập chọn **Khôi phục**, nhập email, **Mã khôi phục (XXXX-XXXX-…)** và mật khẩu mới → **Đặt mật khẩu mới**. Sau đó các máy khác phải đăng nhập lại và bạn nhận một mã khôi phục mới: hãy lưu mã mới.
- **Thiết bị**: danh sách máy đã đăng nhập (**Máy này** là máy bạn đang dùng). **Gỡ** máy bị mất hoặc nghi bị lộ, rồi đổi mật khẩu luôn.
- **Xóa tài khoản**: xóa tài khoản và mọi dữ liệu trên máy chủ; profile trên các máy vẫn còn. Phải chuyển hoặc xóa các team bạn sở hữu trước.

### Quản trị máy chủ đồng bộ

Tài khoản quản trị thấy thêm mục **Quản trị máy chủ**:

- **Đăng ký tài khoản mới**: **Ai cũng đăng ký được**, **Cần mã mời** hoặc **Đóng**.
- **Tạo mã mời**: mã chỉ hiện một lần và hết hạn sau 7 ngày; gửi cho người được mời.
- Danh sách tài khoản: **Cho làm quản trị** hoặc **Bỏ quản trị**, **Khóa** hoặc **Mở khóa**, xóa tài khoản.

### Làm việc nhóm với Team

Team là nơi chia sẻ profile với người khác trên cùng máy chủ đồng bộ. Mọi thứ trong team được mã hóa đầu-cuối bằng khóa riêng của team.

1. Đăng nhập đồng bộ (trang **Team** có nút **Mở Cài đặt đồng bộ** nếu bạn chưa đăng nhập).
2. Trang **Team** → **Tạo team**, đặt tên. Bạn là chủ team.
3. Thẻ **Thư mục** → **Tạo thư mục** để chia profile thành từng phần, giao cho từng người.
4. Thẻ **Thành viên** → **Thêm thành viên**: nhập email tài khoản đồng bộ của người đó → **Tìm**. So **Mã khóa** hiện ra với mã mà người đó thấy ở **Cài đặt** → **Đồng bộ** (**Mã kiểm tra khóa**) và đọc cho bạn qua kênh khác (điện thoại, chat). Trùng khớp nghĩa là máy chủ không tráo khóa. Chọn **Vai trò** và thư mục → **Thêm vào team**.
5. Chuyển profile vào team: chuột phải profile → **Chuyển vào nhóm** → dưới tên team, chọn một thư mục (hoặc **Không thư mục**); hoặc kéo profile thả vào team ở cột trái. Xác nhận. Mọi người có quyền với thư mục đó sẽ thấy và dùng được profile, kể cả cookie và đăng nhập. Profile đang mở không chuyển được.
6. Đưa profile ra khỏi team: **Chuyển vào nhóm** → chọn một nhóm dưới mục **Của tôi** (hoặc **Chưa có nhóm**). Profile thành của riêng bạn, người khác trong team không còn thấy.

Khi đã ở trong team, cột trái trang **Profile** có thêm phần Team với các thư mục của team.

| Vai trò | Được làm |
|---|---|
| **Chủ team** | Mọi việc, kể cả xóa team và giao quyền chủ team |
| **Quản trị** | Thêm, bớt người, đặt vai trò và thư mục, sửa mọi profile của team |
| **Thành viên** | Mở, sửa, thêm và xóa profile trong các thư mục được giao |
| **Chỉ xem** | Chỉ mở profile trong các thư mục được giao; không sửa được cấu hình |

Lưu ý:

- Mỗi lúc chỉ một người mở được một profile của team. Chủ team và quản trị có thể lấy quyền mở khi cần.
- **Mời ra khỏi team**: profile của team bị gỡ khỏi máy người đó; team đổi khóa mới nên họ không đọc được những gì ghi sau này. **Rời team** làm điều tương tự với chính bạn.
- **Giao quyền chủ team**: người kia thành chủ, bạn ở lại với vai trò quản trị.
- **Xóa team**: xóa mọi profile và dữ liệu của team khỏi máy chủ và máy của mọi thành viên, không hoàn tác được; phải gõ đúng tên team để xác nhận.
- Thẻ **Hoạt động**: ai đã làm gì. Chủ team và quản trị thấy việc của mọi người; thành viên và người xem chỉ thấy việc của chính mình. Thẻ **Thống kê** (7, 30 hoặc 90 ngày): **Lượt mở**, **Thời gian dùng**, **Người dùng**, **Đang mở**, xem **Theo ngày**, **Theo người**, **Theo profile**. Chủ team và quản trị xem được số liệu của mọi người; người khác chỉ xem được số liệu của chính mình.
- Một tài khoản sở hữu tối đa 50 team.

## 12. Cài đặt và bảo mật

### Các mục trong trang Cài đặt

Mở bằng **Cài đặt** ở cuối thanh bên (Ctrl+,). Thay đổi được lưu ngay (hiện "Đã lưu").

| Mục | Có gì |
|---|---|
| **Chung** | Ngôn ngữ, âm thanh thông báo, mẹo, xem lại hướng dẫn, tùy chỉnh phím tắt |
| **Giao diện** | Chế độ màu, màu chủ đạo, cỡ giao diện |
| **Khởi động và khay hệ thống** | Biểu tượng khay, thu xuống khay khi đóng, tự khởi động cùng máy |
| **Trình duyệt mặc định** | Đặt Camou Manager làm trình duyệt mặc định |
| **Cập nhật** | Phiên bản, kiểm tra và cài bản mới, máy chủ cập nhật |
| **Trình duyệt và GeoIP** | Nhân mặc định, cập nhật trình duyệt và GeoIP, máy chủ STUN kiểm tra UDP, chạy ẩn trên màn hình ảo (Linux), telemetry, Node.js, GitHub token |
| **Bảo vệ khi mở profile** | Chặn mở profile khi không có proxy ([mục 6](#chặn-mở-profile-khi-không-có-proxy)) |
| **Profile, sao lưu và khôi phục** | Thùng rác, số profile mở cùng lúc, sao lưu, khôi phục |
| **Đồng bộ** | Camou Sync ([mục 11](#11-đồng-bộ-và-team)) |
| **Bảo mật** | Két mã hóa, ẩn bí mật trong nhật ký, quyền truy cập file |
| **Nhật ký và chẩn đoán** | Mức chi tiết, số ngày giữ nhật ký, báo cáo lỗi, thông tin hệ thống |
| **Dữ liệu** | Thư mục dữ liệu, chế độ cầm tay, khôi phục cài đặt mặc định |

Trong **Trình duyệt và GeoIP**:

- **Nhân mặc định**: nhân của profile mới.
- **Kiểm tra bản trình duyệt mới**; **Tự tải bản mới** (tải ở nền, profile dùng bản mới từ lần mở sau); **Gỡ bản cũ sau khi cập nhật** (giữ lại bản đặt làm mặc định, các bản profile đã chọn riêng và bản đang có profile mở); **Nhận bản thử nghiệm** (bản alpha, beta có thể lỗi).
- **Tự cập nhật GeoIP**.
- **Máy chủ STUN để kiểm tra UDP**: xem [Kiểm tra proxy](#kiểm-tra-proxy).
- **Chạy ẩn trên màn hình ảo** (chỉ có trên Linux, bật sẵn): profile Camouwolf mở ẩn (robot nuôi cookie, kịch bản chạy không hiện cửa sổ, API, Trợ lý AI) chạy như có cửa sổ thật trên một màn hình ảo Xvfb riêng, thay vì chế độ headless của Chromium mà trang web đôi khi nhận ra. Màn hình ảo có cỡ theo vân tay và tắt khi profile đóng. Cần gói `xvfb` (Fedora: `xorg-x11-server-Xvfb`): gói `.deb` và `.rpm` đề nghị cài kèm; với AppImage, cài tay, ví dụ `sudo apt install xvfb`. Máy chưa có Xvfb thì profile vẫn chạy headless như cũ, và **Nhật ký** ghi một cảnh báo. Profile Camoucat không cần mục này.
- **Gửi telemetry của camoucore**: camoucore gửi thống kê sử dụng ẩn danh tới api.camoufox.com. Mặc định tắt.
- **Đường dẫn Node.js**: để trống thì ứng dụng dùng bản Node.js đi kèm (xem [Bộ máy không khởi động](#bộ-máy-không-khởi-động)).
- **GitHub token**: không bắt buộc; giúp tránh giới hạn 60 lần mỗi giờ khi ứng dụng xem danh sách bản phát hành trên GitHub.
- Ba mục trên được bộ máy đọc khi khởi động, nên đổi xong bộ máy khởi động lại. Nếu đang có profile mở, bộ máy chờ bạn đóng hết profile rồi mới khởi động lại (để không đóng trình duyệt của bạn), nên thay đổi có hiệu lực từ lúc đó. Đường dẫn Node.js không dùng được (không có file, không phải Node.js, hoặc bản quá cũ) thì ô này báo lý do và cho biết bộ máy đang chạy bằng Node.js nào.

Mục **Dữ liệu** → **Khôi phục cài đặt mặc định** → **Đặt lại**: đưa mọi cài đặt về mặc định; profile và dữ liệu không bị ảnh hưởng.

### Cập nhật ứng dụng

Bản cài chính thức tự kiểm tra bản mới khi mở ứng dụng (tùy chọn **Tự kiểm tra cập nhật khi mở ứng dụng**). Khi có bản mới, thanh tiêu đề hiện nhãn "Có bản cập nhật".

1. **Cài đặt** → **Cập nhật** → **Kiểm tra ngay** (hoặc lệnh **Kiểm tra cập nhật** trong bảng lệnh).
2. Có bản mới thì bấm **Tải và cài đặt**.
3. Cài xong, bấm **Khởi động lại**.

**Địa chỉ máy chủ cập nhật** và **Khóa công khai ký bản cập nhật**: để trống thì dùng nguồn cập nhật có sẵn trong bản cài chính thức. Bản tự build không có nguồn sẵn nên cập nhật tắt và ứng dụng báo "Chưa cấu hình máy chủ cập nhật." Khi đó, cập nhật bằng cách tải bộ cài mới và cài đè lên; dữ liệu của bạn vẫn giữ nguyên. Nếu bạn tự nhập địa chỉ máy chủ cập nhật mà để trống khóa công khai, ứng dụng báo thiếu khóa công khai và chưa cập nhật được: nhập cả hai ô.

### Đặt làm trình duyệt mặc định

Đặt Camou Manager làm trình duyệt mặc định để link bấm từ ứng dụng khác (email, chat…) đi vào Camou Manager thay vì trình duyệt thường:

1. **Cài đặt** → **Trình duyệt mặc định** → **Đặt làm mặc định**.
2. Windows mở mục Ứng dụng mặc định: chọn Camou Manager ở đó. macOS hỏi xác nhận. Trên Linux, ứng dụng tự đặt.
3. Muốn trả lại như cũ, bấm **Bỏ mặc định**.

Khi bạn bấm một link, hộp thoại "Mở link bằng profile nào?" hiện danh sách link. Chọn profile rồi bấm **Mở**: profile đang chạy thì link mở thành tab mới, chưa chạy thì profile được mở rồi vào link (profile có mật khẩu sẽ hỏi mật khẩu trước). Hộp thoại chọn sẵn profile bạn đã chọn lần trước, hoặc profile đang chạy, hoặc profile mở gần nhất. Tích **Luôn mở link bằng profile này** thì lần sau link mở thẳng bằng profile đó, không hỏi nữa; đổi lại ở **Cài đặt** → **Trình duyệt mặc định** (**Hỏi chọn profile mỗi khi mở link** và **Profile mở link**). Chưa có profile nào thì bấm **Tạo profile**, tạo xong hộp thoại hiện lại. **Sao chép link** để chép, **Bỏ qua** để đóng hộp thoại.

### Két mã hóa

Ứng dụng mã hóa các giá trị bí mật trước khi ghi ra đĩa: tài khoản, mật khẩu và cấu hình proxy, link đổi IP, ghi chú, mã 2FA, token API và GitHub, khóa của Trợ lý AI, khóa của tài khoản đồng bộ, token bot Telegram và địa chỉ webhook dùng để báo khi lịch chạy xong, giá trị biến và chữ gõ vào ô trong kịch bản, lịch sử trò chuyện với Trợ lý AI. Khóa của két nằm trong két của hệ điều hành: Keychain (macOS), Credential Manager (Windows), Secret Service, ví dụ GNOME Keyring (Linux). Vì vậy, chép riêng thư mục dữ liệu sang máy khác thì không đọc được các giá trị này.

**Cài đặt** → **Bảo mật**:

- **Két mã hóa**: "Đang mã hóa" là bình thường.
- **Nơi giữ khóa**: két của hệ điều hành, hoặc file `vault.key` trong thư mục dữ liệu (bản cầm tay, hoặc máy không có két). Khóa trong file kém an toàn hơn vì nó nằm cạnh dữ liệu, chỉ được bảo vệ bằng quyền file. Nếu sau này két của hệ điều hành dùng được, khóa tự chuyển vào đó (trừ bản cầm tay).
- **Ẩn bí mật trong nhật ký**: mật khẩu, token, khóa và link chia sẻ được thay bằng `***` trước khi ghi nhật ký hoặc báo cáo lỗi.
- **Quyền truy cập file**: thư mục dữ liệu chỉ tài khoản máy của bạn đọc được.

Không được mã hóa: file `api.json` (SDK cần đọc mã khóa; chỉ tài khoản của bạn đọc được), kịch bản tự động hóa và lịch sử trò chuyện với Trợ lý AI.

Khi két có vấn đề, ứng dụng báo ngay lúc mở (có nút **Mở Bảo mật**):

- Két của hệ điều hành chưa mở (két đang khóa, chưa đăng nhập phiên, hoặc chưa chạy): không mất gì. Mở khóa két rồi bấm **Thử lại**. Trong lúc đó proxy có mật khẩu chưa dùng được và đồng bộ tạm dừng. Nếu két mở muộn, ứng dụng đề nghị **Khởi động lại**.
- Không tìm thấy khóa của két (két bị xóa hoặc đặt lại, hoặc thư mục dữ liệu được chép từ máy khác): nếu khôi phục được két cũ, bấm **Thử lại**. Nếu không, bấm **Tạo két mới** → **Bỏ và tạo két mới**: mọi mật khẩu proxy, mã 2FA, ghi chú, token và khóa AI cũ bị bỏ, phải nhập lại; profile, cookie và dữ liệu trình duyệt vẫn còn. Ứng dụng sẽ khởi động lại. Mục **Giá trị không đọc được** cho biết bao nhiêu giá trị cần nhập lại.

### Nhật ký và báo cáo lỗi

Trang **Nhật ký** (thanh bên, hoặc Ctrl+7):

- **Trực tiếp**: các dòng nhật ký mới nhất. **File nhật ký**: xem các file nhật ký đã lưu.
- Lọc theo nội dung và theo mức (**Mọi mức** hoặc một mức), bật **Tự cuộn**.
- **Mở thư mục**: mở thư mục nhật ký. **Xóa nhật ký**: xóa toàn bộ file nhật ký.
- **Xuất báo cáo lỗi**: xem [Gửi báo cáo lỗi](#gửi-báo-cáo-lỗi).

**Cài đặt** → **Nhật ký và chẩn đoán**:

- **Mức chi tiết của nhật ký**: **Thông thường**, **Chi tiết (gỡ lỗi)**, **Rất chi tiết**. Khi gặp lỗi khó, chọn **Chi tiết (gỡ lỗi)**, làm lại thao tác bị lỗi rồi xuất báo cáo; xong việc thì đặt lại **Thông thường**.
- **Giữ nhật ký trong (ngày)**: 3, 7, 14 (mặc định), 30 hoặc 90 ngày.
- **Xem nhật ký**, **Xuất báo cáo lỗi**, và bảng **Thông tin hệ thống**.

### Thư mục dữ liệu

Mọi profile, cài đặt và nhật ký nằm trong thư mục dữ liệu:

| Hệ điều hành | Thư mục dữ liệu |
|---|---|
| Windows | `%APPDATA%\dev.camoumanager.desktop` |
| macOS | `~/Library/Application Support/dev.camoumanager.desktop` |
| Linux | `~/.local/share/dev.camoumanager.desktop` |
| Bản cầm tay | Thư mục `data` cạnh file chạy |

Mở nhanh: **Cài đặt** → **Dữ liệu** → **Thư mục dữ liệu** → **Mở**, hoặc lệnh **Mở thư mục dữ liệu** trong bảng lệnh. Bên trong có `profiles` (dữ liệu từng profile), `browsers` (các nhân trình duyệt đã tải), `logs` (nhật ký), `settings.json` (cài đặt)…

Đừng sửa hay xóa file trong thư mục này khi ứng dụng đang chạy. Muốn chuyển sang máy khác, dùng [sao lưu và khôi phục](#sao-lưu-và-khôi-phục-toàn-bộ) hoặc [đồng bộ](#11-đồng-bộ-và-team) thay vì chép tay thư mục.

### Chế độ cầm tay

Chế độ cầm tay (portable) để dữ liệu nằm ngay cạnh file chạy, ví dụ để mang cả ứng dụng và profile theo USB.

Tạo bản cầm tay:

1. Đặt ứng dụng vào thư mục bạn muốn mang theo:
   - Windows: chép cả thư mục cài đặt của Camou Manager (thư mục chứa file chạy `.exe`) sang USB hoặc thư mục khác.
   - Linux: dùng file `.AppImage`, đặt vào thư mục muốn dùng.
   - macOS: đặt `Camou Manager.app` vào thư mục muốn dùng.
2. Tạo một file rỗng tên đúng là `portable` (không có đuôi) cạnh file chạy: cạnh file `.exe` trên Windows, cạnh file `.AppImage` trên Linux, trong thư mục chứa `Camou Manager.app` trên macOS.
3. Chạy ứng dụng từ chỗ đó. Dữ liệu sẽ nằm trong thư mục `data` bên cạnh. **Cài đặt** → **Dữ liệu** → **Chế độ cầm tay (portable)** báo đang chạy ở chế độ cầm tay.

Chuyển profile đang có sang bản cầm tay: ở bản thường, dùng **Sao lưu…** (tích **Kèm dữ liệu trình duyệt**, đặt mật khẩu); ở bản cầm tay, dùng **Khôi phục…** với file đó.

Lưu ý:

- Khóa két của bản cầm tay nằm trong file `vault.key` cạnh dữ liệu: ai cầm USB là đọc được mật khẩu proxy, token… Hãy giữ USB cẩn thận.
- Trên Windows, ứng dụng giới hạn quyền thư mục cầm tay cho tài khoản của bạn, hệ thống và quản trị viên.
- Ngoài hồ sơ và cài đặt, thư mục `data` còn giữ kích thước và vị trí cửa sổ, dữ liệu của giao diện, và trên Linux những gì trình duyệt ghi vào thư mục nhà (thư mục `home`: cấu hình, báo cáo lỗi, kho chứng chỉ, thư mục Downloads). Vẫn ghi ra máy đang dùng: bộ nhớ đệm của trình điều khiển đồ họa và GStreamer trong `~/.cache`, những gì môi trường máy tính tự ghi cho mọi ứng dụng (dconf, IBus, gvfs, kho khóa, âm thanh) và file tạm trong `/tmp` khi đang chạy. Trên Windows và macOS, trình duyệt vẫn ghi thư mục cấu hình của chúng trong thư mục người dùng.
- Trên Ubuntu 23.10 trở lên, Camouwolf của bản cầm tay chạy không có sandbox (xem [Cài trên Linux](#cài-trên-linux)).
- Script dùng SDK với bản cầm tay: đặt biến môi trường `CAMOU_MANAGER_DATA` là thư mục `data`.
- Muốn quay về chế độ thường: xóa file `portable` và dời thư mục `data` đi chỗ khác. Còn thấy thư mục `data` của lần chạy cầm tay trước thì ứng dụng vẫn chạy ở chế độ cầm tay.

### Sao lưu định kỳ

- Sao lưu toàn bộ mỗi tuần, và trước khi cập nhật hay đổi máy: **Sao lưu…**, tích **Kèm dữ liệu trình duyệt** nếu muốn giữ đăng nhập, đặt mật khẩu, cất file ở nơi khác máy (ổ ngoài, kho lưu trữ trực tuyến).
- Thỉnh thoảng thử khôi phục bản sao lưu (ví dụ trên một bản cầm tay) để chắc file dùng được.
- Nếu dùng Camou Sync, máy chủ có thêm điểm khôi phục tự động mỗi ngày.
- Ghi lại riêng, ở nơi an toàn: mật khẩu của các profile, mật khẩu file sao lưu, mã khôi phục Camou Sync.

## 13. Câu hỏi thường gặp và xử lý sự cố

### Bộ máy không khởi động

Trang **Trình duyệt** báo **Bộ máy chưa chạy được**, hoặc dòng "Đang khởi động bộ máy…" kéo dài.

1. Chờ thêm: trên máy yếu hoặc đang bận, bộ máy có thể mất 50 đến 90 giây mới sẵn sàng.
2. Bấm **Thử lại**.
3. Nếu vẫn lỗi, bấm **Chọn Node.js** và chọn một bản Node.js 22.15 trở lên đã cài trên máy (hoặc nhập ở **Cài đặt** → **Trình duyệt và GeoIP** → **Đường dẫn Node.js**). Để trống ô này thì ứng dụng dùng bản đi kèm, rồi tới bản có sẵn trên máy.
4. Xem **Nhật ký** để biết lý do, rồi [gửi báo cáo lỗi](#gửi-báo-cáo-lỗi) nếu cần.

### Mở ứng dụng mà không thấy cửa sổ

Ứng dụng có thể đang ở khay hệ thống: bấm vào biểu tượng ở khay, hoặc chuột phải → "Mở Camou Manager". Mở Camou Manager thêm lần nữa từ menu ứng dụng cũng làm cửa sổ hiện lên. Nếu bạn bật **Tự khởi động cùng máy** cùng **Khi tự khởi động, chỉ hiện ở khay**, ứng dụng khởi động mà không bật cửa sổ là đúng.

### Tải trình duyệt bị lỗi

- Kiểm tra kết nối mạng, rồi bấm tải lại.
- Lỗi khi lấy danh sách phiên bản nhiều lần trong một giờ: nhập **GitHub token** ở **Cài đặt** → **Trình duyệt và GeoIP**, hoặc chờ một lúc.
- Bản đã cài có nhãn **Hỏng** hoặc **Chưa xác minh**, hoặc profile mở lỗi sau khi máy tắt đột ngột: bấm **Kiểm tra tệp**, rồi **Sửa (tải lại)**.
- Thẻ của nhân báo chưa có bản cho hệ điều hành hoặc kiến trúc máy này: nhân đó chưa hỗ trợ máy của bạn; dùng nhân còn lại.

### Profile không mở được

| Thông báo | Cách xử lý |
|---|---|
| Chưa cài trình duyệt cho nhân này | Cài ở trang **Trình duyệt** ([Tải nhân trình duyệt](#tải-nhân-trình-duyệt)) |
| Lỗi vân tay | [Kiểm tra vân tay](#kiểm-tra-vân-tay); nếu cần, **Tạo vân tay mới** |
| Ổ đĩa gần đầy | Giải phóng ổ đĩa (cần trống ít nhất khoảng 300 MB); xóa dữ liệu không cần ở mục **Dữ liệu** của profile; **Dọn sạch thùng rác** |
| Proxy không phản hồi, hoặc không tìm thấy địa chỉ proxy | Xem [Proxy chết hoặc không vào được web](#proxy-chết-hoặc-không-vào-được-web) |
| Đã chặn mở: profile không có proxy hoặc VPN | Bấm **Mở cài đặt proxy** rồi gán proxy, hoặc bật **Cho phép kết nối trực tiếp** nếu profile cố ý chạy không proxy ([Chặn mở profile khi không có proxy](#chặn-mở-profile-khi-không-có-proxy)) |
| Profile đang khóa | Bấm **Mở khóa**, nhập mật khẩu |
| Profile đang mở trên máy khác | Xem [Profile đang mở trên máy khác](#profile-đang-mở-trên-máy-khác) |
| Trình duyệt bị đóng bất thường hoặc không phản hồi | Bấm **Buộc dừng** nếu cần, mở lại; xem **Lịch sử hoạt động** và **Nhật ký** |

### Proxy chết hoặc không vào được web

1. Trang **Proxy** → **Kiểm tra** proxy đó. Nếu **Không hoạt động**: kiểm tra lại host, cổng, tên đăng nhập, mật khẩu, và đúng **Loại** (HTTP hay SOCKS5) theo nhà cung cấp.
2. Proxy còn hạn nhưng chậm: xem độ trễ; đổi sang proxy khác bằng **Gán cho hồ sơ…** với **Chỉ proxy hoạt động**.
3. Proxy xoay theo link: bấm **Đổi IP** hoặc kiểm tra **Link đổi IP**.
4. Profile mở được nhưng một số trang không vào được: xem khung chi tiết → **Lưu lượng lần chạy này** có báo kết nối lỗi không; kiểm tra danh sách **Không qua proxy với**; nhớ rằng proxy HTTP và AmneziaWG không đi được UDP.
5. Lọc trạng thái **Không hoạt động** ở trang **Proxy** để tìm và thay các proxy chết một lần.

### Profile bị khóa hoặc quên mật khẩu

- Profile có mật khẩu luôn bị khóa sau khi khởi động lại ứng dụng: bấm **Mở khóa**, nhập mật khẩu. Gợi ý (nếu có) hiện trong hộp thoại mở khóa.
- Quên mật khẩu: không có cách lấy lại dữ liệu đã mã hóa. Nếu có bản sao lưu từ trước khi đặt mật khẩu, có thể khôi phục profile từ bản đó.
- Quên mật khẩu tài khoản Camou Sync: dùng mã khôi phục ([Bảo vệ tài khoản đồng bộ](#bảo-vệ-tài-khoản-đồng-bộ)).

### Profile đang mở trên máy khác

Khi dùng đồng bộ hoặc Team, mỗi lúc chỉ một máy (một người) mở được một profile. Đóng profile ở máy kia. Nếu máy kia đã tắt hoặc treo, chuột phải profile → **Lấy quyền mở**.

### Kiểm tra vân tay báo lệch

Xem bảng ở [Kiểm tra vân tay](#kiểm-tra-vân-tay). Thường gặp nhất là múi giờ hoặc ngôn ngữ đặt tay không hợp với IP của proxy: đặt **Múi giờ** và **Ngôn ngữ** về **Tự động**, và tải GeoIP. Báo hệ điều hành không giả được: đổi **Hệ điều hành giả lập** hoặc dùng nhân Camoucat.

### Nhập cookie rồi mà chưa đăng nhập

- Profile đang đóng: cookie phiên chỉ được thêm ở lần mở tới; hãy mở profile.
- Kiểm tra tên miền của cookie (có dấu chấm đầu hay không) và hạn dùng.
- Một số trang hủy phiên khi thấy đăng nhập từ IP hoặc thiết bị khác: dùng proxy cùng khu vực với nơi lấy cookie.

### Lịch chạy hoặc robot không chạy

- Ứng dụng phải đang mở (để ở khay hệ thống cũng được). Có thể bật **Tự khởi động cùng máy**.
- Kiểm tra công tắc **Theo lịch** của tác vụ và giờ của máy.
- Lượt trước chưa xong thì lần hẹn kế tiếp bị bỏ qua.
- Lỡ giờ vì ứng dụng tắt: bật **Nếu lỡ giờ vì ứng dụng đang tắt, chạy bù một lần khi mở lại** cho lịch chạy.

### Không thấy bản cập nhật

- Bản tự build không có nguồn cập nhật: ứng dụng báo "Chưa cấu hình máy chủ cập nhật." Hãy tải bộ cài mới và cài đè.
- Bản chính thức: kiểm tra tùy chọn **Tự kiểm tra cập nhật khi mở ứng dụng**, rồi bấm **Kiểm tra ngay**. Bản mới chỉ hiện sau khi đã được phát hành chính thức.
- Nếu cập nhật tự động không được, tải bộ cài mới ở trang phát hành và cài đè; dữ liệu của bạn vẫn giữ nguyên.

### Linux báo Camouwolf chạy không sandbox

Trên Ubuntu 23.10 trở lên, sandbox của Chromium cần hồ sơ AppArmor đi kèm gói `.deb`. Để Camouwolf có sandbox: cài bằng file `.deb` và dùng thư mục dữ liệu mặc định (không dùng chế độ cầm tay). Với AppImage, Camouwolf vẫn chạy được nhưng không có lớp cách ly này. Xem thêm [Cài trên Linux](#cài-trên-linux).

### Gửi báo cáo lỗi

1. Nếu lỗi khó tái hiện: **Cài đặt** → **Nhật ký và chẩn đoán** → **Mức chi tiết của nhật ký** → **Chi tiết (gỡ lỗi)**, rồi làm lại thao tác bị lỗi.
2. Bấm **Xuất báo cáo lỗi** (trang **Nhật ký**, trang **Cài đặt**, hoặc bảng lệnh).
3. Ghi mô tả lỗi: bạn làm gì, mong gì, thấy gì.
4. Bấm **Lưu** rồi chọn nơi lưu. Ứng dụng tạo một file `.zip` gồm thông tin máy, cài đặt và nhật ký; mật khẩu và token đã được ẩn.
5. Gửi file zip cho người hỗ trợ bạn, hoặc đính kèm khi báo lỗi ở nơi bạn tải ứng dụng. File có thể chứa tên profile và địa chỉ trang web bạn đã mở: nên gửi riêng, đừng đăng công khai.

Nhật ký nằm trong thư mục `logs` của [thư mục dữ liệu](#thư-mục-dữ-liệu); mở nhanh bằng **Mở thư mục** trên trang **Nhật ký**. Mật khẩu, token, khóa và link chia sẻ trong nhật ký đã được thay bằng `***`.

## 14. Phím tắt mặc định

Đổi phím tắt ở trang **Phím tắt** ([Đổi phím tắt](#đổi-phím-tắt)).

| Windows, Linux | macOS | Lệnh |
|---|---|---|
| Ctrl+K | ⌘K | **Mở bảng lệnh nhanh** |
| Ctrl+1 | ⌘1 | **Đi tới Profile** |
| Ctrl+2 | ⌘2 | **Đi tới Proxy** |
| Ctrl+3 | ⌘3 | **Đi tới Extension** |
| Ctrl+4 | ⌘4 | **Đi tới Cookie** |
| Ctrl+5 | ⌘5 | **Đi tới Tự động hóa** |
| Ctrl+6 | ⌘6 | **Đi tới Trình duyệt** |
| Ctrl+8 | ⌘8 | **Đi tới Team** |
| Ctrl+7 | ⌘7 | **Đi tới Nhật ký** |
| Ctrl+, | ⌘, | **Mở Cài đặt** |
| Ctrl+/ | ⌘/ | **Mở trang Phím tắt** |
| Ctrl+Shift+L | ⌘⇧L | **Đổi sáng/tối** |
| Ctrl+B | ⌘B | **Thu gọn/mở rộng thanh bên** |
| Ctrl+N | ⌘N | **Tạo profile mới** |
| Ctrl+F | ⌘F | **Tìm kiếm trong trang** |
| Ctrl+= | ⌘= | **Phóng to giao diện** |
| Ctrl+- | ⌘- | **Thu nhỏ giao diện** |
| Ctrl+0 | ⌘0 | **Cỡ giao diện mặc định** |
| Ctrl+W | ⌘W | **Ẩn xuống khay** |
| Ctrl+Q | ⌘Q | **Thoát ứng dụng** |

Phím trong danh sách profile (trang **Profile**, không đổi được):

| Phím | Tác dụng |
|---|---|
| Ctrl+A (⌘A) | Chọn mọi profile đang hiện |
| Esc | Bỏ chọn |
| Mũi tên lên, xuống | Chuyển dòng; giữ Shift để chọn một dải |
| Enter | Sửa profile đang chọn |
| Ctrl+Enter (⌘Enter) | Mở các profile đang chọn |
| F2 | Đổi tên |
| Delete (trên Mac: fn+Delete) | Bỏ vào thùng rác; trong **Thùng rác** là xóa vĩnh viễn (có hỏi lại) |

Phím khác:

| Nơi | Phím | Tác dụng |
|---|---|---|
| Bảng lệnh nhanh | Mũi tên, Enter, Esc | Chọn, chạy lệnh, đóng |
| Ô tìm kiếm trang **Profile** | Esc | Xóa nội dung tìm |
| Trang **Phím tắt** | Esc, Backspace | Hủy đổi, xóa phím tắt |
| Ô chat của Trợ lý AI | Enter, Shift+Enter | Gửi, xuống dòng |
