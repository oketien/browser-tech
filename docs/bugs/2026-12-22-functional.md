# Lỗi tìm được khi kiểm thử chức năng thật (22/12/2026)

Kiểm thử bằng ứng dụng thật với Camoucat và Camouwolf thật (e2e/functional/, xem docs/TESTING.md). 71 lỗi: 2 nghiêm trọng, 25 lớn, 44 nhỏ. Chi tiết từng lỗi (cách tái hiện, kết quả mong đợi và thực tế, nguyên nhân kèm file:dòng, cách sửa đề xuất) trong `2026-12-22-functional.json` cùng thư mục. Số 2 và 60 là cùng một lỗi.

Trạng thái: ĐÃ SỬA (22/12/2026). Sau khi sửa: unit test engine 137 đạt, Rust 104 đạt, giao diện 35/35, chức năng thật 517/543 ở lần chạy toàn bộ; chạy lại các file còn lỗi: 164/166 (2 lỗi còn lại là giới hạn canvas của Camoucat ở #14). Các test tải trình duyệt chạy lại riêng (lần chạy toàn bộ gặp mạng chậm 180 KB/s): 30/30 đạt.

## Nhóm sửa: fingerprint

- [x] #14 (lớn) The app shows a fingerprint sites never see (version, CPU cores, screen, GPU, languages, RAM) — đã sửa; còn giới hạn: canvas của Camoucat khi giả Windows/macOS với nhiễu canvas Tự động/Bật vẫn đổi mỗi lần đọc (bản Camoucat đã gỡ canvas:seed), muốn cố định thì tắt nhiễu canvas
- [x] #15 (lớn) Camoucat passthrough ('Use this machine's real identity') shows a random fake identity that changes every launch
- [x] #16 (lớn) Camouwolf 'CPU cores' option has no effect
- [x] #17 (lớn) Camouwolf canvas fingerprint changes at every launch for an identity on another OS (item 37)
- [x] #18 (lớn) 'Human-like input' does nothing for scripts that connect through the API — không sửa được trong engine: humanize chạy trong client Playwright; script tự viết gọi attach() của camoucore sau khi kết nối; đã sửa lời gợi ý
- [x] #26 (lớn) Clearing a fingerprint override in the edit form does not remove it; the browser keeps using it
- [x] #19 (nhỏ) Camouwolf redraws navigator.deviceMemory at random at every launch
- [x] #20 (nhỏ) Camoucat canvas changes at every launch even with 'Canvas noise: Off'
- [x] #21 (nhỏ) Camoucat ignores the CPU maker chosen in the form
- [x] #22 (nhỏ) Camoucat: regenerating with 'Graphics card' kept still changes the GPU sites see
- [x] #23 (nhỏ) Camoucat 'Block location' removes navigator.geolocation instead of denying it
- [x] #24 (nhỏ) Camouwolf screen limits are sometimes ignored without notice

## Nhóm sửa: proxy

- [x] #30 (NGHIÊM TRỌNG) Camoucat: WebRTC (STUN) packets go around the profile's proxy, so sites with their own STUN server see the machine's real address — cách lách: tắt WebRTC cho profile Camoucat có proxy (bản Camoucat 159 không có cài đặt nào chặn được UDP đi thẳng); sửa tận gốc phải sửa trong bản build Camoucat
- [x] #31 (lớn) Camoucat bypass list: an entry also bypasses every host that merely ends with it, and '*.example.com' entries never match
- [x] #32 (lớn) Camoucat refuses to open behind a proxy or VPN whose exit cannot reach the IP-lookup sites, even with timezone, language and position all set by hand
- [x] #33 (lớn) Camouwolf: Location 'Block' still gives pages a position (the proxy exit's) when timezone or language are automatic
- [x] #12 (nhỏ) The 'GeoIP missing' notice is wrong for Camoucat behind a proxy: Camoucat turns GeoIP on by itself and uses it
- [x] #34 (nhỏ) With no GeoIP database, the first proxied Camoucat launch silently downloads the 125 MB database and uses it, while the app says it is missing
- [x] #35 (nhỏ) A wrong proxy password is reported as 'Failed to get IP address: proxy refused CONNECT: 502 Bad Gateway'
- [x] #36 (nhỏ) Import does not understand IPv6 proxies without a login (http://[2001:db8::1]:8012, [2001:db8::3]:8014)
- [x] #37 (nhỏ) Import stores a change-IP link that the edit form refuses (e.g. 'javascript:alert(1)'), and it is then silently ignored

## Nhóm sửa: browsers

- [x] #1 (lớn) Camouwolf updates are never found: version compare looks only at the build part
- [x] #3 (lớn) A build can be removed while a profile runs on it, and that browser crashes
- [x] #4 (lớn) A profile last opened with a newer Camoucat build hangs 180 s and fails on an older build (Firefox downgrade protection)
- [x] #5 (lớn) 'Remove old builds after an update' deletes builds that profiles are pinned to
- [x] #41 (lớn) Force close (kill) then opening the profile again within 1.5 s leaves a browser the app cannot control
- [x] #6 (nhỏ) A failed browser update check is shown as 'Every browser is on its newest build.'
- [x] #7 (nhỏ) Camoucat release-list errors name a repo that does not exist (camoufox/camoufox 404), not GitHub's real answer
- [x] #8 (nhỏ) 'Check files' compares only file sizes but says files are 'present and unchanged'
- [x] #9 (nhỏ) Opening a profile on a damaged build gives a raw Playwright log, with no hint about the damage or Repair
- [x] #10 (nhỏ) Removing the default build leaves it in settings as the default
- [x] #11 (nhỏ) The star says 'Use this version for new profiles' but moves every unpinned profile to that build
- [x] #13 (nhỏ) The tools 'Check for updates' gives no feedback when the check fails

## Nhóm sửa: cookies

- [x] #38 (lớn) Cookies of a running Camoucat become Secure when edited, copied or exported, so plain-http sites lose them — đã sửa; còn giới hạn: không ghi được SameSite=None tường minh vào Camoucat đang chạy (Juggler trong bản build)
- [x] #43 (lớn) Cookies that expire more than 400 days ahead are silently dropped by an open Camoucat profile while the API reports them as set
- [x] #27 (nhỏ) Clear on close 'sessions' leaves Camouwolf's Default/Sessions_Encrypted
- [x] #28 (nhỏ) Clear history on close (and Clear data → history) leaves visited addresses in Camoucat's favicons.sqlite and moz_origins
- [x] #39 (nhỏ) A closed Camouwolf profile lists session cookies that the browser throws away at its next start

## Nhóm sửa: api

- [x] #42 (lớn) Recipe runs, recording stop and stop-all say done/closed while the profile is still closing
- [x] #40 (nhỏ) The local API answers 500 Internal Server Error to malformed cookies sent by the client
- [x] #44 (nhỏ) AI agent: Stop waits for the tool that is running
- [x] #45 (nhỏ) POST /api/v1/tasks/{id}/run answers 404 for an AI agent task that did start
- [x] #46 (nhỏ) A dead proxy gives HTTP 500 with only host:port as the message
- [x] #47 (nhỏ) Unreadable cookie text gives HTTP 500 with code 'error'
- [x] #48 (nhỏ) A wrong HTTP method gives 405 with an empty, non-JSON body
- [x] #49 (nhỏ) An unknown engine name silently makes a Camouwolf profile
- [x] #50 (nhỏ) The cURL sample's last command fails out of the box (group "Shop" does not exist)
- [x] #51 (nhỏ) The API page says other Playwright versions are refused, but Playwright 1.66.1 connects and works — sửa tài liệu: ghi rõ dùng Playwright 1.62.x, không chặn bản khác
- [x] #54 (nhỏ) REST API answers HTTP 500 when the profile is open on another device
- [x] #63 (nhỏ) Telegram bot token of scheduled-task notifications stored in plain text

## Nhóm sửa: profiles

- [x] #25 (NGHIÊM TRỌNG) Export/import (.camou) and backup/restore drop the notes, proxy login and 2FA secrets of profiles without a password
- [x] #70 (lớn) 'Backup everything' leaves out the proxy library, extension library, recipes, data tables, schedules and cookie robots
- [x] #29 (nhỏ) A locked profile's 2FA account labels are readable without its password (History and history.jsonl)

## Nhóm sửa: sync

- [x] #52 (lớn) In a same-field conflict, an older edit made offline beats a newer edit from the other device
- [x] #53 (lớn) A profile stays locked by a device after it was closed, when sending its data failed (closed offline, or after a take-over)
- [x] #55 (nhỏ) The team Activity tab always shows 'no activity' for members and viewers
- [x] #56 (nhỏ) Mirroring: closing a tab in the main profile does not close it in the followers

## Nhóm sửa: app

- [x] #2 (lớn) Changing Telemetry, the GitHub token or the Node path in Settings closes every open profile
- [x] #57 (lớn) Default browser: the link dialog's Open button never opens the link — app vốn đúng sau vòng 1; test bấm nhầm nút nên đã sửa test
- [x] #58 (lớn) 'Always open links with this profile' / 'Ask which profile' setting is ignored
- [x] #59 (lớn) Engine restart race: the old engine's exit marks the new one stopped, fails its calls and blocks later setting changes
- [x] #60 (lớn) Changing GitHub token, telemetry or Node.js path in Settings kills all open browsers
- [x] #61 (nhỏ) Clear logs deletes the open log file when the local date differs from the UTC date; nothing is logged afterwards
- [x] #62 (nhỏ) Portable mode leaves browser and app data outside data/ (crash dumps, NSS DB, config dirs, window state)
- [x] #64 (nhỏ) Files extracted by camoucore (Camouwolf uBlock Origin addon) are world-writable (0666) in data/cache/engine
- [x] #65 (nhỏ) Link dialog: Open stays disabled for the profile the list shows as chosen (with one profile the link cannot be opened at all)
- [x] #66 (nhỏ) Link dialog with no profiles shows developer text ('Profile management is group C of the plan')
- [x] #67 (nhỏ) An invalid Node.js path in Settings is ignored silently
- [x] #68 (nhỏ) Update check says 'no update server is set' when the server is set and only the signing key is missing
- [x] #69 (nhỏ) Command palette 'Team' entry does nothing
- [x] #71 (nhỏ) Unused locale key settings.sections.about; PLAN says Ubuntu 24.04 where README says 23.10 for the user-namespace restriction
