# Camou Manager

Ứng dụng desktop quản lý profile cho hai trình duyệt anti-detect:
Camouwolf (nhân Chromium) và Camoucat (nhân Firefox).

Kế hoạch đầy đủ: [PLAN.md](PLAN.md). Thay đổi theo phiên bản: [CHANGELOG.md](CHANGELOG.md).

## Cấu trúc

- `src/`: giao diện (React, TypeScript, Tailwind).
- `src-tauri/`: lõi Rust (Tauri 2): cài đặt, nhật ký, khay hệ thống, trình duyệt mặc định, cập nhật.
- `engine/`: chương trình phụ Node.js chạy `camoucore` để tải và mở trình duyệt.
- `sync-server/`: máy chủ đồng bộ Camou Sync, tự chạy bằng một file hoặc Docker. Xem [sync-server/README.md](sync-server/README.md).

## Chạy khi phát triển

Cần Node.js 22.15 trở lên, Rust (rustup) và, trên Linux:
`libwebkit2gtk-4.1-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev`.

```
npm install
(cd engine && npm ci && npm run build)
npm run tauri dev
```

## Kiểm tra

```
npx tsc --noEmit                         # kiểu dữ liệu giao diện
cd src-tauri && cargo test               # kiểm thử lõi Rust
cd engine && npm test                    # kiểm thử engine
npm run test:scripts                     # kiểm thử script phát hành
npm run test:e2e                         # giao diện, với backend giả (Playwright)
npm run test:app                         # ứng dụng thật qua tauri-driver (Linux, Windows)
```

GitHub Actions chạy các kiểm tra này (cùng test SDK và máy chủ đồng bộ) trên
Linux, Windows và macOS mỗi lần đẩy lên `main`. Chi tiết: [docs/TESTING.md](docs/TESTING.md).

## Build

```
npm run release                          # bộ cài cho hệ điều hành hiện tại
```

`npm run release` dùng thêm `src-tauri/tauri.release.conf.json`: trước khi đóng
gói, `scripts/bundle-engine.mjs`
- gộp engine bằng esbuild vào `src-tauri/resources/engine/` (chỉ camoucore,
  playwright-core, impit và các gói chúng cần được chép nguyên, vì chúng đọc file
  của chính mình khi chạy);
- tải Node.js (phiên bản ghi trong script, đối chiếu SHA-256 với SHASUMS256.txt
  của nodejs.org) thành `src-tauri/binaries/camou-node-<target>`. Ứng dụng dùng
  bản này trước Node.js của máy. Bộ nhớ đệm ở `~/.cache/camou-manager-build`
  (đổi bằng `CAMOU_NODE_CACHE`).

Linux cho ra AppImage, .deb và .rpm. Gói .deb kèm hồ sơ AppArmor để Camouwolf
dùng được sandbox trên Ubuntu 23.10 trở lên (cài khi hệ thống có AppArmor abi
4.0); AppImage và .rpm thì Camouwolf chạy không sandbox nếu hệ thống chặn user
namespace, ứng dụng tự nhận ra và ghi cảnh báo.

Windows cho ra bộ cài NSIS (`-setup.exe`) và `.msi`, macOS cho ra `.dmg`. Mỗi hệ
điều hành chỉ build được bộ cài của chính nó. GitHub Actions build cả 4 nền
(Linux, Windows, macOS Apple Silicon và Intel) khi đẩy tag `v<phiên bản>`; cách
phát hành, khóa cập nhật và chứng chỉ ký số xem [docs/RELEASING.md](docs/RELEASING.md).

## Chế độ cầm tay

Đặt một file tên `portable` cạnh file chạy (hoặc cạnh file AppImage). Dữ liệu
sẽ nằm trong thư mục `data` bên cạnh thay vì thư mục ứng dụng của hệ điều hành.

Cũng nằm trong `data`: kích thước và vị trí cửa sổ (`window-state.json`), dữ
liệu của WebView giao diện (`webview/`), và trên Linux những gì trình duyệt
ghi vào thư mục nhà (`home/`: `~/.camoucat`, thư mục cấu hình của Camouwolf,
báo cáo lỗi kèm bản dump bộ nhớ và kho chứng chỉ NSS của Chromium, thư mục
Downloads). Còn ghi ra ngoài: bộ nhớ đệm của trình điều khiển đồ họa (Mesa,
NVIDIA) và GStreamer trong `~/.cache`, những gì môi trường máy tính tự ghi cho
mọi ứng dụng (dconf, IBus, gvfs, gnome-keyring, PulseAudio) và file tạm của
Chromium trong `/tmp` khi đang chạy. Trên Windows và macOS, trình duyệt vẫn ghi thư mục cấu hình của chúng
trong thư mục người dùng.
