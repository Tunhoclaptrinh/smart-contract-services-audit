# Changelog — audit

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

## Unreleased

- Nhận và sao chép `audit.entry` an toàn khi phát lại, kiểm từng chuỗi và tạo neo Merkle nội bộ.
- Thêm API nhật ký, tổng quan, inbox và metadata DLQ. Hợp đồng replay có phản hồi 503 cho đến khi có adapter theo hàng đợi.
- Thêm kiểm thử file/HTTP và kịch bản đo tải cho TV6.
