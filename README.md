# Camou Manager

Ứng dụng desktop quản lý profile cho hai trình duyệt anti-detect:
Camouwolf (nhân Chromium) và Camoucat (nhân Firefox).

Kế hoạch đầy đủ: [PLAN.md](PLAN.md). Thay đổi theo phiên bản: [CHANGELOG.md](CHANGELOG.md).

## Cấu trúc

- `src/`: giao diện (React, TypeScript, Tailwind).
- `src-tauri/`: lõi Rust (Tauri 2): cài đặt, nhật ký, khay hệ thống, trình duyệt mặc định, cập nhật.
- `engine/` (sắp có, nhóm B): chương trình phụ Node.js chạy `camoucore` để tải và mở trình duyệt.

## Chạy khi phát triển

Cần Node.js 22.15 trở lên, Rust (rustup) và, trên Linux:
`libwebkit2gtk-4.1-dev libxdo-dev libayatana-appindicator3-dev librsvg2-dev`.

```
npm install
npm run tauri dev
```

## Kiểm tra

```
npx tsc --noEmit                         # kiểu dữ liệu giao diện
cd src-tauri && cargo test               # kiểm thử lõi Rust
```

## Build

```
npm run tauri build                      # bộ cài cho hệ điều hành hiện tại
```

## Chế độ cầm tay

Đặt một file tên `portable` cạnh file chạy (hoặc cạnh file AppImage). Dữ liệu
sẽ nằm trong thư mục `data` bên cạnh thay vì thư mục ứng dụng của hệ điều hành.
