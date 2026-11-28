# Vault Relay (`vault-relay`)

Plugin đồng bộ **Obsidian ↔ Kho GitHub Private cố định** theo kiến trúc **Zero-`.git`, Zero-dependency**, thiết kế theo triết lý **3 Ốc Đảo Độc Lập + Máy bấm Đồng bộ là Cửa trên**.

## Điểm cốt lõi (v1.1.0)

- **Không cần thư mục `.git`:** Chạy mượt trên cả Android (Xiaomi 4G), iOS và Laptop qua `requestUrl` gốc của Obsidian (`main.js` < 45 KB).
- **Quy tắc "Ông bấm đồng bộ là Cửa trên" (0 sinh file `conflict`):**
  - File máy này **không chạm vào**: tự kéo bài mới/cập nhật từ GitHub về, hoặc đưa bài đã xoá từ xa vào `.trash`.
  - File máy này **đã thêm / sửa / xoá**: máy đang bấm thắng tuyệt đối, đẩy thẳng lên GitHub thành 1 commit nguyên tử.
  - **Hoàn tác 1 chạm từ tầng lưu trữ GitHub:** Nếu vừa đè hoặc xoá trúng file mà máy kia cũng vừa sửa trên GitHub, cửa sổ giữ mở và hiện nút **Hoàn tác** để kéo lại đúng mã SHA trước đó ngay lập tức mà không bao giờ tạo file rác `(conflict-...)` trong Vault.
- **Mượt cả khi Offline Hotspot lẫn khi Cả 3 Cùng Online:**
  - Chống đứt 4G giữa chừng (lưu checkpoint từng file khi kéo + nhớ đệm blob khi đẩy).
  - Khi cả 2 máy cùng online và đẩy sát giây nhau (`HTTP 422`), tự động gộp đầu nhánh mới trong tích tắc mà không phải tải lại blob.
- **Giao diện tối giản 100% theo Theme gốc Obsidian:** Tự nhận màu `--interactive-accent` của mọi Theme Sáng/Tối, sơ đồ trực quan `[Thiết bị ⇄ Kho GitHub]`, toàn bộ hướng dẫn nằm gọn trong trang Cài đặt plugin.

## Cài đặt nhanh (BRAT / Thủ công)

- **BRAT:** Thêm `alann5245-crypto/obsidian-vault-relay` → bật **Vault Relay**.
- **Thủ công:** Chép `main.js`, `manifest.json`, `styles.css` từ Release mới nhất vào `<Vault>/.obsidian/plugins/vault-relay/`.
