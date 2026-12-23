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
| `check_proxies(ids, lookup=True)` | `checkProxies(ids, {lookup})` | `POST /api/v1/proxies/check` |
| `extensions()` | `extensions()` | `/api/v1/extensions` |
| `recipes()`, `recipe(id_or_name)`, `create_recipe(recipe)`, `update_recipe(id, **patch)`, `delete_recipe(id)` | `recipes()`, `recipe(idOrName)`, `createRecipe(recipe)`, `updateRecipe(id, patch)`, `deleteRecipe(id)` | `/api/v1/recipes` |
| `run_recipe(recipe, profiles, groups, tags, vars, wait=True, poll=60, **options)` (ví dụ `data_table=`, `concurrency=`) | `runRecipe(recipe, {profiles, groups, tags, vars, wait, poll, ...})` | `POST /api/v1/recipes/{id}/run` |
| `runs(recipe, limit)`, `run(id)`, `wait_run(id, poll)`, `cancel_run(id)` | `runs({...})`, `run(id)`, `waitRun(id, {poll})`, `cancelRun(id)` | `/api/v1/runs` |
| `tables()`, `table_rows(id, offset, limit, search)`, `append_rows(id, rows)`, `delete_table(id)` | `tables()`, `tableRows(id, {...})`, `appendRows(id, rows)`, `deleteTable(id)` | `/api/v1/tables` |
| `tasks()`, `run_task(id)` | `tasks()`, `runTask(id)` | `/api/v1/tasks` |
| `agent_handoff()` | `agentHandoff()` | `GET /api/v1/agent/handoff` |
| `answer_question(id, answer)`, `dismiss_question(id)` | `answerQuestion(id, answer)`, `dismissQuestion(id)` | `POST /api/v1/agent/questions/{id}/answer` |
| `take_control(id, reason)`, `return_control(id, note)` | `takeControl(id, {reason})`, `returnControl(id, {note})` | `POST …/take-control`, `…/return-control` |
| `connect(playwright, id)`, `connect_async(...)` | `connect(playwright, id)`, `connectPuppeteer(puppeteer, id)` | |

Cài đặt khi tạo hoặc sửa profile giống trong ứng dụng (`name`, `engine`, `os`, `tags`, `notes`, `startUrls`, `fingerprintOptions`, `allowDirect`, …), thêm hai cách viết tắt: `proxy` là một dòng (`socks5://user:pass@host:port`, `host:port:user:pass`, link `vless://…`, `hysteria2://…`, hoặc `"none"`), `group` là tên nhóm.

Kiểm tra proxy: `POST /api/v1/proxies/check` với `{"ids": [...], "lookup": true}` (bỏ `ids` thì kiểm tra cả thư viện) trả `{"total", "alive", "items": [{"id", "name", "kind", "host", "port", "check"}]}`. `check` cũng là kết quả lần kiểm tra cuối mà `GET /api/v1/proxies` trả cho từng proxy: `ok`, `ip`, `countryCode`, `country`, `city`, `timezone`, `isp`, `asn`, `type` (`residential`, `mobile`, `datacenter`, `unknown`), `latencyMs`, `error`, `checkedAt`, và phần UDP: `udp` (`true` proxy mang được UDP, `false` không, `null` chưa kiểm tra vì proxy không hoạt động), `udpIp` (IP mà máy chủ STUN thấy gói UDP đi ra, có thể khác `ip`), `udpError` (vì sao không có UDP). Proxy SOCKS5 được hỏi UDP ASSOCIATE rồi gửi một yêu cầu STUN qua đó; link V2Ray, Hysteria2 và WireGuard đi qua đường UDP của tunnel; proxy HTTP, HTTPS, SOCKS4 và AmneziaWG không có UDP. Máy chủ STUN đặt ở **Cài đặt** › **Máy chủ STUN để kiểm tra UDP** (mặc định `stun.l.google.com:19302`). Với Camouwolf, WebRTC chỉ đi qua proxy khi proxy có UDP; Camoucat tắt WebRTC khi dùng proxy.

Lỗi: `ApiError` có `status` (mã HTTP), `code` (`not_found`, `running`, `locked`, `bad_request`, `unauthorized`, …) và `message`. Mọi lỗi đều là JSON `{"error": {"code", "message"}}`. Mã HTTP theo nguyên nhân:

- 4xx: lỗi của script, sửa hoặc chờ rồi thử lại. 400 dữ liệu sai (`bad_request`, cookie không đọc được `bad_cookies`/`bad_cookie`, engine lạ); 404 không có; 405 sai phương thức (`method_not_allowed`); 409 profile đang mở, đang đóng hay đang bận (`running`, `busy`, `not_running`), câu hỏi của trợ lý AI đã được trả lời, hết giờ hoặc trợ lý đã dừng (`question_gone`), trả quyền điều khiển một profile không ai giữ (`not_held`); 412 profile không có proxy hoặc VPN mà ứng dụng đang bật **Chặn mở profile khi không có proxy** (`no_proxy`; thử lại không có ích: gán proxy cho profile hoặc bật **Cho phép kết nối trực tiếp** cho profile hay nhóm của nó); 423 profile bị khóa hoặc đang mở trên thiết bị khác (`locked`, `sync_locked`).
- 5xx: lỗi phía ứng dụng hoặc nơi nó phụ thuộc. 502 proxy của profile không trả lời hoặc không tìm thấy (`proxy_down`, `proxy_dns`); 503 chưa có bản trình duyệt, engine dừng, không tới được máy chủ đồng bộ; 504 quá thời gian (`timeout`); 500 còn lại.

`POST /profiles/{id}/stop`, `POST /stop-all` và lần chạy kịch bản (`state: "done"`) chỉ trả lời khi profile đã đóng hẳn (dữ liệu đã cất), nên lệnh tiếp theo trên profile đó chạy được ngay. `POST /stop-all` trả `{"stopped": [...], "failed": [{"id", "error"}]}`. `POST /tasks/{id}/run` trả lần chạy (run) với lịch chạy kịch bản, và `{"started": true, "kind": "agent", "taskId", "chatId"}` với lịch chạy trợ lý AI.

### Trợ lý AI hỏi bạn, bạn giành quyền điều khiển

`GET /agent/handoff` trả `{"questions", "holds", "driving"}`:

- `questions`: câu trợ lý AI của ứng dụng đang hỏi và chờ trả lời: `id`, `chatId`, `chatTitle`, `text`, `choices` (các câu trả lời gợi ý, có thể rỗng), `askedAt`, `expiresAt` (quá giờ này trợ lý thôi chờ và làm tiếp mà không có câu trả lời). Trả lời bằng `POST /agent/questions/{id}/answer` với `{"answer": "…"}`, hoặc `{"dismiss": true}` để bỏ qua; trả `{"answered": id}`.
- `holds`: profile người dùng đang giành quyền điều khiển: `id`, `profileId`, `profileName`, `by` (`user`, hoặc `agent` khi trợ lý nhờ), `reason`, `since`, `chatId`, `chats` (các cuộc trò chuyện đang chờ profile này), `waiting` (có trợ lý đang chờ ngay lúc này).
- `driving`: với mỗi cuộc trò chuyện đang chạy, các profile nó đã dùng.

`POST /profiles/{id}/take-control` với `{"reason": "…"}` (không bắt buộc) giành một profile đang mở: trợ lý AI dừng trước thao tác trình duyệt tiếp theo trên profile đó, ứng dụng MCP bị từ chối, cho tới khi `POST /profiles/{id}/return-control` với `{"note": "…"}` (không bắt buộc) trả lại; trả `{"returned": profileId, "holdId"}`. Trợ lý đang chờ nhận ghi chú và trang hiện tại; thao tác nó định làm trước khi bị giành không được chạy. Đóng profile cũng trả quyền. Trạng thái này chỉ nằm trong bộ nhớ: tắt ứng dụng là mất.

## Tìm ứng dụng

Thứ tự: biến môi trường `CAMOU_API_URL` và `CAMOU_API_TOKEN`; `api.json` trong `CAMOU_MANAGER_DATA` (bản portable: thư mục `data` cạnh file chạy); thư mục dữ liệu mặc định (`~/.local/share/dev.camoumanager.desktop` trên Linux, `%APPDATA%\dev.camoumanager.desktop` trên Windows, `~/Library/Application Support/dev.camoumanager.desktop` trên macOS).

## MCP cho AI agent

Không cần SDK: Claude Code, Claude Desktop, Cursor, VS Code và các agent khác nói chuyện thẳng với ứng dụng qua MCP (bật API trong Tự động hóa → API; thẻ "Máy chủ MCP" có đoạn cấu hình để dán).

- HTTP: `POST http://127.0.0.1:<cổng>/mcp` với header `Authorization: Bearer <mã khóa>`. Ví dụ Claude Code: `claude mcp add --transport http camou-manager http://127.0.0.1:50325/mcp --header "Authorization: Bearer <mã khóa>"`.
- stdio: chạy chính file của ứng dụng với `--mcp` (ứng dụng phải đang mở và bật API); cầu nối tự tìm địa chỉ và mã khóa giống SDK.

Có 23 công cụ: liệt kê, tạo, mở, đóng profile; đọc trang (ảnh chụp cây trợ năng với ref cho từng phần tử), bấm, gõ, chọn, rê chuột, phím, cuộn, chờ, chụp màn hình, đọc chữ, quản lý tab; nhờ người dùng giành quyền điều khiển một profile (`request_takeover`, ví dụ để giải captcha); chạy kịch bản và xem kết quả; đọc và ghi bảng dữ liệu.

Khi người dùng đang giữ quyền điều khiển một profile, mọi công cụ trình duyệt trên profile đó trả lỗi nói rõ lý do (`list_profiles` có `userControl: true`); khi họ trả lại, lần gọi đầu tiên trên profile đó kèm ghi chú của họ. Công cụ hỏi người dùng (`ask_user`) chỉ có ở trợ lý AI trong ứng dụng: máy chủ MCP trả JSON thường, không hỗ trợ MCP elicitation, nên agent dùng MCP hỏi người dùng ngay trong khung chat của nó.

## Phiên bản Playwright

Engine của ứng dụng dùng Playwright **1.62**, nên script hãy dùng 1.62.x. Bản khác (ví dụ 1.66) có thể vẫn nối được nhưng không được hỗ trợ: một số thao tác có thể hỏng mà không báo lỗi rõ ràng. SDK Python từ chối ngay khi bản Playwright lệch major.minor, để lỗi không lộ ra muộn giữa chừng. Profile Camouwolf có thêm cách nối qua CDP (`chromium.connectOverCDP(automation.cdp.url)`, cần bật cổng CDP), dùng được Playwright mọi bản.

## Kiểm thử

```
cd python && python3 -m unittest discover -s tests
cd node && npm test
```
