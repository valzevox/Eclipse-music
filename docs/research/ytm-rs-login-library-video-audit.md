# Báo cáo Audit Kỹ thuật: `ytm-rs` (commit `e9c23933916dfe0f40577032478ae3b65083a47a`) vs Eclipse PC (`d:\Eclipse\eclipse-pc`)

**Phạm vi:** So sánh kiến trúc Đăng nhập (Login & Credential Vault), Luồng dữ liệu Album/Thư viện (Library & Anonymous Browse), Trùng lặp InnerTube/SAPISIDHASH, Bảo mật `.ytm-master-key.bin`, và Pipeline Video (MV).  
**Trạng thái:** Chỉ đọc (Read-only audit), không chỉnh sửa mã nguồn hay test.

---

## 1. Kiến trúc Đăng nhập & Bảo mật Credential

### 1.1 `ytm-rs` Login & Vault
- **Temp WebView trong Child Process (`src/login.rs`):**
  - Chạy tiến trình con (`ytm-rs --login <dir>`) dùng `tao` + `wry` (WebView2 trên Windows, WKWebView trên macOS, WebKitGTK trên Linux). Tách process giúp tránh xung đột event loop (`STATUS_FATAL_USER_CALLBACK_EXCEPTION`) và giải phóng toàn bộ RAM WebView khi đóng cửa sổ đăng nhập.
  - Mở `https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F`, chờ redirect về `https://music.youtube.com/` và đọc cookie `SAPISID` (bao gồm `HttpOnly`), trả về stdout `cookie <value>` rồi thoát.
- **SAPISIDHASH & Cookie Rotation (`src/webmusic.rs`, `src/ytmapi.rs`, `src/backend.rs`):**
  - `Session::authorization()` sinh đủ 3 biến thể header: `SAPISIDHASH`, `SAPISID1PHASH` (`__Secure-1PAPISID`), `SAPISID3PHASH` (`__Secure-3PAPISID`).
  - `backend::keep_signed_in()` chạy định kỳ mỗi 10 phút gọi `Api::rotate()` (throttle nội bộ `>= 60s`), cập nhật `Set-Cookie` từ response của Google; khi nghi ngờ `webmusic::Revoked`, hệ thống xác minh lại 2 lần cách nhau 60s trước khi sign-out.
  - Quản lý `epoch` (tăng mỗi khi sign-in/sign-out/đổi brand channel) để loại bỏ các response cũ từ request trước đó.
- **OS Keyring (`src/vault.rs`):**
  - Windows dùng Credential Manager (qua crate `keyring`), tự động chia nhỏ secret vượt ngưỡng `2560 bytes` thành các entry đánh số (`name`, `name #2`, ...) dưới `Mutex` đồng bộ, và dọn các part dư thừa (`delete_from`).
  - macOS/Linux ưu tiên OS keyring (Keychain / Secret Service qua `keyring`), nhưng fallback sang file `.secret` với quyền `0o600` và ghi atomic (`.secret.tmp` -> `fs::rename`) khi OS keyring không khả dụng.

### 1.2 Eclipse PC Login & OAuth PKCE
- **CDP Chrome/Edge Login (Luồng UI thực tế đang dùng):**
  - `src/renderer/modules/import.js` -> `window.electronAPI.googleLogin()` -> preload IPC `google-login` -> `src/main/main.js`.
  - Handler khởi chạy Chrome/Edge với `user-data-dir` tạm thời và CDP (`--remote-debugging-port`) để người dùng đăng nhập và trích xuất cookie.
- **Browser Login Extension Pairing & Gecko Profile Import (`src/main/browser-login/browser-login-service.js`, `browser-pairing-server.js`):**
  - `BrowserPairingServer` mở HTTP server cục bộ `127.0.0.1:0` (ephemeral port), sinh `nonce` 64-hex dùng 1 lần, kiểm tra `Host` header, `Origin` (`chrome-extension://` hoặc `moz-extension://`), rate-limit và giới hạn số lần redeem (`maxRedeemAttempts = 5`).
  - Hỗ trợ đọc trực tiếp cookie từ profile Gecko (`importFromGeckoProfile`).
  - `BrowserLoginService.authenticateWithRecords()` trích xuất `SAPISID` / `__Secure-3PAPISID`, dựng `cookieHeader` + `netscapeJar` và gọi `/api/ytm/intercept-cookie` trên backend.
- **Google OAuth PKCE (`src/main/google-oauth.js`, `src/main/main.js`, `src/main/youtube-data.js`):**
  - Dùng `code_verifier` + `S256` `code_challenge` + `state` cho scope `https://www.googleapis.com/auth/youtube.readonly`.
  - Trạng thái call site: `startGoogleOAuthLogin()` (`src/main/main.js:1835`), `getGoogleAccessToken()` (`src/main/main.js:1819`) là function definitions chưa xác minh được production invocation; `fetchYouTubeLibrary()` (`src/main/youtube-data.js:132`) có function definition và test nhưng chưa tìm thấy production consumer. Đây là OAuth PKCE helper chưa tìm thấy call site, pending xác minh (không xóa).
- **Audit `.ytm-master-key.bin` Fallback (`src/server/ytm-auth.js:18, 65-98`):**
  - Thứ tự ưu tiên: (1) `vaultProvider` (hardware keystore) -> (2) Electron `safeStorage` (DPAPI/Keychain) -> (3) **Fallback plaintext hex** ghi ra `.ytm-master-key.bin` với `mode: 0o600`.
  - **Lỗ hổng bảo mật:** Trên Windows, `mode: 0o600` bị bỏ qua; trong bản packaged, nếu `safeStorage.isEncryptionAvailable()` trả về `false`, master key 256-bit được lưu dưới dạng **plaintext hex** trên đĩa. Cần chuyển sang **fail-closed** cho bản packaged (từ chối lưu plaintext, báo lỗi yêu cầu OS keyring/DPAPI).

### 1.3 Sơ đồ Mermaid: Luồng Đăng nhập (`ytm-rs` vs Eclipse)

```mermaid
flowchart LR
  subgraph YTM_RS["ytm-rs (Child Process WebView)"]
    R1["ytm-rs --login"] --> R2["System WebView2/WKWebView"]
    R2 -->|Redirect music.youtube.com| R3["Extract SAPISID + HttpOnly"]
    R3 -->|stdout| R4["Main Process"]
    R4 --> R5["OS Keyring (2560B chunked)"]
    R5 --> R6["Api::rotate() + epoch"]
  end

  subgraph ECLIPSE["Eclipse PC (CDP + Pairing + Gecko + Vault)"]
    E0["UI import.js -> googleLogin() -> IPC google-login -> Chrome/Edge CDP"] -->|Cookies| E4
    E1["BrowserPairingServer (127.0.0.1:0, nonce)"] -->|Ext Origin| E2["BrowserLoginService"]
    E3["Gecko Profile Reader"] --> E2
    E2 -->|POST /api/ytm/intercept-cookie| E4["YtmAuthManager"]
    E4 --> E5{"safeStorage / vaultProvider?"}
    E5 -->|Yes| E6["Encrypted ytm-accounts.enc"]
    E5 -->|No - RISK| E7[".ytm-master-key.bin (Plaintext Hex)"]
  end
```

---

## 2. Luồng dữ liệu Album / Thư viện & Đề xuất Tối ưu

### 2.1 Luồng dữ liệu hiện tại
- **`ytm-rs` (`src/ytm.rs`, `src/backend.rs`):**
  - `Req::Album { id, load }` gọi `ytm::album(api, id)` -> parse `musicResponsiveListItemRenderer` -> đối chiếu với `ANDROID_VR` `album_queue` (`innertube.rs:53`) để thay thế Music Video ID bằng Audio Track ID chuẩn của album.
  - `backend.rs` quản lý `load` token (chống race condition khi chuyển trang nhanh), tách `Resp::Collection` và `Resp::CollectionMore` cho pagination.
- **Eclipse PC (`src/server/ytm-library-service.js`, `src/server/ytm-discovery.js`):**
  - `ytm-library-service.js` duyệt đệ quy AST JSON (`walk()`) tìm `musicResponsiveListItemRenderer`, `playlistVideoRenderer`, `videoRenderer`, `compactVideoRenderer`, khử trùng lặp qua `globalSeenIds = new Set()`.
  - Hỗ trợ pagination với giới hạn `MAX_TRACK_PAGES = 30`, `MAX_COLLECTION_PAGES = 20`.

### 2.2 Sơ đồ Mermaid: Luồng dữ liệu Album / Thư viện

```mermaid
flowchart TD
  U["UI Request (Album / Library)"] --> B["Backend Service"]
  B -->|Signed-in| AUTH["YtmAuthManager (Cookie + SAPISIDHASH)"]
  B -->|Public Album - Đề xuất| ANON["Anonymous InnerTube WEB_REMIX / ANDROID_VR"]
  AUTH --> API["YouTube Music InnerTube /browse"]
  ANON --> API
  API --> PARSE["AST Parser + globalSeenIds Dedupe"]
  PARSE -->|Summary-first| SUM["Metadata + Cover + Track Count"]
  PARSE -->|Details-on-demand| DET["Lazy-load Tracks / Continuation"]
  SUM --> UI["Renderer UI"]
  DET --> UI
```

### 2.3 Đề xuất Summary-first / Details-on-demand & Anonymous InnerTube Browse
- **Summary-first / Details-on-demand:** Khi tải danh sách thư viện (playlists/albums), chỉ trả về metadata tóm tắt (ID, title, cover, trackCount) ở bước đầu; chỉ fetch danh sách track đầy đủ + continuation khi người dùng mở chi tiết album/playlist. Giảm đáng kể thời gian tải ban đầu và số lượng request InnerTube.
- **Anonymous InnerTube Browse cho Public Albums:** Với album công khai (`MPREb_...` / `OLAK5uy_...`), có thể thử `WEB_REMIX` ẩn danh (kèm `SOCS=CAISAiAD`) hoặc `ANDROID_VR` `next` để lấy danh sách bài hát chuẩn (tránh bị gán nhầm MV). **Lưu ý:** Đây là hành vi YouTube API không được đảm bảo (non-guaranteed); bắt buộc phải có fallback khi gặp `403`, màn hình consent, hoặc lệch client version (client version drift).

### 2.4 Trùng lặp giữa `YtmAuthManager` và `YtmLibraryService`
- Kết quả grep `SAPISIDHASH` trong `src/server/`:
  - `src/server/ytm-auth.js:259-266` (`generateSapisidHash`) và `src/server/ytm-auth.js:975-979`
  - `src/server/ytm-library-service.js:259-262`
  - `src/server/server.js:123-126`
- **Vấn đề:** Logic tính `SHA-1("${ts} ${sapisid} ${origin}")` và dựng header `Authorization: SAPISIDHASH ...` bị lặp lại ở 3 nơi. Cần gom về một helper dùng chung (ví dụ trong `ytm-client-config.js` hoặc `ytm-auth.js`).

---

## 3. Đánh giá Pipeline Video (MV)

### 3.1 Kiến trúc `ytm-rs` (`src/innertube.rs`, `src/video.rs`, `src/ui/nowplaying.rs`)
- Dùng client `VISIONOS` lấy stream URL không mã hóa (không cần PO token/deobfuscate). Lưu ý: cơ chế HLS fallback (1 MiB) trong `innertube.rs` (`hls_audio`, `itag 234`) là fallback cho **audio AAC**, KHÔNG phải fallback cho MV video.
- `video.rs` tự parse fMP4 boxes (`moov`, `moof`, `mdat`), giải mã H.264 **hoàn toàn trên CPU** bằng `OpenH264`, chuyển đổi YUV->RGB (BT.709/BT.601). `video.rs` **không** có giới hạn cứng 720p (`pick_video()` nhận tham số `max_height`); hằng số `READY = 12` chỉ là ngân sách frame-buffer (~30 MB ở 720p), đồng bộ theo audio clock (`LATE = 0.05s`, `SEEK_BACK = 0.5s`).

### 3.2 Kiến trúc Eclipse PC (`src/server/ytm-mv.js`, `src/renderer/mv/mv-player.js`, `src/renderer/mv/mv-sync-controller.js`)
- `ytm-mv.js` resolve MV qua YouTube Data API v3 + fallback InnerTube/yt-dlp, hỗ trợ `VISIONOS_UA` và cache TTL (6h positive / 15m negative).
- `DirectVideoEngine` (`mv-player.js`) dùng `<video>` HTML5 gốc của Chromium (có thể tận dụng hardware decode khi khả dụng, nhưng không đảm bảo GPU decode trên mọi máy).
- `MvSyncController` (`mv-sync-controller.js`) dùng `<audio>` làm master clock, kiểm tra drift mỗi `250ms` (`NUDGE_DRIFT_SEC = 0.08s`, `HARD_SEEK_DRIFT_SEC = 0.35s`).

### 3.3 Sơ đồ Mermaid: Video Pipeline

```mermaid
flowchart LR
  subgraph YTM_RS_VID["ytm-rs (CPU Decode)"]
    V1["VISIONOS /player"] --> V2["fMP4 Fragment Fetch"]
    V2 --> V3["OpenH264 CPU Decode"]
    V3 --> V4["YUV->RGB + 12-frame Buffer"]
    V4 --> V5["egui Texture (Audio Clock)"]
  end

  subgraph ECLIPSE_VID["Eclipse PC (Chromium <video>)"]
    E1["ytm-mv.js (API v3 / InnerTube)"] --> E2["DirectVideoEngine (<video>)"]
    E2 --> E3["Chromium <video> (HW Decode khi khả dụng)"]
    E4["Native <audio> Master Clock"] -->|250ms drift check| E3
  end
```

---

## 4. Bảng So sánh `ytm-rs` vs Eclipse PC

| Tiêu chí | `ytm-rs` | Eclipse PC |
| :--- | :--- | :--- |
| **Đăng nhập** | Child process WebView2/WKWebView/WebKitGTK | Chrome/Edge CDP (luồng UI thực tế) + Browser Extension Pairing (`127.0.0.1:0` + nonce) + Gecko Profile + OAuth PKCE helpers (chưa xác minh production consumer) |
| **Lưu trữ Secret** | Windows: Credential Manager (chunk 2560B); macOS/Linux: ưu tiên OS keyring, fallback `.secret` (`0o600`) | `vaultProvider` / `safeStorage` + fallback `.ytm-master-key.bin` (plaintext hex) |
| **Cookie Rotation** | `keep_signed_in()` mỗi 10 phút, `Api::rotate()` throttle `>= 60s`, xác minh `Revoked` 2 lần cách 60s | Chưa có vòng lặp auto-rotate định kỳ |
| **SAPISIDHASH** | Đủ 3 biến thể (`SAPISIDHASH`, `1PHASH`, `3PHASH`) tập trung | Trùng lặp ở `ytm-auth.js`, `ytm-library-service.js`, `server.js` |
| **Album / Library** | `WEB_REMIX` + `ANDROID_VR` `album_queue` chuẩn hóa track | AST walker + `globalSeenIds`, chưa tách Summary-first |
| **Video Pipeline** | fMP4 + OpenH264 CPU decode (`pick_video(max_height)`, `READY = 12` frame-buffer ~30 MB ở 720p) | `DirectVideoEngine` (`<video>` Chromium, HW decode khi khả dụng) + `MvSyncController` |

---

## 5. Đề xuất Cải tiến Ưu tiên (P0 / P1 / P2)

| Mức độ | Hạng mục | Tác động (Impact) | Rủi ro (Risk) |
| :--- | :--- | :--- | :--- |
| **P0** | **Fail-closed `.ytm-master-key.bin` cho bản packaged:** Cấm ghi plaintext hex key khi `safeStorage` và `vaultProvider` đều không khả dụng. | Cao — Loại bỏ lỗ hổng lộ master key trên Windows/Linux packaged. | Thấp — Cần thông báo rõ cho user nếu OS keyring bị khóa. |
| **P1** | **Gom helper `SAPISIDHASH` dùng chung:** Hợp nhất logic tại `ytm-auth.js`, `ytm-library-service.js`, `server.js` và bổ sung `SAPISID1PHASH` / `SAPISID3PHASH`. | Trung bình — Giảm trùng lặp code, tăng độ ổn định auth. | Thấp — Dễ kiểm thử unit test. |
| **P1** | **Summary-first / Details-on-demand + Anonymous Browse:** Tách metadata thư viện khỏi track list; thử `WEB_REMIX`/`ANDROID_VR` ẩn danh cho public album (non-guaranteed, cần fallback khi gặp 403/consent/client version drift). | Cao — Tăng tốc độ load Library, giảm rate-limit tài khoản. | Trung bình — Cần cập nhật IPC/UI lazy-load. |
| **P2** | **Cookie Rotation & `epoch` guard:** Port cơ chế `keep_signed_in()` (10 phút) + `Api::rotate()` (throttle `>= 60s`, verify `Revoked` 2 lần cách 60s) và `epoch` counter. | Trung bình — Giữ phiên đăng nhập bền hơn. | Thấp. |

---

## 6. Tính năng Giữ nguyên / KHÔNG Port từ `ytm-rs`

1. **KHÔNG port OpenH264 CPU decode & fMP4 parser (`src/video.rs`):** Eclipse đã có `DirectVideoEngine` dùng `<video>` của Chromium (tận dụng hardware decode khi khả dụng), hiệu năng và chất lượng vượt trội so với giải mã CPU.
2. **KHÔNG port `tao`/`wry` child-process WebView (`src/login.rs`):** Eclipse chạy trên Electron + Browser Pairing Extension + Gecko Profile Reader, không cần nhúng thêm runtime WebView2/WebKitGTK riêng.
3. **Giữ nguyên `MvSyncController` (`src/renderer/mv/mv-sync-controller.js`):** Cơ chế master clock `<audio>` với ngưỡng nudge `0.08s` / hard-seek `0.35s` đã tối ưu cho môi trường Electron/WebAudio.
