# Build và phát hành

## Hai workflow trên GitHub Actions

| Workflow | Chạy khi | Làm gì |
|---|---|---|
| `CI` (`.github/workflows/ci.yml`) | Mỗi lần đẩy lên `main`, mỗi pull request | Kiểm tra kiểu, build giao diện, test engine, test lõi Rust, clippy, test hai SDK, test script phát hành. Chạy trên Ubuntu, Windows và macOS. Test máy chủ đồng bộ chạy trên Ubuntu. |
| `Release` (`.github/workflows/release.yml`) | Đẩy tag `v<phiên bản>`, hoặc bấm tay | Build bộ cài cho 4 nền: Linux x64, Windows x64, macOS Apple Silicon, macOS Intel. |

Chạy tay: tab **Actions → Release → Run workflow**. Bộ cài nằm ở mục *Artifacts* của lần chạy, giữ 14 ngày. Không tạo bản phát hành.

Mỗi hệ điều hành build trên máy của chính nó (không build chéo), vì engine kèm gói native riêng cho từng nền.

| Nền | Máy build | File |
|---|---|---|
| Linux x64 | Ubuntu 22.04 (glibc 2.35, chạy được trên bản phân phối mới hơn) | `.AppImage`, `.deb`, `.rpm` |
| Windows x64 | Windows Server 2025 | `-setup.exe` (NSIS, cài cho người dùng hiện tại, tiếng Việt hoặc tiếng Anh), `.msi` |
| macOS Apple Silicon | macOS 15 arm64 | `.dmg` (cần macOS 13.5 trở lên, vì Node.js 24 đi kèm cần) |
| macOS Intel | macOS 15 Intel | `.dmg` |

## Phát hành một phiên bản

1. Đổi số phiên bản ở cả ba chỗ: `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`. Chạy `cargo check` trong `src-tauri` để `Cargo.lock` cập nhật theo.
2. Thêm mục `## <phiên bản>` vào đầu `CHANGELOG.md`. Mục này thành ghi chú phát hành và nội dung hiện trong hộp thoại cập nhật của ứng dụng.
3. Commit, rồi gắn tag và đẩy lên:
   ```bash
   git tag v0.2.0
   git push origin main v0.2.0
   ```
4. Workflow `Release` kiểm tra tag khớp với phiên bản ở cả ba file (lệch thì dừng), build 4 nền, rồi tạo một **bản nháp** (draft) trên trang Releases. Bản nháp gồm mọi bộ cài, `SHA256SUMS.txt` và (nếu đã có khóa cập nhật) `latest.json`.
5. Tải về, cài thử, rồi bấm **Publish release**. Ứng dụng chỉ thấy bản cập nhật sau khi bản phát hành được publish, vì đường dẫn `releases/latest/download/latest.json` không trỏ tới bản nháp.

## Khóa và chứng chỉ

Đặt ở **Settings → Secrets and variables → Actions** của repo. Mục nào chưa có thì phần đó bỏ qua, bộ cài vẫn build được nhưng không ký.

### Cập nhật tự động (miễn phí, nên làm ngay)

Ứng dụng chỉ nhận bản cập nhật có chữ ký đúng khóa của bạn.

```bash
npx tauri signer generate -w ~/.tauri/camou-manager.key
```

| Loại | Tên | Giá trị |
|---|---|---|
| Variable | `UPDATER_PUBKEY` | Nội dung file `camou-manager.key.pub` |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | Nội dung file `camou-manager.key` |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Mật khẩu đã đặt khi tạo khóa (bỏ trống nếu không đặt) |

Khi có hai mục đầu:
- Bản build kèm sẵn nguồn cập nhật `https://github.com/<repo>/releases/latest/download/latest.json` và khóa công khai. Người dùng không phải nhập gì trong Cài đặt; nếu họ tự nhập nguồn khác thì dùng nguồn của họ.
- Mỗi bộ cài có thêm file `.sig`, và bản phát hành có `latest.json`.

Cất file khóa riêng ở chỗ an toàn ngoài repo. **Mất khóa thì không gửi được bản cập nhật cho các máy đã cài**, người dùng phải tải bản mới về cài tay.

### Ký số Windows (tốn phí)

Chưa ký thì Windows SmartScreen hiện "Windows protected your PC". Người dùng bấm **More info → Run anyway** để cài.

Từ giữa năm 2023, chứng chỉ ký code mới phải giữ khóa trên phần cứng hoặc trên đám mây, nên thường không xuất được file `.pfx`. Có hai cách:

**Cách 1: dịch vụ ký qua lệnh** (Azure Artifact Signing, khoảng 10 USD/tháng; hoặc dịch vụ HSM đám mây của SSL.com, DigiCert…)

| Loại | Tên | Giá trị |
|---|---|---|
| Variable | `WINDOWS_SIGN_COMMAND` | Lệnh ký, `%1` là file cần ký. Ví dụ Azure: `trusted-signing-cli -e https://wus2.codesigning.azure.net -a <tài khoản> -c <profile> -d "Camou Manager" %1` |
| Secret | `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` | Thông tin đăng nhập Azure (nếu dùng Azure) |

Lệnh có `trusted-signing-cli` thì workflow tự cài công cụ này. Dịch vụ khác thì cần thêm bước cài công cụ của họ vào `release.yml`.

**Cách 2: file chứng chỉ `.pfx`** (chứng chỉ cũ còn xuất được)

| Loại | Tên | Giá trị |
|---|---|---|
| Secret | `WINDOWS_CERTIFICATE` | File `.pfx` mã hóa base64 (`base64 -w0 cert.pfx`) |
| Secret | `WINDOWS_CERTIFICATE_PASSWORD` | Mật khẩu file `.pfx` |
| Variable | `WINDOWS_TIMESTAMP_URL` | Không bắt buộc. Mặc định `http://timestamp.digicert.com` |

### Ký số và notarize macOS (cần tài khoản Apple Developer, 99 USD/năm)

Chưa ký thì bản build chỉ có chữ ký ad-hoc. macOS chặn lần mở đầu tiên. Người dùng vào **System Settings → Privacy & Security**, bấm **Open Anyway**. Nếu máy báo ứng dụng "bị hỏng", chạy lệnh:

```bash
xattr -dr com.apple.quarantine "/Applications/Camou Manager.app"
```

Để ký và notarize:

| Loại | Tên | Giá trị |
|---|---|---|
| Secret | `APPLE_CERTIFICATE` | Chứng chỉ **Developer ID Application** xuất ra `.p12`, mã hóa base64 |
| Secret | `APPLE_CERTIFICATE_PASSWORD` | Mật khẩu file `.p12` |
| Variable | `APPLE_SIGNING_IDENTITY` | Không bắt buộc. Mặc định tự tìm `Developer ID Application: …` trong chứng chỉ |

Notarize, chọn một trong hai:

| Cách | Secret |
|---|---|
| Apple ID | `APPLE_ID`, `APPLE_PASSWORD` (mật khẩu riêng cho ứng dụng, tạo ở appleid.apple.com), `APPLE_TEAM_ID` |
| Khóa App Store Connect API | `APPLE_API_KEY` (Key ID), `APPLE_API_ISSUER` (Issuer ID), `APPLE_API_KEY_P8` (nội dung file `.p8`) |

Khi build có chứng chỉ:
- `scripts/bundle-engine.mjs` ký trước các file native của engine nằm trong resources (Tauri không ký chúng, và Apple từ chối notarize nếu còn file chưa ký).
- Tauri ký ứng dụng và `camou-node` với hardened runtime, kèm quyền trong `src-tauri/macos/entitlements.plist`: JIT cho Node.js và nạp addon native.
- Cuối cùng Tauri gửi ứng dụng cho Apple notarize.

## Build trên máy

```bash
npm ci && npm ci --prefix engine
npm run release
```

Bộ cài nằm trong `src-tauri/target/release/bundle/` (hoặc `$CARGO_TARGET_DIR/release/bundle/`). Mỗi hệ điều hành chỉ build được bộ cài của chính nó. Để ký trên máy, đặt các biến môi trường giống bảng trên, rồi thêm `--config <file>` do `node scripts/release-files.mjs signing-config --out <file>` tạo ra.

`scripts/release-files.mjs` gom bộ cài (`collect`), tạo `latest.json` và `SHA256SUMS.txt` (`manifest`), lấy ghi chú phát hành từ CHANGELOG (`notes`), kiểm tra phiên bản (`version`). Test: `npm run test:scripts`.
