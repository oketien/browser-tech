# Kiểm thử

Camou Manager có sáu lớp kiểm thử. CI (`.github/workflows/ci.yml`) chạy năm lớp đầu mỗi lần đẩy lên `main` hoặc mở pull request; lớp kiểm thử chức năng chạy trên máy (cần trình duyệt thật).

| Lớp | Lệnh | Chạy trên CI |
|---|---|---|
| Engine (camoucore, proxy, cookie, kịch bản…) | `npm test --prefix engine` | Linux, Windows, macOS |
| Lõi Rust | `cargo test` trong `src-tauri` | Linux, Windows, macOS |
| Giao diện, với backend giả | `npm run test:e2e` | Linux, Windows, macOS |
| Ứng dụng thật (test khói) | `npm run test:app` | Linux, Windows |
| Chức năng, với trình duyệt thật | `npm run test:functional` | Không (chạy trên máy Linux) |
| Bản dịch (đủ khóa, số nhiều, biến) | `npm run check:locales` | Linux, Windows, macOS |
| Script phát hành, hai SDK, máy chủ đồng bộ | `npm run test:scripts`, `npm test` trong `sdk/node`, `python3 -m unittest` trong `sdk/python`, `cargo test` trong `sync-server` | Linux (máy chủ đồng bộ), cả 3 (còn lại) |

## Giao diện (`e2e/`)

Playwright chạy bản build của giao diện (`dist/`) trong Chromium. Không có Rust, engine hay trình duyệt: `e2e/fake/` đứng thay phía Rust bằng module `@tauri-apps/api/mocks` của Tauri, giữ một trạng thái nhỏ trong bộ nhớ (profile, proxy, cài đặt…) và gửi sự kiện như phía Rust.

```sh
npm run test:e2e                     # build rồi chạy
npx playwright test -c e2e           # đã có dist/
npx playwright test -c e2e profiles  # chỉ một file
npx playwright show-trace test-results/e2e/<test>/trace.zip   # xem lại test hỏng
```

Lần đầu cần tải Chromium của Playwright: `npx playwright install chromium`.

Mỗi test tự kiểm thêm hai điều sau khi chạy xong: trang không báo lỗi nào ra console, và giao diện không gọi lệnh nào mà backend giả không biết (`fake.unhandled()`). Khi giao diện gọi một lệnh mới, thêm cách trả lời vào `e2e/fake/handlers.ts` với đúng dạng dữ liệu phía Rust trả.

Viết test mới:

- `test.use({ fakeOptions: { profiles: [...], proxies: [...], settings: {...} } })` đặt dữ liệu ban đầu (xem `FakeOptions` trong `e2e/fake/state.ts`).
- `fake.calls("profiles_create")` xem giao diện đã gửi gì; `fake.state()` xem trạng thái sau đó; `fake.emit(event, payload)` gửi sự kiện như phía Rust; `fake.failNext(cmd, message)` cho lệnh kế tiếp báo lỗi.
- Test về ngôn ngữ khác (`e2e/tests/languages.spec.ts`) đọc chữ cần tìm từ chính `src/locales/<mã>.json`, không chép tay; thiếu file thì test đó tự bỏ qua.
- Chọn phần tử theo vai trò và chữ tiếng Việt trên giao diện. Dòng trong danh sách profile có `data-profile`; nhấp vào tên trong dòng (`profileRow(page, name).getByText(name)`) chứ không nhấp giữa dòng, vì cột cuối có nút **Mở**.

Phần này không kiểm được những gì chỉ phía Rust và engine làm (đọc ghi file, mở trình duyệt, mạng); các lớp kia lo việc đó.

## Ứng dụng thật (`e2e/app/`)

`e2e/app/smoke.test.mjs` điều khiển ứng dụng thật (lõi Rust, engine Node.js và camoucore, cửa sổ) qua [tauri-driver](https://v2.tauri.app/develop/tests/webdriver/): mở ứng dụng, chờ engine chạy, tạo một profile Camoucat (engine thật sinh vân tay, không tải trình duyệt nào), rồi mở lại ứng dụng xem profile còn đó. tauri-driver chưa hỗ trợ macOS nên lớp này chỉ chạy trên Linux và Windows.

Test chép file chạy sang một thư mục tạm và chạy ở chế độ cầm tay (`CAMOU_MANAGER_PORTABLE=1`): dữ liệu và khóa của két nằm trong thư mục đó, xóa khi xong. Cuối mỗi lần mở, test gọi lệnh thoát của ứng dụng: đóng cửa sổ chỉ thu ứng dụng xuống khay.

Cần có:

- `tauri-driver`: `cargo install tauri-driver --locked`.
- Linux: `WebKitWebDriver` cùng phiên bản với WebKitGTK của máy (gói `webkit2gtk-driver`, trên Ubuntu 26.04 là `webkitgtk-webdriver`), Xvfb nếu không có màn hình.
- Windows: `msedgedriver.exe` đúng phiên bản WebView2 của máy (xem bước msedgedriver trong `ci.yml`).

```sh
npm run test:app    # build engine, build ứng dụng bản debug (giao diện nằm trong file chạy), chạy test
```

Trên Linux, nên chạy trong một màn hình ảo và một phiên D-Bus riêng, với `HOME` và `XDG_RUNTIME_DIR` trỏ vào thư mục tạm, để test không thấy keyring hay dữ liệu của bạn:

```sh
T=$(mktemp -d); mkdir -m 700 "$T/run"
xvfb-run -a env HOME="$T" XDG_RUNTIME_DIR="$T/run" CARGO_TARGET_DIR="$CARGO_TARGET_DIR" \
  dbus-run-session -- node --test e2e/app/smoke.test.mjs
```

Biến môi trường: `APP_BINARY` (mặc định bản debug trong `CARGO_TARGET_DIR` hoặc `src-tauri/target`), `TAURI_DRIVER`, `NATIVE_DRIVER` (đường dẫn WebKitWebDriver hoặc msedgedriver), `DRIVER_PORT` (4444), `KEEP_APP_DATA=1` giữ lại thư mục tạm. Test hỏng thì ảnh chụp cửa sổ nằm trong `test-results/app/`.

## Chức năng với trình duyệt thật (`e2e/functional/`)

Lớp này trả lời câu hỏi "dùng thật có chạy không": ứng dụng thật (bản debug), engine thật, Camoucat và Camouwolf thật, mở profile, đi qua proxy, đọc vân tay từ trong trang, đồng bộ hai máy với máy chủ Camou Sync chạy tại máy... Khoảng 400 test, chia theo mảng: `browsers-*` (tải, phiên bản, cập nhật, GeoIP, công cụ), `fingerprint-*`, `profiles-*`, `proxy-*`, `cookies-ext-*`, `automation-*`, `sync*`, `app-*`. Chỉ chạy trên Linux.

Mỗi file test tự dựng một "hộp cát" bằng `e2e/functional/harness.mjs`: màn hình Xvfb riêng (từ :120, không bao giờ :99), phiên D-Bus riêng, HOME, XDG và thư mục runtime riêng, bản app chạy cầm tay trong `~/.cache/camou-func/<tên>-*`, cổng tự chọn, API cục bộ bật sẵn kèm mã khóa. Biến `WAYLAND_DISPLAY` bị bỏ để không cửa sổ nào hiện lên màn hình thật. Xong thì tắt hết tiến trình và xóa thư mục. Tối đa `FUNC_SLOTS` (mặc định 5) app chạy cùng lúc trên cả máy.

Trình duyệt không được tải lại cho từng test: đặt sẵn các thư mục `browsers/`, `tools/` (và `geoip/` nếu có) của một bản cài vào `FUNC_SEED` (mặc định `~/.cache/camou-func/seed`), test sẽ hard-link chúng vào từng hộp cát. Cách dễ nhất là mở app, tải Camoucat và Camouwolf ở trang Trình duyệt, rồi chép (`cp -al`) hai thư mục đó từ thư mục dữ liệu của app. Nên đặt thêm `camouwolf-addons/` (extension mặc định uBlock Origin Lite mà camoucore tải ở lần mở Camouwolf đầu tiên, khoảng 9 MB): chép thư mục `cache/engine/camouwolf/addons` từ dữ liệu của app sau một lần mở Camouwolf. Thiếu nó thì mỗi hộp cát tự tải lại, và mạng chậm có thể làm lần mở đầu quá 180 giây.

```sh
npm run build --prefix engine
npx tauri build --debug --no-bundle
TAURI_DRIVER=... NATIVE_DRIVER=/usr/bin/WebKitWebDriver npm run test:functional
node --test e2e/functional/proxy-traffic.test.mjs     # một file
```

Biến môi trường: `FUNC_SEED`, `FUNC_WORK_ROOT` (mặc định `~/.cache/camou-func`, nên ở ổ nhanh), `FUNC_SLOTS`, `FUNC_FAST_ENGINE=0` (chạy engine từ `engine/dist` thay vì bản chép ra ổ nhanh), `KEEP_APP_DATA=1` (giữ hộp cát để xem), cùng `APP_BINARY`, `TAURI_DRIVER`, `NATIVE_DRIVER` như test khói. Ảnh chụp khi hỏng nằm trong `test-results/functional/`.

Một số test cần internet theo đúng cách app dùng (tải bản trình duyệt khi thử tải, tải cơ sở dữ liệu GeoIP); proxy, máy chủ STUN, máy chủ đồng bộ, máy chủ mô hình AI giả... đều chạy tại máy.
