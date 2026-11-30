# Service audit

| | |
| --- | --- |
| Chủ | TV6 |
| Cổng mặc định | 3008 (3000 trong container) |
| Kho dữ liệu | PostgreSQL database `audit`, schema `audit`; kho file để kiểm thử độc lập |
| Gateway | `/api/v1/audit-entries`, `/api/v1/audit`, `/api/v1/notifications`, `/api/v1/dlq` |
| Nhiệm vụ | [TV6](../docs/nhiem-vu/TV6.md) |

## Sơ đồ mã

| Tệp | Vai trò |
| --- | --- |
| `src/main.ts` | Khởi động Nest và gắn consumer trước khi lắng nghe HTTP |
| `src/audit-controller.ts` | Đăng ký route và các quyền của service |
| `src/audit-service.ts` | Nhận sự kiện, lưu bản sao, kiểm chuỗi, tạo neo nội bộ, xử lý inbox và ghi lỗi xử lý |

## Sơ đồ luồng

```mermaid
sequenceDiagram
  participant I as Identity outbox
  participant Q as RabbitMQ audit.all
  participant A as Audit
  participant D as Kho audit
  participant W as Web qua gateway
  I->>Q: audit.entry
  Q->>A: Phong bì sự kiện
  A->>D: Lưu bản sao theo service nguồn và ID gốc
  W->>A: GET /audit-entries
  A->>D: Đọc nhật ký theo quyền
  A-->>W: Danh sách phân trang
```

## Dữ liệu sở hữu

| Collection | Mục đích |
| --- | --- |
| `audit-copies` | Bản sao mục nhật ký từ các service khác, chỉ ghi thêm qua consumer |
| `audit` | Chuỗi nhật ký nội bộ của audit do chassis niêm phong |
| `anchor-jobs` | Bản chụp đầu chuỗi và gốc Merkle trong kho audit |
| `notifications` | Thông báo theo người nhận, thời điểm đọc và mô phỏng email |
| `processed-messages` | Dấu idempotency do consumer của chassis quản lý |
| `dlq` | Metadata của sự kiện audit đã thất bại lần cuối trong handler |

Endpoint riêng trả bản tóm tắt nhật ký và metadata hàng đợi, không cấp CRUD công khai cho các collection nội bộ.

## Endpoint

Schema request và response ở [openapi.yaml](openapi.yaml). Toàn bộ API dùng Bearer token của identity.

| Phương thức, đường dẫn | Quyền | Mã lỗi chính |
| --- | --- | --- |
| `GET /audit-entries` | `AUDITOR` toàn hệ thống, `ADMIN_AUDITOR` trong tổ chức | `PERMISSION_DENIED`, `INVALID_PAGINATION` |
| `GET /audit/overview` | Đã đăng nhập, số đếm theo phạm vi người gọi | `AUTHENTICATION_REQUIRED` |
| `GET /audit/verify` | `AUDITOR` | `PERMISSION_DENIED` |
| `GET /audit/anchors` | `AUDITOR`, `SYSTEM_ADMIN` | `PERMISSION_DENIED`, `INVALID_PAGINATION` |
| `POST /audit/anchors` | `SYSTEM_ADMIN` | `PERMISSION_DENIED`, `AUDIT_CHAIN_EMPTY`, `AUDIT_CHAIN_INVALID` |
| `GET /notifications` | Đã đăng nhập, theo chính tài khoản đó | `AUTHENTICATION_REQUIRED`, `INVALID_PAGINATION` |
| `PATCH /notifications/{id}/read` | Chính người nhận | `NOTIFICATION_NOT_FOUND` |
| `GET /dlq` | `SYSTEM_ADMIN` | `PERMISSION_DENIED`, `INVALID_PAGINATION` |
| `POST /dlq/{id}/replay` | `SYSTEM_ADMIN` | `DLQ_MESSAGE_NOT_FOUND`, `DLQ_REPLAY_UNAVAILABLE` |

Kiểm toàn vẹn trả HTTP 200 kèm trạng thái từng chuỗi. Chuỗi sai, cắt mất đầu chuỗi đã neo hoặc
đầu chuỗi khác neo có trạng thái `ok: false`.

## Sự kiện

| Phát | Nhận |
| --- | --- |
| `audit.entry` do relay của chassis phát cho các mục nhật ký local | `audit.entry` v1, `signing.step_ready` v1 và dấu đã xử lý cho các sự kiện còn lại |

- [Schema phong bì sự kiện](../packages/contracts/schemas/event-envelope.v1.json) và
  [danh mục sự kiện](../packages/contracts/events.json) là hợp đồng chung.
- Giữ nguyên `audit.entry.data` đã niêm phong và lưu `source` ở bản sao bên ngoài. Consumer chống trùng
  theo UUID phong bì. Bản sao chống trùng theo `(source, data.id)` vì relay có thể tạo UUID mới khi
  phát lại sau lỗi ghi cursor. Nếu cùng khóa nguồn và nội dung khác nhau, báo xung đột và giữ bản cũ.
- Relay chạy ngoài request nên `actor` và `requestId` của phong bì có thể null. Đọc dữ liệu truy vết
  từ mục gốc nếu có. Audit dùng chính chuỗi local của mình để kiểm, tránh vòng lặp bản sao tự phát sinh.
- `signing.step_ready.data.signerId` xác định người nhận. Ghi thời điểm mô phỏng email, không gửi email
  ra ngoài. Các sự kiện chỉ có tổ chức hoặc hợp đồng cần hợp đồng chọn người nhận với service phát.

## Nguồn CodeCash

| Tệp cũ (dưới `../codecash/apps/api/src`) | Áp dụng |
| --- | --- |
| `domain/views/activity.ts` | Nhật ký để tra action, mục gốc và thời điểm |
| `domain/views/integrity.ts`, `trust/service.ts` | Đối chiếu chuỗi và neo, dùng `verifyChain` và `merkleRoot` từ chassis |
| `notifications.ts` | Trạng thái riêng theo người dùng. BTL lưu dấu đã đọc theo từng thông báo |

## Rà soát nghiệp vụ

- Quyền đọc tập trung lên bản nháp theo thẻ service. Quyền riêng `audit-entries:read` cấp toàn hệ
  thống cho kiểm toán, theo tổ chức cho kiểm soát viên. Quyền `audit:read` của CRUD cũ có phạm vi khác.
- Neo hiện nằm trong kho audit. Chốt nơi chứng thực độc lập với TV1 để phát hiện trường hợp sửa cả
  bản sao lẫn neo. Gốc Merkle hiện được lưu cho từng chuỗi.
- `EventBus` hiện chưa có tra cứu và replay chính xác theo ID vào hàng đợi gốc. DLQ của TV6 hiển thị
  lỗi xử lý đã ghi sau lần thứ ba. Thư không parse được ở broker và DLQ của execution cần tích hợp
  thêm. Replay trả 503 cho mục đã biết trong lúc chưa có khả năng này.
- Các màn audit, bộ Postman và cách chạy thí nghiệm có ở [bản kiểm TV6](experiments/TV6.md).

## Cải tiến so với CodeCash

Kiểm toàn vẹn riêng từng service, chống trùng khi relay phát lại, và tách màn vận hành DLQ khỏi
nhật ký đọc thông thường.
