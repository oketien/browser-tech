# SDK của Camou Manager

Điều khiển Camou Manager từ script: tạo, sửa, mở, đóng profile qua API cục bộ, rồi nối Playwright hoặc Puppeteer vào trình duyệt đang chạy. Trình duyệt vẫn giữ vân tay, proxy, cookie của profile.

Trước hết bật API: **Tự động hóa → API → Bật API cục bộ**. Ứng dụng ghi `api.json` (địa chỉ và mã khóa, chỉ tài khoản của bạn đọc được) vào thư mục dữ liệu; SDK tự đọc file này.

| | Python | Node.js |
|---|---|---|
| File | `python/camou_manager.py` | `node/camou-manager.mjs` (+ `camou-manager.d.ts`) |
| Cần | Python 3.8+, không thư viện ngoài | Node.js 18+, không thư viện ngoài |
| Playwright | `pip install "playwright==1.62.*"` | `npm i playwright-core@1.62` |
| Puppeteer | — | `npm i puppeteer-core` (chỉ profile Camouwolf) |

Lấy file: nút **Lưu SDK…** trong ứng dụng, hoặc chép từ thư mục này. Đặt cạnh script rồi import (hoặc `pip install ./python`, `npm i ./node`).

## Python

```python
from playwright.sync_api import sync_playwright
from camou_manager import CamouManager

cm = CamouManager()
# Thêm group="<tên nhóm>" để xếp vào một nhóm đã có (nhóm chưa có thì báo lỗi 404;
# tạo nhóm bằng cm.create_group("Shop")).
p = cm.create_profile(name="Shop 9", engine="camouwolf",
                      proxy="socks5://user:pass@1.2.3.4:1080")
with sync_playwright() as pw:
    browser, context = cm.connect(pw, p["id"])
    page = context.pages[0] if context.pages else context.new_page()
    page.goto("https://example.com")
    print(page.title())
    browser.close()          # chỉ ngắt kết nối, profile vẫn mở
cm.stop(p["id"])
```

Bất đồng bộ: `browser, context = await cm.connect_async(pw, id)` với `async_playwright()`.

## Node.js

```js
import * as playwright from "playwright-core";
import puppeteer from "puppeteer-core";
import { CamouManager } from "./camou-manager.mjs";

const cm = new CamouManager();
const shop = await cm.find("Shop 9");
const { browser, context } = await cm.connect(playwright, shop.id);
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://example.com");
await browser.close();

// Puppeteer (profile Camouwolf): mở profile kèm cổng DevTools rồi nối vào.
const pb = await cm.connectPuppeteer(puppeteer, shop.id);
await (await pb.newPage()).goto("https://example.com");
await pb.disconnect();
await cm.stop(shop.id);
```

## Các hàm

| Python | Node.js | API |
|---|---|---|
| `status()` | `status()` | `GET /api/v1/status` |
| `profiles(search, group, tag, engine, running, trash)` | `profiles({...})` | `GET /api/v1/profiles` |
| `profile(id)`, `find(name)` | `profile(id)`, `find(name)` | `GET /api/v1/profiles/{id}` |
| `create_profile(**settings)`, `create_profiles(count, name_pattern, **settings)` | `createProfile({...})`, `createProfiles({...})` | `POST /api/v1/profiles` |
| `update_profile(id, **patch)` | `updateProfile(id, patch)` | `PATCH /api/v1/profiles/{id}` |
| `delete_profile(id, permanent)`, `restore_profile(id)` | `deleteProfile(id, {permanent})`, `restoreProfile(id)` | `DELETE /api/v1/profiles/{id}`, `POST …/restore` |
| `start(id, headless, remote_debugging, url)` | `start(id, {...})` | `POST …/start` |
| `stop(id)`, `kill(id)`, `stop_all()` | `stop(id)`, `kill(id)`, `stopAll()` | `POST …/stop`, `…/kill`, `/stop-all` |
| `automation(id)`, `open_url(id, url)`, `tabs(id)`, `running()` | `automation`, `openUrl`, `tabs`, `running` | |
| `cookies(id)`, `set_cookies(id, cookies=None, text=None, replace=False)` | `cookies(id)`, `setCookies(id, listOrText, {replace})` | `GET/POST …/cookies` |
| `regenerate_fingerprint(id, os)` | `regenerateFingerprint(id, {os})` | `POST …/fingerprint` |
| `groups()`, `create_group(name)` | `groups()`, `createGroup(name)` | `/api/v1/groups` |
| `proxies()`, `add_proxy(line, name)` | `proxies()`, `addProxy(line, {name})` | `/api/v1/proxies` |
| `extensions()` | `extensions()` | `/api/v1/extensions` |
| `recipes()`, `recipe(id_or_name)`, `create_recipe(recipe)`, `update_recipe(id, **patch)`, `delete_recipe(id)` | `recipes()`, `recipe(idOrName)`, `createRecipe(recipe)`, `updateRecipe(id, patch)`, `deleteRecipe(id)` | `/api/v1/recipes` |
| `run_recipe(recipe, profiles, groups, tags, vars, wait=True, poll=60, **options)` (ví dụ `data_table=`, `concurrency=`) | `runRecipe(recipe, {profiles, groups, tags, vars, wait, poll, ...})` | `POST /api/v1/recipes/{id}/run` |
| `runs(recipe, limit)`, `run(id)`, `wait_run(id, poll)`, `cancel_run(id)` | `runs({...})`, `run(id)`, `waitRun(id, {poll})`, `cancelRun(id)` | `/api/v1/runs` |
| `tables()`, `table_rows(id, offset, limit, search)`, `append_rows(id, rows)`, `delete_table(id)` | `tables()`, `tableRows(id, {...})`, `appendRows(id, rows)`, `deleteTable(id)` | `/api/v1/tables` |
| `tasks()`, `run_task(id)` | `tasks()`, `runTask(id)` | `/api/v1/tasks` |
| `connect(playwright, id)`, `connect_async(...)` | `connect(playwright, id)`, `connectPuppeteer(puppeteer, id)` | |

Cài đặt khi tạo hoặc sửa profile giống trong ứng dụng (`name`, `engine`, `os`, `tags`, `notes`, `startUrls`, `fingerprintOptions`, …), thêm hai cách viết tắt: `proxy` là một dòng (`socks5://user:pass@host:port`, `host:port:user:pass`, link `vless://…`, hoặc `"none"`), `group` là tên nhóm.

Lỗi: `ApiError` có `status` (mã HTTP), `code` (`not_found`, `running`, `locked`, `bad_request`, `unauthorized`, …) và `message`. Mọi lỗi đều là JSON `{"error": {"code", "message"}}`. Mã HTTP theo nguyên nhân:

- 4xx: lỗi của script, sửa hoặc chờ rồi thử lại. 400 dữ liệu sai (`bad_request`, cookie không đọc được `bad_cookies`/`bad_cookie`, engine lạ); 404 không có; 405 sai phương thức (`method_not_allowed`); 409 profile đang mở, đang đóng hay đang bận (`running`, `busy`, `not_running`); 423 profile bị khóa hoặc đang mở trên thiết bị khác (`locked`, `sync_locked`).
- 5xx: lỗi phía ứng dụng hoặc nơi nó phụ thuộc. 502 proxy của profile không trả lời hoặc không tìm thấy (`proxy_down`, `proxy_dns`); 503 chưa có bản trình duyệt, engine dừng, không tới được máy chủ đồng bộ; 504 quá thời gian (`timeout`); 500 còn lại.

`POST /profiles/{id}/stop`, `POST /stop-all` và lần chạy kịch bản (`state: "done"`) chỉ trả lời khi profile đã đóng hẳn (dữ liệu đã cất), nên lệnh tiếp theo trên profile đó chạy được ngay. `POST /stop-all` trả `{"stopped": [...], "failed": [{"id", "error"}]}`. `POST /tasks/{id}/run` trả lần chạy (run) với lịch chạy kịch bản, và `{"started": true, "kind": "agent", "taskId", "chatId"}` với lịch chạy trợ lý AI.

## Tìm ứng dụng

Thứ tự: biến môi trường `CAMOU_API_URL` và `CAMOU_API_TOKEN`; `api.json` trong `CAMOU_MANAGER_DATA` (bản portable: thư mục `data` cạnh file chạy); thư mục dữ liệu mặc định (`~/.local/share/dev.camoumanager.desktop` trên Linux, `%APPDATA%\dev.camoumanager.desktop` trên Windows, `~/Library/Application Support/dev.camoumanager.desktop` trên macOS).

## MCP cho AI agent

Không cần SDK: Claude Code, Claude Desktop, Cursor, VS Code và các agent khác nói chuyện thẳng với ứng dụng qua MCP (bật API trong Tự động hóa → API; thẻ "Máy chủ MCP" có đoạn cấu hình để dán).

- HTTP: `POST http://127.0.0.1:<cổng>/mcp` với header `Authorization: Bearer <mã khóa>`. Ví dụ Claude Code: `claude mcp add --transport http camou-manager http://127.0.0.1:50325/mcp --header "Authorization: Bearer <mã khóa>"`.
- stdio: chạy chính file của ứng dụng với `--mcp` (ứng dụng phải đang mở và bật API); cầu nối tự tìm địa chỉ và mã khóa giống SDK.

Có 22 công cụ: liệt kê, tạo, mở, đóng profile; đọc trang (ảnh chụp cây trợ năng với ref cho từng phần tử), bấm, gõ, chọn, rê chuột, phím, cuộn, chờ, chụp màn hình, đọc chữ, quản lý tab; chạy kịch bản và xem kết quả; đọc và ghi bảng dữ liệu.

## Phiên bản Playwright

Engine của ứng dụng dùng Playwright **1.62**, nên script hãy dùng 1.62.x. Bản khác (ví dụ 1.66) có thể vẫn nối được nhưng không được hỗ trợ: một số thao tác có thể hỏng mà không báo lỗi rõ ràng. SDK Python từ chối ngay khi bản Playwright lệch major.minor, để lỗi không lộ ra muộn giữa chừng. Profile Camouwolf có thêm cách nối qua CDP (`chromium.connectOverCDP(automation.cdp.url)`, cần bật cổng CDP), dùng được Playwright mọi bản.

## Kiểm thử

```
cd python && python3 -m unittest discover -s tests
cd node && npm test
```
