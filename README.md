# Vault Relay (`vault-relay`)

Plugin đồng bộ **Obsidian ↔ Kho GitHub Private cố định** theo kiến trúc **Zero-`.git`, Zero-dependency**, thiết kế chuyên biệt cho cặp **Điện thoại Android (Xiaomi 4G)** và **Laptop thường xuyên Offline (phát Hotspot 4G khi cần)**.

## Vì sao mượt trên Android & Laptop Hotspot?

- **Không có thư mục `.git` trong Vault:** Gọi trực tiếp GitHub REST & Git Data API qua `requestUrl` có sẵn của Obsidian (`isDesktopOnly: false`, không vướng CORS, không cần Termux, không tràn RAM WebView).
- **Quét toàn bộ Vault trong 1 request + Cache SHA-1 cục bộ:** Chỉ đọc lại những file thực sự đổi `mtime/size`, gom mọi thay đổi thêm/sửa/xoá thành **1 commit nguyên tử duy nhất**.
- **Chống đứt 4G giữa chừng:**
  - Khi kéo file về (Bước 1): lưu checkpoint từng file ngay khi ghi xong.
  - Khi đẩy file lên (Bước 3): nhớ đệm các blob đã đẩy trong 45 phút — rớt 4G bấm lại chỉ đẩy nốt phần còn dở.
- **Bảo mật Token tuyệt đối & Lưu chế độ riêng từng máy:**
  - `Access Token` và `Cơ chế kích hoạt` lưu trong bộ nhớ cục bộ của thiết bị (`app.saveLocalStorage`), **không bao giờ chạm vào `data.json` hay bất kỳ file nào trong Vault**.
  - Laptop để **Thủ công 1 chạm** (im lặng tuyệt đối khi offline), điện thoại Xiaomi có thể bật **Tự động thông minh** (kéo khi mở app + đẩy sau 20s ngừng gõ).
- **Không bao giờ ghi đè mất chữ:** Khi cả Laptop offline và Xiaomi 4G cùng sửa 1 bài, plugin tự tách bản phụ `TênFile (conflict-tenmay-YYYYMMDD-HHMM).md` và hiện thẻ **Xung đột 1 chạm** (`Giữ máy này` / `Giữ GitHub` / `Mở song song`). File xoá từ xa được đưa an toàn vào `.trash` của Obsidian.

---

## Hướng dẫn tạo Token an toàn nhất (30 giây)

1. Vào GitHub → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Mục **Repository access**: chọn **Only select repositories** → chọn đúng **1 repo private** dùng cho Vault của bạn.
3. Mục **Permissions → Repository permissions**: bật duy nhất **Contents → Read and write**.
4. Dán `owner/ten-repo` và Token vào **Settings → Vault Relay** trên Laptop và Xiaomi, bấm **Kiểm tra kết nối**.

---

## Cài đặt lên Xiaomi Android & Laptop

### Cách 1: Cài qua BRAT (tiện nhất trên điện thoại Android)
1. Cài plugin cộng đồng **BRAT** trong Obsidian.
2. Chọn **Add Beta plugin** → nhập `alann5245-crypto/obsidian-vault-relay` → **Add Plugin** → Bật **Vault Relay**.

### Cách 2: Chép 3 file thủ công (Offline / USB)
Tải `vault-relay-1.0.0.zip` (hoặc 3 file `main.js`, `manifest.json`, `styles.css` từ trang Releases) và đặt vào:
```text
<Thư mục Vault>/.obsidian/plugins/vault-relay/
├── main.js
├── manifest.json
└── styles.css
```

---

## Phát triển & Kiểm thử

```bash
npm install
npm test          # Kiểm thử SHA-1, Base64, Conflict, Khôi phục đứt 4G & Repo trống
npm run build     # Kiểm tra kiểu TypeScript + đóng gói main.js gọn nhẹ
```
