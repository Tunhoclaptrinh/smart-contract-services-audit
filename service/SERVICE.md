# Service `audit`

Thẻ của service: AI và người đọc tệp này trước khi sửa mã. Chủ service cập nhật nó **trong cùng
commit** với mã theo luật ở mục 4 của `CLAUDE.md` (CI `pnpm check:docs` nhắc khi quên). Mẫu này nằm
trong khuôn; `scripts/new-service.sh` điền tên.

## Thông tin

| | |
| --- | --- |
| Chủ | TV6 (điền tên, tài khoản GitHub) |
| Cổng mặc định | 3008 (`bootstrapService({ port: 3008 })`; trong compose là 3000) |
| Database | `audit` (tài khoản `audit`, `infra/postgres-init.sql`), `PG_SCHEMA=audit` |
| Gọi qua gateway | `/api/v1/audit-entries`, `/api/v1/audit`, `/api/v1/notifications`, `/api/v1/dlq` (`gateway/routes.json` của repo cha) |
| Thẻ nhiệm vụ | `docs/nhiem-vu/TV6.md` |

## Sơ đồ mã

Mỗi tệp trong `service/src` một dòng: làm gì. AI đọc bảng này thay vì mở từng tệp.

| Tệp | Làm gì |
| --- | --- |
| `main.ts` | Khởi động: `bootstrapService({ module, name, port })` |

## Sơ đồ luồng

Luồng chính của service (Mermaid). Sửa khi đổi luồng, thêm lời gọi sang service khác hoặc sự kiện.

```mermaid
sequenceDiagram
  participant W as Web (qua gateway)
  participant S as service
  W->>S: (endpoint)
  S-->>W: (kết quả)
```

## Dữ liệu sở hữu

Chỉ service này ghi các bảng (collection) dưới đây; service khác hỏi qua API hoặc sự kiện.

| Collection | Ý nghĩa | Khai báo trong `packages/contracts/resources.json`? |
| --- | --- | --- |
| audit-copies | Bản sao mục nhật ký của mọi service (chỉ ghi thêm) | chưa |
| chain-heads | Đầu chuỗi băm của từng service để đối chiếu | chưa |
| anchor-jobs | Neo đầu chuỗi | chưa |
| notifications | Thông báo theo người | chưa |
| processed-messages | Khoá idempotent của consumer | chưa |
| dlq | Message hỏng | chưa |

Bản dự kiến theo `docs/PHAN_TICH_THIET_KE.md` §3; chủ service sửa khi chốt.

## Endpoint

Chi tiết ở `service/openapi.yaml`. Mỗi endpoint có ít nhất một lỗi nghiệp vụ 4xx kèm mã.

| Phương thức, đường dẫn | Quyền | Lỗi nghiệp vụ |
| --- | --- | --- |
| `GET /audit-entries` | kiểm toán, kiểm soát viên | 403 |
| `GET /audit/verify` | kiểm toán | 403 |
| `GET /audit/anchors, POST /audit/anchors` | kiểm toán, quản trị | 403 |
| `GET /notifications, PATCH /notifications/{id}/read` | đã đăng nhập | 404 |
| `GET /dlq, POST /dlq/{id}/replay` | quản trị | 404, 403 |

Bản dự kiến theo `docs/PHAN_TICH_THIET_KE.md` §6 (chưa làm); `openapi.yaml` là bản chi tiết.

## Sự kiện

| Phát | Nhận |
| --- | --- |

## Nguồn CodeCash

Tệp trong `../codecash` chuyển vào service này (xem `docs/DOI_CHIEU_CODECASH.md`), và đã chuyển chưa.

| Tệp cũ | Sang | Trạng thái |
| --- | --- | --- |

## Rà soát nghiệp vụ

Chỗ mã cũ lệch, thiếu so với `../codecash/docs/NGHIEP_VU.md`, và đã xử lý thế nào.

## Cải tiến so với CodeCash

Những gì làm khác hoặc tốt hơn bản cũ, và vì sao (dùng cho báo cáo).
