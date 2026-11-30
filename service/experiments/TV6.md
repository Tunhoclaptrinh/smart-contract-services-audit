# Audit và hàng đợi | TV6

## Bằng chứng có thể chạy độc lập

- `pnpm test` trong repo audit chạy fixture identity và audit với hai kho file riêng và
  `MemoryBus` của chassis. Ca kiểm dùng relay thật của identity, hai dạng trùng, chuỗi bị sửa,
  một mục lỗi được thử ba lần, thông báo chỉ hiện cho người nhận.
- `pnpm test` trong frontend chạy các màn audit với MSW. Bộ Postman riêng ở
  `btl-backend/postman/audit.postman_collection.json` có kiểm tra cả đường thành công lẫn lỗi quyền.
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

1. Với stack dev và hợp đồng thử đã chuẩn bị, chốt danh sách ID hợp đồng dự kiến kích hoạt.
2. Đo baseline với execution hoạt động. Trong lần gây lỗi, dừng execution ngay trước khi hợp đồng
   fixture ký xong và thêm một message có dữ liệu sai vào hàng đợi test theo quy trình của nhóm.
3. Bật lại execution, đợi hàng đợi xử lý, đối chiếu danh sách đầu vào với hợp đồng thực sự nhập
   vào execution. UUID trùng được tính một lần. Xác minh message lỗi vào DLQ và mục tốt sau nó
   vẫn được xử lý. Lưu ID tương quan thay cho payload nhạy cảm.
4. So sánh baseline và lần gây lỗi với cùng tải, dataset và thời gian chờ. Ghi số mẫu, p95 và số
   thiếu dựa trên kết quả thực tế.

| Lần | Hợp đồng dự kiến | Hợp đồng đã vào execution | Số thiếu | Lỗi vào DLQ | p95 |
| --- | --- | --- | --- | --- | --- |
| Baseline | | | | | |
| F4 | | | | | |

Smoke k6 local trên `GET /audit-entries` với hai VU trong năm giây đạt 10/10 request,
tỷ lệ lỗi 0% và p95 25,35 ms. Lượt này kiểm tra script tải và API trên fixture. Số liệu
F4 với execution tắt rồi bật lại được ghi ở bảng sau khi chạy stack.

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

### MS 2.4, 4.1 và 4.3

Trang nhật ký gọi audit đồng bộ qua gateway để lấy kết quả phân trang theo quyền. Service nguồn
ghi mục nhật ký niêm phong cùng giao dịch chính. Relay xử lý riêng và chỉ tiến cursor sau khi
publish, nên lỗi audit không làm hỏng giao dịch nghiệp vụ. RabbitMQ giao ít nhất một lần. Khi phát
lại, consumer nhận dạng cùng UUID, còn bản sao dùng cặp nguồn và ID mục gốc để xử lý cả trường hợp
phong bì có UUID mới.

Audit tính lại SHA-256 trên mục gốc rồi kiểm số thứ tự, liên kết và đầu chuỗi đã neo. Neo Merkle nội bộ
hữu ích để đối chiếu bản sao. Chứng thực độc lập cần một kho khác để phát hiện khi cả bản sao lẫn neo
cùng bị chỉnh sửa. Kiểm soát viên chỉ đọc bản tóm tắt thuộc tổ chức. Tài khoản kiểm toán có thể kiểm
chuỗi toàn hệ thống. Thông báo chỉ trả về cho người nhận.

Handler lỗi được thử ba lần. Lỗi cuối cùng được ghi metadata và broker đưa message vào DLQ để các
mục sau tiếp tục. TV1 cần chốt thao tác xác nhận publish thành công vào đúng queue và xác nhận bỏ
mục DLQ cũ khi replay. Thử nghiệm F4 và bảng định lượng thuộc MS 5.4 và 6.2.

### Kết quả kiểm thử độc lập

- Backend chạy được với kho file. 5 ca TV6 và smoke HTTP đạt. Bộ chassis có 50 ca đạt và 3 ca
  PostgreSQL bỏ qua khi chưa có `DATABASE_URL`.
- Frontend build thành công, 79 test đạt, trong đó 25 test thuộc năm màn TV6. Độ phủ dòng theo cấu
  hình chung của frontend là 58,82%.

## Tích hợp Docker Compose (28/11)

- Gateway báo cả bảy upstream hoạt động. Health của audit xác nhận driver PostgreSQL và RabbitMQ
  có một consumer cho `audit.all`.
- Hai mục seed đầu của identity bị hụt ở lần chạy đầu vì publisher chạy trước khi hàng đợi audit
  được bind. Compose nay đợi RabbitMQ mở cổng và đợi audit healthy trước khi khởi động các service
  phát. Ở stack cách ly với volume mới, audit nhận đủ chuỗi seed `[1, 2]`.
- Stack chính nhận lại hai mục seed gốc đã niêm phong từ PostgreSQL qua RabbitMQ. Kiểm tra đăng nhập
  qua gateway tìm thấy bản sao đúng `requestId`, chuỗi identity hợp lệ và cả 9 ca HTTP audit đạt.
- Smoke k6 qua gateway Docker với 2 VU trong 5 giây đạt 10/10 request, tỷ lệ lỗi 0%, p95 39,57 ms.
  F4 vẫn cần luồng ký và kích hoạt hợp đồng thật của signing và execution.
