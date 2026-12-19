# Camou Sync

Máy chủ đồng bộ tự chạy cho Camou Manager. Nó đồng bộ profile, dữ liệu trình
duyệt (cookie, đăng nhập...), proxy, extension, kịch bản và cài đặt giữa các
máy của bạn.

- **Mã hóa đầu-cuối.** Mọi thứ được mã hóa trên máy bạn trước khi gửi đi.
  Máy chủ chỉ giữ dữ liệu đã khóa và không đọc được gì, kể cả khi bị lộ.
- **Một file chạy, dữ liệu trên đĩa.** Gồm SQLite và một thư mục `blobs`,
  không cần cơ sở dữ liệu riêng.
- **Có sẵn:** lịch sử phiên bản, điểm khôi phục (tự tạo mỗi ngày, giữ 7 bản),
  khóa profile để mỗi lúc chỉ một máy mở được, nhật ký hoạt động, mã mời và
  hạn mức dung lượng.
- **Chia sẻ phiên.** Người dùng chia sẻ một profile đang mở bằng link; người
  nhận xem hoặc điều khiển nó qua trình duyệt, không cần cài gì. Hình và thao
  tác cũng mã hóa đầu-cuối: máy chủ chỉ chuyển tiếp.

## Chạy bằng Docker (khuyên dùng)

Bạn cần một tên miền trỏ về máy chủ và mở cổng 80, 443. Caddy tự lấy chứng
chỉ HTTPS.

```
cd sync-server
echo "SYNC_DOMAIN=sync.example.com" > .env
docker compose up -d
```

Sau đó, trong Camou Manager, vào **Cài đặt → Đồng bộ**, nhập
`https://sync.example.com` rồi **Tạo tài khoản**. Tài khoản đầu tiên luôn
đăng ký được và thành quản trị viên.

Không có tên miền (chỉ dùng trong mạng nội bộ)? Bỏ dịch vụ `caddy` và mở cổng
thẳng:

```
docker build -t camou-sync .
docker run -d --name camou-sync --restart unless-stopped \
  -p 8787:8787 -v camou-data:/data camou-sync
```

## Chạy file trực tiếp

```
cargo build --release
CAMOU_SYNC_DATA=/var/lib/camou-sync ./target/release/camou-sync
```

Nếu máy chủ ra Internet, hãy đặt nó sau HTTPS (Caddy, nginx...) và bật
`CAMOU_SYNC_TRUST_PROXY=1`.

## Cài đặt (biến môi trường)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `CAMOU_SYNC_ADDR` | `0.0.0.0:8787` | Địa chỉ lắng nghe |
| `CAMOU_SYNC_DATA` | `./data` (Docker: `/data`) | Thư mục dữ liệu |
| `CAMOU_SYNC_SIGNUP` | `invite` | `open`, `invite` hoặc `closed`. Quản trị viên đổi được trong ứng dụng |
| `CAMOU_SYNC_QUOTA_GB` | `0` | Dung lượng tối đa mỗi tài khoản, `0` là không giới hạn |
| `CAMOU_SYNC_KEEP_VERSIONS` | `20` | Số phiên bản giữ lại cho mỗi mục |
| `CAMOU_SYNC_KEEP_DAYS` | `30` | Thêm vào đó, giữ mọi phiên bản trẻ hơn số ngày này |
| `CAMOU_SYNC_TRUST_PROXY` | tắt | `1` khi chạy sau reverse proxy (đọc `X-Forwarded-For`) |
| `RUST_LOG` | `info` | Mức chi tiết nhật ký |

## Quản trị bằng dòng lệnh

Hầu hết việc quản trị làm được ngay trong ứng dụng (**Cài đặt → Đồng bộ →
Quản trị máy chủ**). Khi cần làm từ máy chủ:

```
camou-sync invite [ngày] [ghi chú]   # in một mã mời
camou-sync users                     # liệt kê tài khoản
camou-sync signup open|invite|closed
camou-sync admin <email>             # cấp quyền quản trị
camou-sync disable <email>           # khóa tài khoản (đăng xuất mọi máy)
camou-sync enable <email>
camou-sync health                    # trả 0 nếu máy chủ đang trả lời
```

Với Docker: `docker compose exec camou-sync camou-sync invite 7 "Nhân viên A"`.

## Sao lưu

Mọi thứ nằm trong thư mục dữ liệu: `camou-sync.db` (kèm `-wal`, `-shm`) và
`blobs/`. Hãy dừng máy chủ rồi chép cả thư mục:

```
docker compose stop camou-sync
docker run --rm -v sync-server_camou-data:/data -v "$PWD":/out debian:bookworm-slim \
  tar czf /out/camou-sync-backup.tar.gz -C /data .
docker compose start camou-sync
```

Bản sao lưu vẫn được mã hóa. Không ai, kể cả quản trị viên máy chủ, đọc được
nó nếu không có mật khẩu hoặc mã khôi phục của từng tài khoản.

## Chia sẻ phiên

Link chia sẻ có dạng `https://máy-chủ/s/<id>#k=<khóa>`. Phần sau dấu `#` là
khóa giải mã: trình duyệt không bao giờ gửi nó lên máy chủ.

Trang xem trong trình duyệt cần **https** (hoặc `localhost`), vì trình duyệt
chỉ cho giải mã trên kết nối an toàn. Bản Docker kèm Caddy đã có https sẵn.
Nếu chạy máy chủ bằng http trong mạng nội bộ, người nhận vẫn xem được bằng
Camou Manager (**Team → Phiên chia sẻ → Mở link chia sẻ**).

Phiên dùng WebSocket ở `/api/v1/shares/<id>/host` và `/view`. Nếu bạn tự đặt
reverse proxy khác Caddy, hãy bật chuyển tiếp WebSocket cho các đường dẫn đó.

## Quên mật khẩu

Mật khẩu chính là chìa khóa giải mã, nên máy chủ không đặt lại được. Hãy dùng
**mã khôi phục** được cấp khi tạo tài khoản (tab **Khôi phục** trong ứng
dụng). Mỗi lần dùng, mã cũ hết hiệu lực và ứng dụng cấp mã mới. Mất cả mật
khẩu lẫn mã khôi phục thì dữ liệu trên máy chủ không lấy lại được. Profile
trên các máy vẫn còn.
