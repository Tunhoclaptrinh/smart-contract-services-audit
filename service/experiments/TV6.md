# Audit và hàng đợi | TV6

## Bằng chứng có thể chạy độc lập

- `pnpm test` trong repo audit chạy fixture identity và audit với hai kho file riêng và
  `MemoryBus` của chassis. Ca kiểm dùng relay thật của identity, hai dạng trùng, chuỗi bị sửa,
  một mục lỗi được thử ba lần, thông báo chỉ hiện cho người nhận.
- `pnpm test` trong frontend chạy các màn audit với MSW. Thư mục `TV6 — Audit` trong collection
  `btl-backend/postman/smart-contract.postman_collection.json` kiểm tra cả đường thành công lẫn lỗi quyền.
- Audit lưu bản sao nguyên vẹn theo `(source, data.id)`. Nhật ký nội bộ của audit dùng trực tiếp
  chuỗi local, tránh vòng lặp khi ghi bản sao tạo thêm nhật ký. Neo hiện lưu đầu chuỗi trong kho
  audit, phục vụ đối chiếu khi sửa hoặc cắt bản sao sau đó. Cần nơi chứng thực độc lập để phát hiện
  trường hợp sửa cả bản sao lẫn neo.

## Tải k6 và thí nghiệm F4

`audit.k6.js` dùng được cho F1–F4 với `SCENARIO`, `WORKLOAD_PATH`, `METHOD`,
`REQUEST_BODY` và `EXPECTED_STATUSES` theo thao tác cần đo. Dùng token test của đúng vai trò qua
biến `ACCESS_TOKEN`. Mặc định kịch bản đánh vào danh sách audit. Thông số tải dùng `VUS`,
`DURATION`, `P95_MS` và chỉ trỏ tới gateway local.

```powershell
$env:SCENARIO = 'F4'
$env:WORKLOAD_PATH = '/audit-entries'
k6 run --summary-export f4-baseline.json service/experiments/audit.k6.js
```

1. Chuẩn bị stack Docker riêng có identity, contract, signing, execution, audit và gateway. Giữ
   execution hoạt động trong lượt đối chứng. Từ repo backend chạy `node scripts/e2e.mjs` với URL
   gateway của stack thử, yêu cầu đủ bước 1–10 và ghi JSON `--out`. Ghi ID hợp đồng, số mốc và
   `requestId` của bước ký cuối, bước nhập execution và bước kiểm audit.
2. Trong lượt gây lỗi, dùng thư mục `E2E` của collection Postman chung. Tạo hợp đồng mới, chạy đến
   `14 E2E — Buyer signs step 1` và giữ các biến phiên ký. Kiểm tra `execution.contracts` tồn tại
   trên RabbitMQ. Dừng riêng execution bằng `docker compose -p <project-thu> stop execution`.
3. Gửi một phong bì v1 loại `contract.activated` chứa gói sai vào exchange `scw.events` của stack
   thử. Ghi UUID tin lỗi. Tiếp tục `15 E2E — Supplier signs step 2 -> ACTIVE` và xác nhận hợp đồng
   chuyển `ACTIVE` khi execution vẫn tắt. Ghi số tin đang chờ ở `execution.contracts`.
4. Bật lại execution bằng `docker compose -p <project-thu> start execution`. Từ lúc bật, đo thời
   gian cho đến khi `16 E2E — Execution has imported contract` đọc được đủ số mốc của ID hợp đồng
   đã chốt. Qua `GET /dlq`, đối chiếu UUID tin lỗi với queue gốc `execution.contracts` và ba lần
   xử lý. Qua audit, tìm `IMPORT_SIGNED_CONTRACT` theo ID hợp đồng và chờ chuỗi hợp lệ. Đếm ID hợp
   đồng nhập duy nhất, số thiếu và số tin lỗi. Lưu ID tương quan thay cho token hoặc payload.
5. Giữ cùng tải, dữ liệu và thời gian chờ ở hai lượt. Thu thời gian từng mẫu nếu cần báo p95.

| Lần | Hợp đồng dự kiến | Hợp đồng đã vào execution | Số thiếu | Lỗi vào DLQ | p95 |
| --- | --- | --- | --- | --- | --- |
| Baseline E2E (01/12) | 1 | 1 | 0 | Chưa đo | Chưa đo |
| Baseline bằng công cụ tự động (01/12) | 1 | 1 | 0 | 0 tin tăng thêm | Chưa đo |
| F4 | | | | | |

## Lighthouse

Lấy hai bản web build cùng dữ liệu, thiết bị và cấu hình mạng. Mở cùng trang tổng quan với phiên
đăng nhập thử. Lưu HTML/JSON Lighthouse cho bản trước và sau, ít nhất ba lượt cho mỗi bản,
so sánh trung vị điểm Performance, LCP, TBT, CLS và tổng JS tải ở lần mở đầu. Ghi hash commit
của từng bản. Các trang audit mới là route lazy và dùng lại thư viện UI chung.

| Bản | Performance | LCP | TBT | CLS | JS ban đầu |
| --- | --- | --- | --- | --- | --- |
| Trước | 50 | 5.511 ms | 965 ms | 0,00003 | 599.061 B |
| Sau | 50 | 5.639 ms | 921 ms | 0,00003 | 600.769 B |

Mẫu đo local dùng Lighthouse 13.6.0, Chrome Headless Shell và cùng một dữ liệu fixture. Cả hai
bản build mở màn tổng quan với cache JavaScript trống. Bản trước nạp tĩnh năm màn audit, bản
sau dùng route lazy. Bảng ghi trung vị ba lượt mỗi bản. Điểm Performance bằng nhau, LCP tăng
khoảng 127 ms và TBT giảm 44 ms trong mẫu này. Số byte trong bảng tính toàn bộ JavaScript được
tải để mở tổng quan. Riêng tài nguyên JavaScript khai báo trong HTML giảm từ 595.108 xuống
593.483 byte gzip.

## Ảnh chụp web

Mở web qua gateway local, lấy access token của hai tài khoản fixture thuộc vai trò `AUDITOR`
và `SYSTEM_ADMIN`, rồi đặt `AUDITOR_TOKEN` và `ADMIN_TOKEN` trong phiên PowerShell. Trong
`btl-frontend`, chạy:

```powershell
$env:CHROME_BIN = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node src/features/audit/tools/screenshots.mjs
```

Đặt `WEB_URL` nếu web dùng cổng khác và `SCREENSHOT_DIR` để đổi thư mục đích. Script dùng
profile tạm và chụp nhật ký, toàn vẹn, DLQ, tổng quan và thông báo.

## Nội dung báo cáo và vấn đáp

### MS 2.4 · Đồng bộ và bất đồng bộ

```mermaid
flowchart LR
    Web -->|HTTP tra cứu| Gateway
    Gateway -->|HTTP| Identity
    Gateway -->|HTTP| Audit
    Identity -.->|audit.entry qua outbox| RabbitMQ
    Services[Service nghiệp vụ] -.->|audit.entry và sự kiện nghiệp vụ qua outbox| RabbitMQ
    RabbitMQ -.->|audit.all| Audit
```

Gateway chờ phản hồi khi web tra cứu. Giao dịch nghiệp vụ hoàn tất sau khi ghi dữ liệu và mục
audit ở kho của service nguồn. Relay phát sự kiện sang RabbitMQ, rồi audit đọc từ `audit.all`.
Vì giao dịch nghiệp vụ không chờ audit nhận sự kiện, backlog có thể dồn lại khi audit dừng.

### MS 4.1 · Timeout, thử lại và hành vi khi lỗi

| Đường gọi | Timeout và thử lại | Khi thất bại |
| --- | --- | --- |
| Gateway → service | Mặc định 10 giây. Gateway không tự gửi lại. | Gateway trả `503 UPSTREAM_UNAVAILABLE` khi không kết nối được, `504 UPSTREAM_TIMEOUT` khi quá hạn. |
| Service → service qua `ServiceClient` | Mặc định 3 giây mỗi lần và tối đa hai lần thử lại cho lời gọi idempotent hoặc có khóa chống trùng. | Chassis trả lỗi hạ tầng chuẩn. Service gọi áp dụng trạng thái chờ hoặc bù trừ theo saga. |
| Outbox → RabbitMQ | Relay thử lại ở chu kỳ tiếp theo khi publish lỗi. | Mục gốc vẫn ở kho service. Relay giữ cursor cho tới khi publish thành công. |
| RabbitMQ → audit consumer | Handler được thử tối đa ba lần. | Tin lỗi vào DLQ. Người quản trị có thể phát lại vào queue gốc. |
| Audit → RabbitMQ Management | Tối đa 4 giây mỗi trang khi liệt kê queue. | API DLQ báo `503 DLQ_BROKER_UNAVAILABLE`. |

### MS 4.3 · Bản sao audit và DLQ

RabbitMQ giao ít nhất một lần. Khi phát lại, consumer nhận dạng cùng UUID, còn bản sao dùng cặp
nguồn và ID mục gốc để xử lý cả trường hợp phong bì có UUID mới. Trang nhật ký lấy bản sao qua API
phân trang và áp dụng quyền của người đọc.

Audit tính lại SHA-256 trên mục gốc rồi kiểm số thứ tự, liên kết và đầu chuỗi đã neo. Neo Merkle nội bộ
hữu ích để đối chiếu bản sao. Chứng thực độc lập cần một kho khác để phát hiện khi cả bản sao lẫn neo
cùng bị chỉnh sửa. Kiểm soát viên chỉ đọc bản tóm tắt thuộc tổ chức. Tài khoản kiểm toán có thể kiểm
chuỗi toàn hệ thống. Thông báo chỉ trả về cho người nhận.

Handler lỗi được thử ba lần. Lỗi cuối cùng được ghi metadata và broker đưa message vào DLQ để các
mục sau tiếp tục. Chassis phát lại vào đúng queue gốc và xác nhận publish trước khi bỏ mục DLQ cũ.
Thử nghiệm F4 và bảng định lượng thuộc MS 5.4 và 6.2.

### Kết quả kiểm thử độc lập

- Backend chạy được với kho file. 5 ca TV6 và smoke HTTP đạt. Bộ chassis có 50 ca đạt và 3 ca
  PostgreSQL bỏ qua khi chưa có `DATABASE_URL`.
- Frontend build thành công, 79 test đạt, trong đó 25 test thuộc năm màn TV6. Độ phủ dòng theo cấu
  hình chung của frontend là 58,82%.

## Tích hợp Docker Compose (28/11)

- Gateway báo cả bảy upstream hoạt động. Health của audit xác nhận driver PostgreSQL và RabbitMQ
  có một consumer cho `audit.all`.
- Hai mục seed đầu của identity bị hụt ở lần chạy đầu vì publisher chạy trước khi hàng đợi audit
  được bind. RabbitMQ base khai báo sẵn hàng đợi từ definitions. Service phát chỉ cần broker healthy.
- Stack chính nhận lại hai mục seed gốc đã niêm phong từ PostgreSQL qua RabbitMQ. Kiểm tra đăng nhập
  qua gateway tìm thấy bản sao đúng `requestId`, chuỗi identity hợp lệ và cả 9 ca HTTP audit đạt.
- Số đo k6 trước đây là smoke và được lưu riêng khỏi bảng kết quả thí nghiệm.

## F4 identity → audit (30/11)

Thử trên stack Docker cách ly với PostgreSQL, RabbitMQ, identity, audit và gateway. Tắt audit,
đăng nhập 100 lần qua gateway rồi bật audit và đối chiếu từng `requestId`. Lượt thử dùng
4 request đồng thời và đặt giới hạn đăng nhập 200/phút cho riêng identity fixture.

Để chạy lại trên Windows hoặc Linux, đặt repo audit, identity và backend cạnh nhau theo tên
thư mục trong tài liệu nhóm. Cần Node.js 24, Docker Compose và bản backend có cấu hình RabbitMQ
khai báo trước `audit.all` và `audit.all.dlq`. Từ repo audit, chạy:

```sh
node service/experiments/identity-f4.mjs
```

Lệnh mặc định dựng image thử và ghi kết quả vào `.data/tv6-f4-reproduced.json`. Dùng
`--reuse-images` để dùng lại các image của lượt thử trước. Có thể đổi cổng qua
`TV6_F4_GATEWAY_PORT` (mặc định 13000) và `TV6_F4_RABBIT_PORT` (mặc định 15673). Các
container và volume của lượt thử được dọn khi lệnh kết thúc.

| Chỉ số | Kết quả |
| --- | --- |
| Đăng nhập thành công khi audit tắt | 100/100 |
| Mục audit nhận lại | 100/100 |
| Mục bị mất | 0 |
| Thư vào DLQ trong F4 | 0 |
| Thư đang chờ khi audit tắt, tại thời điểm lấy mẫu | 132 |
| Thời gian gửi 100 lượt đăng nhập | 54,86 giây |
| Thời gian bật audit lại và qua kiểm tra sức khỏe | 8,73 giây |
| Thời gian chờ đối chiếu đủ bản ghi sau khi audit đã sẵn sàng | 18,56 giây |

Lượt chạy lại bằng script trong repo xác nhận 100/100 bản ghi, 0 mục mất và 0 thư vào DLQ.

Theo lịch nhóm, lượt F4 có dừng execution trên luồng ký và kích hoạt hợp đồng thật sẽ đo sau 04/12.

### Chạy F4 trên luồng ký hợp đồng

`signed-f4.mjs` dùng luồng 10 bước của `btl-backend/scripts/e2e.mjs`. Chạy đối chứng trên stack local đang hoạt động từ repo audit:

```powershell
node service/experiments/signed-f4.mjs --project smart-contract --baseline
```

Cho lượt dừng execution, dùng một project Compose riêng có gateway và RabbitMQ publish trên loopback. Ví dụ khởi động từ `btl-backend`:

```powershell
$env:GATEWAY_PUBLISH_PORT = '13001'
$env:RABBITMQ_UI_PORT = '15674'
docker compose -p tv6-signed-f4 up -d --build --wait
```

Từ repo audit, chạy `node service/experiments/signed-f4.mjs --project tv6-signed-f4`. Công cụ dừng execution trước chữ ký cuối, gửi đúng một sự kiện `contract.activated` có phong bì hợp lệ và gói lỗi, rồi xác nhận hợp đồng thật đã `ACTIVE` và cả hai tin đang chờ trong `execution.contracts`. Sau khi bật execution, công cụ đo thời gian nhập đủ mốc, đối chiếu mục audit của đúng hợp đồng và tìm UUID tin lỗi trong `/dlq`. Lượt thử đạt khi thiếu 0 hợp đồng và đúng một tin tăng thêm trong `execution.contracts.dlq` sau ba lần xử lý.

Báo cáo JSON lưu số tin chờ, thời gian phục hồi, mốc dự kiến và thực nhận, ID mục audit, UUID và số lần xử lý tin lỗi. Đặt `RABBITMQ_PASSWORD` và `E2E_PASSWORD` nếu stack thử đã đổi mật khẩu demo. Dùng `--out` để đặt đường dẫn báo cáo riêng cho mỗi lượt. Ca tự động `service/test/signed-f4.test.mjs` kiểm trình tự bằng fixture. Xem kết quả trên luồng thật ở mục Nghiệm thu F4 ngày 05/12.

Khi bước ký cuối yêu cầu xác nhận thiết bị, công cụ vẫn dừng Execution trước khi gửi yêu cầu ký. Báo cáo lưu `signatureRequestId` từ yêu cầu mở lượt ký và `deviceApprovalRequestId` từ yêu cầu xác nhận thiết bị thành công. Sau khi xác nhận, nếu Contract còn `SIGNING`, công cụ đọc lại tối đa 10 lần, cách nhau 500 ms, để chờ chuyển sang `ACTIVE`. Ca tự động kiểm cả hai thao tác ký và xác nhận diễn ra khi Execution đang dừng, hợp đồng thực sự lên `ACTIVE` và hai tin vẫn chờ trước khi bật lại.

Lượt đối chứng tự động ngày 01/12 đạt 10/10 bước. Hợp đồng `B010-2026-0003` nhập đủ các mốc 1–4, có đúng một mục audit `IMPORT_SIGNED_CONTRACT` của hợp đồng và có 0 tin tăng thêm trong DLQ execution. Báo cáo local mặc định nằm ở `.data/tv6-signed-f4-baseline.json`.

## Kiểm tra tích hợp RabbitMQ và Postman (30/11)

- Queue thử `execution.tv6-fixture` đưa sự kiện vào DLQ sau ba lần xử lý thất bại. Audit liệt kê
  sự kiện, trả HTTP 200 khi replay, rồi RabbitMQ giao lại đúng một lần vào queue gốc.
- Với sự kiện thử `signing.step_ready`, người có ID lặp trong `data.recipientIds` nhận một thông
  báo. Người chỉ có ID trong `data.signerId` nhận 0 thông báo.
- Newman chạy thư mục `TV6 — Audit` qua gateway. Cả 11 request và 20 phép kiểm tra đều đạt.

## Phối hợp kiểm tra thông báo và neo độc lập

Nhờ chủ repo thêm `data.recipientIds: string[]` vào các sự kiện thông báo trong phong bì v1.
Service phát lấy ID tài khoản từ dữ liệu nghiệp vụ và có thể dùng `notifyData` của chassis.
Danh mục sự kiện thông báo nằm trong `btl-backend/packages/contracts/events.json`.

| Chủ repo | Sự kiện cần đối chiếu khi tích hợp |
| --- | --- |
| TV2 · contract | `contract.review_requested`, `contract.agreed` |
| TV3 · signing | `signing.step_ready`, `contract.activated` (đã đối chiếu trên nhánh PR), `evidence.verified`, `evidence.rejected` |
| TV4 · execution | `dispute.opened`, `dispute.resolved` |
| TV5 · decision và payment | `decision.made`, `payment.settled`, `payment.failed` |

Khi từng service phát sự kiện từ luồng thật, TV6 đối chiếu hai tài khoản qua gateway. Tài khoản
có ID trong `recipientIds` thấy đúng một thông báo theo sự kiện. Tài khoản ngoài danh sách thấy
0. Ghi lại loại sự kiện và ID tương quan để kiểm tra lại.

### Thông báo kích hoạt hợp đồng trên nhánh Signing #15 (04/12)

Chạy trên project Docker riêng `tv6-signing-delivery` với repo cha `5ff255a`, Signing `65f147d`
và Execution `dd658ba`. Gateway của stack thử dùng timeout 22 giây. Queue thử lắng nghe
`contract.activated` từ exchange `scw.events` được tạo trước khi ký hợp đồng.

1. Chạy luồng ký hai bên có xác nhận thiết bị trên hợp đồng mới. Kỳ vọng E2E 10/10, hợp đồng
   `ACTIVE`, Execution nhập đủ bốn mốc và Audit xác minh hợp lệ bảy chuỗi.
2. Đọc phong bì `contract.activated` trên queue thử. Kỳ vọng version 1, `recipientIds` chứa đúng
   `u-owner` và `u-supplier`. Tra cùng UUID trong `GET /api/v1/audit-entries?source=audit` bằng
   kiểm toán viên. Kỳ vọng một bản ghi, nguồn phát `signing` và đúng ID hợp đồng.
3. Gọi `GET /api/v1/notifications` cho `owner@novaan.vn`, `supplier@phuminh.vn`,
   `controller@novaan.vn` và `admin@novaan.vn`. Số thông báo theo UUID kỳ vọng là 1, 1, 0, 0.
   Kiểm soát viên là thành viên hợp đồng nằm ngoài danh sách người ký.
4. Giao lại nguyên phong bì cùng UUID trực tiếp vào queue `audit.all` trên stack thử. Sau khi
   Audit xác nhận xử lý, số thông báo vẫn là 1, 1, 0, 0 và nhật ký vẫn có đúng một bản ghi.

Cả bốn bước đã đạt với hợp đồng `B010-2026-0001` và UUID
`a546180a-fedb-430d-a4bc-6919e45ea0d3`. Bản ghi Audit có `requestId: null`. Ca này dùng UUID
để đối chiếu giữa broker, nhật ký và thông báo. Số liệu local ở
`.data/tv6-signing-delivery-proof.json` và `.data/tv6-signing-delivery-baseline-e2e.json`.

Để ghép neo độc lập, TV3 cần bàn giao hợp đồng `POST /attestations`, dữ liệu chính xác được ký,
định dạng chữ ký, cách lấy khóa công khai và cách tra khóa theo mã khóa nếu có luân chuyển.
Sau khi ghép, TV6 kiểm tra chữ ký đúng, đầu chuỗi bị đổi, chữ ký bị đổi và khóa sai. Lưu cùng neo
thông tin cần thiết để verify lại sau khi signing đổi khóa.

### Nhật ký xác minh chứng từ qua Signing (05/12)

Trên stack Docker riêng `tv6-final`, dùng `owner@novaan.vn` và tài liệu của hợp đồng demo
`B010-2026-0001` đã ký. Gọi `POST /api/v1/verifications` với `documentId` của tài liệu và lần
lượt đặt `kind` là `DOCUMENT` và `INVOICE`. Cả hai yêu cầu trả HTTP 202. Đọc kết quả qua
`GET /api/v1/verifications/{id}` cho đến khi hoàn tất.

| Yêu cầu | Kết quả | Sự kiện Signing được Audit ghi một lần |
| --- | --- | --- |
| Kiểm nội dung tài liệu | `VERIFIED` | `evidence.verified`, UUID `c7403b0a-c387-45e2-a03c-7ad9112e3950` |
| Kiểm theo yêu cầu hóa đơn với cùng tài liệu demo | `REJECTED` với `SIGNATURE_INVALID` | `evidence.rejected`, UUID `adc6709e-00c8-47ba-96be-150944a3c961` |

Kiểm toán viên đối chiếu đúng hai UUID và ID xác minh trong `GET /api/v1/audit-entries?source=audit`.
Cả bảy chuỗi đều hợp lệ. Signing hiện phát hai sự kiện này chưa có `recipientIds`. Chủ hợp đồng,
nhà cung cấp và kiểm soát viên đều có 0 thông báo cho từng UUID. Phần gửi thông báo chờ TV3 chốt
người nhận theo nghiệp vụ. Bằng chứng local nằm ở `.data/tv6-evidence-after-base.json`.

Với cùng hợp đồng demo, Audit cũng ghi đúng một mục nguồn Contract cho mỗi sự kiện
`contract.review_requested` (`11a084a1-2464-4ec5-b177-9f15f5c5cd5b`) và
`contract.agreed` (`311b2df0-ff0e-4b18-8902-0b9e5ab2655d`). Hai sự kiện này vẫn chờ TV2
chốt đối tượng nhận thông báo.

### Ký và xác minh neo qua Signing (04/12)

Chạy Docker riêng với repo cha `5ff255a` và nhánh Signing `8ce4a77`. Signing dùng khóa Ed25519
dành riêng cho stack thử. Khi triển khai, cấu hình `AUDIT_ATTESTATION_PRIVATE_KEY_FILE` cho Signing
và đặt thư mục lưu khóa công khai `AUDIT_ATTESTATION_PUBLIC_KEY_DIR` trên volume bền để tra được
khóa cũ sau khi dựng lại container.

1. Đăng nhập tài khoản quản trị hệ thống demo `sysadmin@scw.vn`, gửi `POST /api/v1/audit/anchors`.
   Kỳ vọng HTTP 201, có `attestation` với mã băm, chữ ký, thuật toán và `keyId`. Luồng cần có dữ
   liệu nhật ký từ các lần đăng nhập hoặc từ E2E hợp đồng.
2. Dùng `auditor@scw.vn` để liệt kê neo và gọi `GET /api/v1/audit/verify`. Các nguồn trong neo
   đạt `anchor: MATCH`, `attestation: VERIFIED` và `ok: true`.
3. Thử dùng tài khoản kiểm toán viên để tạo neo, kỳ vọng HTTP 403. Gọi đường ký nội bộ qua
   gateway, kỳ vọng HTTP 404.
4. Trên stack thử, đổi khóa Ed25519 của Signing rồi tạo neo thứ hai. Kỳ vọng neo mới có
   `keyId` khác và khóa cũ vẫn tra được trực tiếp từ Signing, xác minh đúng chữ ký của neo đầu.

Đã chạy qua cả bốn bước. Neo đầu `fa541c8c-6b49-4b8f-a63e-ce4ba7ebba47` và neo sau khi đổi khóa
`9d192699-6a80-4168-9324-ab0512a2d761` xác minh được trên năm nguồn. Bằng chứng local ở
`.data/tv6-anchor-rotation.json`. Bộ test Audit kiểm thêm lô mẫu, thay đổi gốc Merkle, chữ ký sai,
khóa sai và lỗi tra khóa.

## Trạng thái tích hợp ngày 01/12

- `signing@abfb70a` phát `contract.activated` với `data.package`, và `execution@b80e77a` đăng ký
  consumer `execution.contracts` cho sự kiện đó. Gói hợp đồng giữ số đồng ở dạng chuỗi.
- Contract `main` đã có `GET /contracts/{id}/package`. Signing #10 đã chuyển sang đọc gói này và
  gửi đúng action cùng `version` khi khóa, mở khóa và kích hoạt hợp đồng. Chi tiết bản sửa ở
  `btl-backend/docs/E2E_KET_QUA.md`. Gói điều khoản hiện vẫn cần TV2 bổ sung tên tổ chức và
  `ruleSet` thật cho bước chấm mốc.
- TV6 chạy lại lượt đối chứng với PostgreSQL và RabbitMQ trên stack Docker riêng. Cả 10 bước đạt.
  Hợp đồng `B010-2026-0001` chuyển `ACTIVE` sau hai lượt ký, execution nhập đủ 4 mốc, audit nhận
  mục từ identity, contract, signing, execution và audit, xác minh hợp lệ cả 7 chuỗi. Mã truy vết
  cho lượt kiểm audit là `c9d531e6-249c-4bae-86c8-a43ebbb326b8`.
- Các lượt phát `contract.review_requested`, `contract.agreed`, `signing.step_ready` và
  `contract.activated` đã có trong code nguồn hiện tại. TV2 và TV3 cần bổ sung `data.recipientIds`
  để TV6 kiểm tra thông báo trên luồng thật. Signing `main` chưa có `POST /attestations`.
- Bộ test audit đạt cả 6 ca và smoke HTTP. Bộ chassis đạt 65/69 ca, 4 ca cần hạ tầng được bỏ qua.
  Ca `deduplicates activated contracts by package identity and parks an invalid event` của
  execution đạt với `MemoryBus`, xác nhận phát trùng vẫn chỉ nhập một hợp đồng và một mốc, còn
  gói sai vào DLQ.
- Chạy lại trên Docker với RabbitMQ, PostgreSQL, gateway, identity, execution và audit. Gói
  `contract.activated` lỗi vào `execution.contracts.dlq` sau ba lần xử lý và xuất hiện qua
  `GET /dlq`. Gói thử hợp lệ được phát lặp, execution vẫn chỉ nhập một mốc với
  `plannedVnd = "900000000000000001"` và audit nhận đúng một mục `IMPORT_SIGNED_CONTRACT`.
  Người có ID lặp trong `data.recipientIds` nhận một thông báo, tài khoản ngoài danh sách nhận 0.
  Lượt này dùng gói sự kiện thử. F4 trên luồng ký và kích hoạt hợp đồng thật vẫn theo lịch nhóm.

## Thông báo tranh chấp trên stack thật (02/12)

Execution PR #7 phát `dispute.opened` và `dispute.resolved` với `recipientIds` của các thành viên hợp đồng. Lượt đối chứng 10 bước trên Docker với execution `afe3001` tạo hợp đồng `B010-2026-0004`, nhập đủ 4 mốc. Sau đó nhà cung cấp mở tranh chấp và chủ hợp đồng giải quyết qua gateway.

| Sự kiện | Chủ hợp đồng | Nhà cung cấp | Kiểm soát viên | Quản trị cùng tổ chức nhưng ngoài hợp đồng |
| --- | ---: | ---: | ---: | ---: |
| `dispute.opened` | 1 | 1 | 1 | 0 |
| `dispute.resolved` | 1 | 1 | 1 | 0 |

Nhà cung cấp nhận HTTP `403` khi thử giải quyết tranh chấp. Để chạy lại, tạo hợp đồng demo mới bằng `signed-f4.mjs --project smart-contract --baseline` như hướng dẫn phía trên. Từ repo audit, dùng ID hợp đồng vừa tạo:

```powershell
$contractId = (Get-Content .data/tv6-signed-f4-baseline.json -Raw | ConvertFrom-Json).contractId
node service/experiments/execution-notifications.mjs --contract $contractId
```

Ca kiểm cần demo login và đúng ba thành viên do luồng E2E thiết lập. Báo cáo `.data/tv6-execution-notifications.json` ghi ID mốc, ID tranh chấp, hai `requestId` và số thông báo theo tài khoản. Dùng `TV6_GATEWAY_PORT` nếu gateway local chạy khác cổng 3000.

## Tích hợp decision và CSV audit (03/12)

Trên Docker, công bố bộ luật demo `TV6_SMOKE_F64795C7` và gửi facts `SCW_MILESTONE_FACTS_V1` theo fixture của decision. Hai lần gửi cùng facts trả cùng `evaluationId`. Audit ghi đúng một mục `decision.made` và một mục `rule_set.published`, đều có `eventSource=decision` trên chuỗi `source=audit`. API xác minh chuỗi audit trả `ok: true`.

Tải `GET /audit-entries/export?source=audit` qua gateway bằng `auditor@scw.vn` trả HTTP 200 và có cả hai mục trong CSV. `sysadmin@scw.vn` và `controller@novaan.vn` nhận 403 vì mỗi tài khoản thiếu một trong hai quyền bắt buộc. Fixture trên Docker dùng facts demo gọi trực tiếp decision. Ca `service/test/audit.test.mjs` kiểm bổ sung khi `decision.made` có danh sách người nhận và khi broker giao lại UUID sau khi mất dấu chống trùng ngoài giao dịch.

## Baseline tải nhật ký k6 (03/12)

Trên gateway Docker local, đọc `GET /audit-entries` với tài khoản `AUDITOR`, 2 người dùng ảo và thời lượng 30 giây. Cả 59/59 request trả 200, tỷ lệ lỗi 0%, p95 57,1 ms. Đặt `VUS=2`, `DURATION=30s`, `WORKLOAD_PATH=/audit-entries`, `EXPECTED_STATUSES=200` và token fixture để tái lập. Kết quả local ở `.data/tv6-k6-audit-baseline-2026-12-03.json`. Lượt này đo đường đọc khi stack đang chạy đầy đủ. Bảng kết quả F4 lúc execution dừng cần lượt đo theo lịch nhóm.

## Chạy thử F4 trên luồng ký thật sau khi đồng bộ main (03/12)

Chạy hai lượt trên cùng project `tv6-signed-f4` với backend `2f1f0de`, audit `0ef3d76`, contract `2d72399`, signing `a271b7e` và execution `afe3001`. Mỗi lượt tạo một hợp đồng demo mới.

| Lượt | Hợp đồng | E2E | Tin chờ khi execution dừng | Mốc đã nhập | Hợp đồng mất | DLQ tăng | Phục hồi |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Đối chứng | `B010-2026-0001` | 10/10 | — | 4/4 | 0 | 0 | — |
| Dừng execution trước chữ ký cuối | `B010-2026-0002` | 10/10 | 2 | 4/4 | 0 | 1 | 9.810 ms |

Hợp đồng ở lượt dừng vẫn lên `ACTIVE`. Thời gian phục hồi tính từ lúc yêu cầu Compose khởi động lại execution đến lần đọc đầu tiên thấy đủ mốc. Audit ghi đúng một mục `IMPORT_SIGNED_CONTRACT` (`17c8d427-45b3-478f-9c98-3c662fa92bf5`). Tin lỗi `31c40a19-f2cc-4db0-ab39-7a107c4eae69` xuất hiện trong `execution.contracts.dlq` sau đúng ba lần xử lý.

Kết quả gốc lưu ở `.data/tv6-2026-12-03-main-baseline.json` và `.data/tv6-2026-12-03-main-outage.json`, kèm tệp `-e2e.json` tương ứng. Bộ Postman `TV6 — Audit` đạt 11/11 request và 20/20 phép kiểm. Kiểm tra thông báo tranh chấp trên hợp đồng đối chứng cũng đạt, với dữ liệu ở `.data/tv6-2026-12-03-main-notifications.json`. Lượt đo F4 chính thức vẫn theo lịch sau 04/12.

Chạy lại ngày 03/12 sau khi cập nhật backend `df691da` và identity `b8e16be`, dùng cùng project Compose và hai hợp đồng mới:

| Lượt | Hợp đồng | E2E | Tin chờ khi execution dừng | Mốc đã nhập | Hợp đồng mất | DLQ tăng | Phục hồi |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Đối chứng | `B010-2026-0003` | 10/10 | — | 4/4 | 0 | 0 | — |
| Dừng execution trước chữ ký cuối | `B010-2026-0004` | 10/10 | 2 | 4/4 | 0 | 1 | 9.989 ms |

Audit ghi một mục nhập hợp đồng (`0461ec33-1e3d-41ce-968a-08d6752e7024`). Tin `3e17a417-57b7-467b-8225-2fc526a65c25` vào DLQ sau ba lần xử lý. Kết quả gốc ở `.data/tv6-2026-12-03-latest-baseline.json` và `.data/tv6-2026-12-03-latest-outage.json`.

## Đối chiếu ngoại lệ theo mốc với nhật ký tập trung (03/12)

Chạy execution `7141aee` và audit `b1ff96d` trên project Compose riêng. Đặt `EXECUTION_EXCEPTION_DEMO=true` cho container execution để nạp hợp đồng demo `TV4-EXCEPTION-DEMO`. Dùng một mốc demo chưa có quyết định. Lượt kiểm dùng mốc `TV4-EXCEPTION-DEMO:2` và chứng từ `BIEN-BAN-MAU-2`.

1. Chủ hợp đồng đọc `GET /milestones/{id}/exceptions` và đề xuất vô hiệu chứng từ. Hồ sơ xuất hiện với trạng thái `PROPOSED` và kiểm soát viên bên mua thấy việc `DECIDE_EXCEPTION`.
2. Nhà cung cấp thử đọc hồ sơ và chủ hợp đồng thử tự duyệt. Cả hai bị chặn HTTP 403 `PERMISSION_DENIED`.
3. Kiểm soát viên duyệt. Hồ sơ thành `APPROVED`, mốc về `WAITING_EVIDENCE`, và lịch sử giữ chứng từ gốc.
4. Kiểm toán viên tra `GET /audit-entries?source=execution` theo `requestId` của hai lần ghi. Mỗi lần có đúng một mục `RECORD_MILESTONE_EVENT`. `GET /audit/verify` báo hợp lệ cả 7 chuỗi.

| Thao tác | Request ID | ID mục audit |
| --- | --- | --- |
| Đề xuất | `77779d90-ffac-49a0-82a9-25bc40dc1dff` | `05158b08-36e6-4588-8bd2-679277dfa014` |
| Duyệt | `5c190098-ee4d-494c-b461-d1a7b6945414` | `62aa5fba-9f8a-40ab-b65d-711f48c9bc64` |

Gọi `GET /exceptions` qua gateway bằng tài khoản chủ hợp đồng trả HTTP 404. API theo mốc phục vụ luồng chi tiết. Màn hàng đợi Ngoại lệ của TV6 cần API danh sách tổng hợp từ execution. Kết quả local lưu ở `.data/tv6-exception-audit-check.json`.

## Kiểm tích hợp trên main mới nhất (04/12)

Chạy trên project Compose riêng `tv6-signed-f4` với backend `126a3d8`, execution `dd658ba`, decision `e8e01de`, payment `f2c0e9d` và audit `d84cc54`.

| Phép kiểm | Kết quả |
| --- | --- |
| Đối chứng F4 `signed-f4.mjs --baseline` | E2E 10/10. Hợp đồng `B010-2026-0005` lên `ACTIVE`. Execution nhận đủ 4 mốc, audit ghi đúng một mục nhập `5e8a70a7-8bd4-46b0-aba2-5fee6722e975`, mất 0 hợp đồng và DLQ tăng 0. |
| Hai mã băm của `decision.made` | `factsSha256` và `decisionSha256` trong phong bì v1 trên RabbitMQ khớp với phản hồi đánh giá ban đầu, phản hồi khi gửi lại cùng facts và kết quả đã lưu đọc theo ID. Gửi lại cùng facts vẫn chỉ có một phong bì cho evaluation `67fe51b5-b9bd-4355-9295-e9d90be17542`. |
| Decision → audit → CSV | Audit lưu đúng một mục `decision.made` và một mục `rule_set.published`. Chuỗi audit hợp lệ. CSV có hai mục truy vết mà không chứa hai mã băm thuộc payload của decision. `AUDITOR` tải được với HTTP 200. `SYSTEM_ADMIN` và `ADMIN_AUDITOR` nhận HTTP 403. |
| Thông báo tranh chấp | `dispute.opened` và `dispute.resolved` mỗi loại tạo đúng một thông báo cho từng thành viên trong ba thành viên. Quản trị viên cùng tổ chức ngoài hợp đồng nhận 0. Nhà cung cấp thử giải quyết bị chặn HTTP 403. |
| Postman `TV6 — Audit` | 14/14 request và 27/27 phép kiểm đạt, gồm tải CSV theo nguồn và hai ca lỗi về quyền hoặc bộ lọc. |

Phép kiểm decision tạo bộ luật demo `TV6_SMOKE_F7B1F03E` và dùng queue tạm chỉ lắng nghe `decision.made` trên stack thử. UUID phong bì là `ce16e241-3590-459d-9411-d34383ee58fd`. Decision vẫn gửi `recipientIds` rỗng cho facts này. Hai mã băm chứng minh dữ liệu trên RabbitMQ khớp với hồ sơ decision đã lưu. Neo độc lập của audit vẫn cần API chứng thực từ signing.

Kết quả gốc lưu ở `.data/tv6-2026-12-04-baseline.json`, `.data/tv6-dec04-decision-hash-proof.json` và `.data/tv6-dec04-dispute-notifications.json`. Lượt đối chứng ngày 04/12 dùng execution đang chạy. Lượt đo F4 có dừng execution vẫn theo lịch sau 04/12.

### Chạy lại F4 với bước xác nhận thiết bị (04/12)

Stack riêng `tv6-main-recheck` dùng backend `2e72534`, contract `1592e6b`, signing `264706a`, execution `dd658ba` và audit từ `6d3df6a`. Hai lượt đối chứng với timeout gateway mặc định 10 giây gặp HTTP 504 ở bước tạo PDF và mở phiên ký. Trong lượt đầu, log Signing ghi lần lượt 13.277 ms và 14.398 ms cho hai yêu cầu đó. Hai lượt dưới đây dùng `GATEWAY_TIMEOUT_MS=22000` trên gateway của stack thử.

| Lượt | Hợp đồng | E2E | Tin chờ khi Execution dừng | Mốc đã nhập | Hợp đồng mất | DLQ tăng | Phục hồi |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Đối chứng | `B010-2026-0003` | 10/10 | — | 4/4 | 0 | 0 | — |
| Dừng Execution trước bước ký cuối | `B010-2026-0005` | 10/10 | 2 | 4/4 | 0 | 1 | 9.926 ms |

Trong lượt dừng Execution, Audit ghi một mục nhập hợp đồng `86fd3a91-500d-4aa4-84de-33aaa614d695`. Tin lỗi chủ động gửi với UUID `b9207309-7f03-4cd0-b8d5-16b09b8769e0` vào DLQ sau ba lần xử lý. Log của lượt thử trước đó cho thấy `GET /contracts/{id}` có thể trả `SIGNING` ngay sau khi bước ký đã hoàn tất, trước khi Contract cập nhật `ACTIVE`. Công cụ F4 đọc lại trạng thái trong khoảng chờ ngắn và chỉ bật Execution sau khi thấy `ACTIVE` cùng đủ hai tin chờ. Kết quả local nằm ở `.data/tv6-main-device-baseline-local22s.json` và `.data/tv6-main-device-outage-poll.json`, kèm tệp `-e2e.json` tương ứng.

## Nghiệm thu F4 ngày 05/12

Hai lượt trên stack Docker `tv6-final` dùng cùng quy trình ký có xác nhận thiết bị.

| Lượt | Hợp đồng | E2E | Tin chờ lúc Execution dừng | Mốc nhận | Hợp đồng mất | DLQ tăng | Phục hồi |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Đối chứng | `B010-2026-0001` | 10/10 | — | 4/4 | 0 | 0 | — |
| Dừng Execution trước chữ ký cuối | `B010-2026-0002` | 10/10 | 2 | 4/4 | 0 | 1 | 15.275 ms |

Lượt gây lỗi ghi đúng một mục Audit khi Execution nhập hợp đồng. Tin
`8c346118-a134-4271-bd4c-c3e73f9dcb3e` vào DLQ sau ba lần xử lý. Kết quả gốc ở
`.data/tv6-2026-12-05-baseline.json` và `.data/tv6-2026-12-05-outage.json`.

Phép đo k6 sau phục hồi đọc `GET /audit-entries` với 2 người dùng ảo trong 30 giây.
Cả 56/56 yêu cầu trả HTTP 200, tỷ lệ lỗi 0%, p95 159,12 ms. Số liệu k6 nằm trong
`.data/tv6-2026-12-05-k6.json`. Bảng F4 ghi riêng thời gian phục hồi Execution.

## Checklist ghép Execution → Decision → Payment → Audit

Ca `audits decision hashes and payment outcomes without exporting payloads` trong `service/test/audit.test.mjs` dùng phong bì v1 giả lập cho `decision.made` có hai hash, `payment.settled` và `payment.failed`. Ca này kiểm mỗi UUID đi vào nhật ký đúng một lần dù nhận lại, giữ `requestId` và nguồn phát, áp dụng phạm vi tổ chức, gửi mỗi thông báo một lần theo `recipientIds` và giữ các trường payload ngoài CSV. Audit phân loại sự kiện theo nguồn phát và dùng `subject.id` để tra bản ghi.

Khi các adapter chốt nguồn facts đã ký và xác thực Execution gọi Decision, dùng một hợp đồng demo mới trên stack riêng:

1. Thử mốc thiếu facts đã ký. Đối chiếu Execution giữ `PENDING_EVALUATION`, trả `SIGNED_FACTS_UNAVAILABLE` và không tạo reservation hay lệnh chi.
2. Thử mốc đủ facts. Ghi lại `contractId`, `milestoneId`, `evaluationId` và `orderId` tương ứng. Lưu UUID và `requestId` của từng sự kiện. Decision cần cho phép đối chiếu `factsSha256` và `decisionSha256` của phong bì với hồ sơ đã lưu.
3. Với `decision.made`, đối chiếu `data.recipientIds` với các `snapshot.members[].userId` có `milestones` chứa sequence đang đánh giá. Ghi lại một tài khoản được phân công và một tài khoản cùng tổ chức ngoài danh sách, có thể dùng thành viên có phạm vi `milestones: null`. Khi Payment có đủ trigger, chạy một lượt `payment.settled` và một lượt `payment.failed`, rồi đối chiếu người nhận với danh sách đã lưu cùng từng lệnh chi.
4. Với từng UUID, gọi `GET /api/v1/notifications` bằng JWT của hai tài khoản. Tài khoản có ID trong `recipientIds` thấy đúng một bản ghi cho sự kiện; tài khoản ngoài danh sách thấy 0. Trên stack thử nghiệm, giao lại nguyên phong bì v1 với cùng UUID, rồi kiểm lại kết quả 1 và 0.
5. Kiểm toán viên tra từng UUID trong nhật ký, xác minh chuỗi và tải CSV. Kiểm soát viên tổ chức khác không thấy các bản ghi. CSV chứa thông tin truy vết mà không chứa hai mã băm của Decision hay các trường payload của Payment.

Kết quả kiểm bằng phong bì giả lập đối chiếu 1 thông báo cho người nhận và 0 cho người ngoài danh sách sau khi giao lại cả ba loại sự kiện. Lượt Docker ngày 04/12 ở mục trước dùng facts demo gửi trực tiếp đến Decision. Luồng đủ bốn service chờ nguồn facts đã ký, endpoint, xác thực giữa các service, metadata người nhận và trigger settlement/reconciliation từ TV4/TV5.

### Nghiệm thu Decision → Audit theo mốc được phân công

Dùng một stack thử có Identity, RabbitMQ và Audit. Chạy Decision từ nhánh
`feat/tv5-decision-recipient-notifications` trên cùng RabbitMQ với stack thử. Chỉ mở cổng Decision
trực tiếp trên localhost và đặt cùng `EXECUTION_DECISION_KEY` cho Decision và công cụ kiểm.
Decision có thể dùng kho bộ nhớ cho lượt này. Gateway vẫn phục vụ các đường đọc Audit và Identity.

```powershell
$env:TV6_GATEWAY_PORT = '13004'
$env:TV6_DECISION_PORT = '13006'
node service/experiments/decision-notifications.mjs
```

Thay `13006` bằng cổng localhost được công bố cho container Decision thử. Công cụ kiểm tra
`/health` để xác nhận cổng trỏ trực tiếp đến Decision trước khi gửi yêu cầu đánh giá.

Công cụ gửi facts mẫu tới endpoint nội bộ của Decision, kèm danh sách thành viên có một người mua
được phân công mốc, một người mua không có phạm vi mốc và một nhà cung cấp. Công cụ gửi lại cùng
facts với danh sách thành viên khác và đối chiếu cùng `evaluationId`, hai mã băm và một mục
`decision.made` theo `requestId`. Qua Audit, tài khoản được phân công phải nhận đúng một thông báo,
hai tài khoản còn lại nhận 0 và cả bảy chuỗi phải hợp lệ. Kết quả lưu tại
`.data/tv6-decision-notifications.json` hoặc đường dẫn truyền làm đối số.

Ngày 06/12, fixture HTTP xác nhận công cụ chấp nhận kết quả đúng người nhận và báo lỗi khi người
mua ngoài phạm vi nhận thêm thông báo. Bốn phép kiểm trực tiếp bộ chọn người nhận của Decision
`f49f0a0` đạt, gồm loại trùng, đối chiếu mốc, bỏ qua người ngoài phạm vi và từ chối dữ liệu
phân công sai kiểu.

`pnpm test` trên Audit đạt 90 bài nền, 11 bài của service và smoke HTTP. Bốn bài nền cần
RabbitMQ hoặc PostgreSQL được bỏ qua trong lượt chạy local này. Ba tệp test được chọn trên
nhánh Decision đạt 26 bài, bỏ qua 10 bài.

Lượt ngày 06/12 dùng API nội bộ thật của Decision `f49f0a0` với kho bộ nhớ. Hai lượt gửi cùng
facts trả cùng `evaluationId` và chỉ tạo một sự kiện outbox. Giao cùng phong bì hai lần qua
MemoryBus vào Audit ghi đúng một mục với UUID `c0eb28e6-91f1-4054-899d-d1cc0b6a42de`.
Người mua được phân công nhận 1 thông báo, người mua ngoài phạm vi và nhà cung cấp nhận 0.
Cả 7 chuỗi hợp lệ. CSV có mục truy vết và không chứa hai mã băm của Decision.
Kết quả local nằm tại `.data/tv6-2026-12-06-decision-memorybus.json`.

Sau khi PostgreSQL phục hồi ngày 06/12, lượt Docker trên stack `tv6-final` đạt qua RabbitMQ thật.
Decision thử chạy mã `f49f0a0` và trả cùng `evaluationId`
`ed4917c8-a987-435a-9fcd-fb3035668ba7` cùng hai mã băm khi gửi lại facts với danh sách người nhận
khác. Audit ghi đúng một mục cho UUID `bc65f568-203a-4ba8-a713-9586f3801fc3` và xác minh 7/7 chuỗi.
Kết quả người nhận lần lượt là 1, 0 và 0. Báo cáo local ở
`.data/tv6-2026-12-06-decision-rabbitmq.json`.

Ngày 06/12, lượt chạy trên dùng facts mẫu trong khi các thay đổi để đọc điều khoản đã ký và gửi
phạm vi thành viên từ Execution chưa được triển khai cùng nhau.

### Nghiệm thu hợp đồng ký thật → Execution → Decision → Audit (07/12)

Stack Docker riêng `tv6-final` dùng Contract `4eb0654`, Signing `bea219c`, Execution `412f4ba`,
Decision `653d8be` và Audit `a39b844`. Với Contract, Signing và Execution, bản biên dịch mới chạy
trên lớp runtime sẵn có vì dependency sản xuất không đổi và Docker bị kẹt khi sao chép lớp này.
Decision và Audit dùng image được build từ Dockerfile của repo.

1. Tạo queue tạm nghe `decision.made` trên exchange `scw.events`. Chạy `scripts/e2e.mjs` của repo
   cha qua gateway. Hợp đồng `B010-2026-0003` đạt 10/10 bước, lên `ACTIVE` và Execution nhập đủ bốn mốc.
2. Chờ Execution tự chấm mốc `B010-2026-0003:1`. Decision lưu kết quả `HOLD` với
   `evaluationId=7c57a503-6b9b-4ace-807a-b6e31976d265`. Phong bì v1 có UUID
   `51be4536-2c91-4207-a19a-32bf6767d735`, `requestId=e0d02f75-e4e0-4962-9ee9-06d7a206dd78`,
   actor `service:execution` và tổ chức bên mua `B010`. Hai hash trong phong bì khớp hồ sơ đã lưu.
3. Đối chiếu `recipientIds` với phân công trong gói hợp đồng. `owner@novaan.vn` và
   `controller@novaan.vn` nhận mỗi người một thông báo. `supplier@phuminh.vn` và
   `admin@novaan.vn` đều nhận 0. Giao lại nguyên phong bì vào `audit.all`. Sau khi broker ghi nhận
   Audit xử lý, số thông báo vẫn là 1, 1, 0, 0 và nhật ký có đúng một mục cho UUID đó.
4. Dùng kiểm toán viên kiểm 7/7 chuỗi và tải CSV theo nguồn `audit`. CSV có mục truy vết của
   sự kiện và không chứa hai hash của payload. Thử `approval-preview` trên mốc
   `B010-2026-0001:1` đã ký trước thay đổi, nhận HTTP 409 `SIGNED_FACTS_UNAVAILABLE`.

Bằng chứng local ở `.data/tv6-2026-12-07-signed-e2e.json` và
`.data/tv6-2026-12-07-decision-e2e.json`. Phần Payment vẫn chờ S4/settlement và sự kiện thật
`payment.settled`, `payment.failed`.
