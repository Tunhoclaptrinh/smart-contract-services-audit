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
| `src/audit-service.ts` | Nhận sự kiện, lưu bản sao, kiểm chuỗi, tạo neo nội bộ, xử lý inbox và replay |
| `src/broker-queues.ts` | Liệt kê metadata hàng đợi theo virtual host qua RabbitMQ Management API |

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
| RabbitMQ `*.dlq` | Danh sách và phát lại thông qua broker, trong cùng virtual host |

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
| `POST /dlq/{id}/replay` | `SYSTEM_ADMIN` | `DLQ_MESSAGE_NOT_FOUND`, `DLQ_BROKER_UNAVAILABLE`, `DLQ_MESSAGE_NOT_REPLAYABLE` |

Kiểm toàn vẹn trả HTTP 200 kèm trạng thái từng chuỗi. Chuỗi sai, cắt mất đầu chuỗi đã neo hoặc
đầu chuỗi khác neo có trạng thái `ok: false`.

## Sự kiện

| Phát | Nhận |
| --- | --- |
| `audit.entry` do relay của chassis phát cho các mục nhật ký local | `audit.entry` v1, mọi sự kiện v1 có `data.recipientIds` để tạo thông báo |

- [Schema phong bì sự kiện](../packages/contracts/schemas/event-envelope.v1.json) và
  [danh mục sự kiện](../packages/contracts/events.json) là hợp đồng chung.
- Giữ nguyên `audit.entry.data` đã niêm phong và lưu `source` ở bản sao bên ngoài. Consumer chống trùng
  theo UUID phong bì. Bản sao chống trùng theo `(source, data.id)` vì relay có thể tạo UUID mới khi
  phát lại sau lỗi ghi cursor. Nếu cùng khóa nguồn và nội dung khác nhau, báo xung đột và giữ bản cũ.
- Relay chạy ngoài request nên `actor` và `requestId` của phong bì có thể null. Đọc dữ liệu truy vết
  từ mục gốc nếu có. Audit dùng chính chuỗi local của mình để kiểm, tránh vòng lặp bản sao tự phát sinh.
- Sự kiện v1 chỉ gửi cho các ID được service phát chỉ định trong `data.recipientIds`.
  Ghi một thông báo cho mỗi cặp sự kiện và người nhận. Danh sách thiếu hoặc rỗng không tạo thông báo.
  Danh sách sai kiểu đi theo cơ chế thử lại của chassis. Email chỉ ghi dấu mô phỏng.

## Nguồn CodeCash

| Tệp cũ (dưới `../codecash/apps/api/src`) | Áp dụng |
| --- | --- |
| `domain/views/activity.ts` | Nhật ký để tra action, mục gốc và thời điểm |
| `domain/views/integrity.ts`, `trust/service.ts` | Đối chiếu chuỗi và neo, dùng `verifyChain` và `merkleRoot` từ chassis |
| `notifications.ts` | Trạng thái riêng theo người dùng. BTL lưu dấu đã đọc theo từng thông báo |

## Rà soát nghiệp vụ

- Quyền đọc tập trung lên bản nháp theo thẻ service. Quyền riêng `audit-entries:read` cấp toàn hệ
  thống cho kiểm toán, theo tổ chức cho kiểm soát viên. Quyền `audit:read` của CRUD cũ có phạm vi khác.
- Neo hiện nằm trong kho audit. Thiết kế đã chốt dùng `POST /attestations` của signing để ký
  đầu chuỗi và dùng khóa công khai tin cậy của signing khi kiểm. Tích hợp chữ ký chờ hợp đồng
  request, response và phân phối khóa từ TV3. Snapshot nội bộ vẫn dùng để đối chiếu chuỗi local.
- Khi có BUS_URL, audit dùng RabbitMQ Management API để tìm tất cả `*.dlq` trong cùng vhost.
  Đặt `AUDIT_RABBITMQ_MANAGEMENT_URL` nếu Management API dùng địa chỉ khác. Chassis listDead
  đọc tối đa 1.000 mục mỗi queue và replayDead phát trực tiếp vào queue gốc. Thư thiếu ID hoặc
  queue gốc không có nút replay. Metadata broker hiện chưa có thời điểm đưa vào DLQ.
- RabbitMQ khai báo trước audit.all, nên producer chạy được khi container audit tắt.
- Các màn audit, bộ Postman và cách chạy thí nghiệm có ở [bản kiểm TV6](experiments/TV6.md).

## Cải tiến so với CodeCash

Kiểm toàn vẹn riêng từng service, chống trùng khi relay phát lại, và tách màn vận hành DLQ khỏi
nhật ký đọc thông thường.
