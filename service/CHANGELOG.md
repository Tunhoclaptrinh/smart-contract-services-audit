# Changelog — audit

Thay đổi của service này; mới nhất ở trên. `CHANGELOG.md` ở gốc repo là của phần nền (kéo từ repo
cha), không ghi vào đó để khỏi xung đột khi đồng bộ.

## Unreleased

- Ký cả lô neo Audit qua Signing, lưu bằng chứng và xác minh lại bằng khóa công khai theo `keyId`.

- Ghi metadata sự kiện nghiệp vụ v1, gồm `decision.made` và `rule_set.published`, vào chuỗi audit theo UUID.
- Thêm `GET /audit-entries/export` để tải nhật ký CSV theo quyền và bộ lọc nguồn.

- Gửi thông báo theo recipientIds của sự kiện v1 và chống trùng theo từng người nhận.
- Đọc DLQ trong cùng RabbitMQ vhost và phát lại trực tiếp vào hàng đợi gốc.

- Nhận và sao chép `audit.entry` an toàn khi phát lại, kiểm từng chuỗi và tạo neo Merkle nội bộ.
- Thêm API nhật ký, tổng quan, inbox và metadata DLQ.
- Thêm kiểm thử file/HTTP và kịch bản đo tải cho TV6.
