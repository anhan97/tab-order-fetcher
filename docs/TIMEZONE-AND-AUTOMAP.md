# Timezone hệ thống và tự map campaign

## Một timezone cho cả hệ thống: America/Los_Angeles

Mọi ngày trong app là một ngày theo giờ Los Angeles (Pacific, UTC−8 mùa đông, UTC−7 mùa hè), tự đổi giờ mùa hè/đông theo từng ngày: P&L theo ngày, "hôm nay" trên Dashboard, job đồng bộ spend Facebook, MCP, export.

- Backend: `backend/src/lib/store-tz.ts` (`STORE_TZ`, đổi được bằng biến môi trường `STORE_TZ`). Một ngày chạy từ nửa đêm LA tới nửa đêm LA hôm sau; ngày đổi sang giờ mùa hè dài 23 giờ, ngày đổi về giờ mùa đông dài 25 giờ.
- Route P&L bỏ qua `X-Tz` / `?tz=` của trình duyệt: ngày tính theo timezone khác sẽ không khớp với snapshot đã lưu.
- Frontend: bỏ ô chọn timezone; góc trên hiện "Los Angeles time (PT)".
- Biến cũ `PL_DEFAULT_TZ` (từng là `Etc/GMT+6`) và `MCP_DEFAULT_TZ` không còn dùng.
- Tài khoản quảng cáo Facebook nên để cùng timezone, vì spend Facebook được tính theo ngày của tài khoản quảng cáo.

### Tính lại các ngày cũ

Snapshot cũ được tính theo mốc GMT−6. Khi backend khởi động (sau 90 giây), job `backend/src/jobs/pl-timezone-recompute.ts` tính lại mọi ngày có `DailyPLSnapshot.tz` khác `America/Los_Angeles`:

- Chỉ đọc database (đơn, giao dịch, chi phí); không gọi Shopify hay Facebook.
- Spend Facebook của ngày cũ giữ nguyên nếu database không còn số theo campaign của ngày đó (spend tính theo ngày của tài khoản quảng cáo, không đổi theo mốc ngày của store).
- Đơn trong khoảng giờ lệch giữa hai mốc (GMT−6 và giờ LA) chuyển sang ngày bên cạnh.
- Dừng giữa chừng thì lần khởi động sau làm tiếp. Tắt bằng `PL_TZ_RECOMPUTE_DISABLED=1`.

## Tự map campaign theo URL quảng cáo

`backend/src/services/campaign-automap.service.ts`, chạy mỗi 30 phút (`backend/src/jobs/campaign-automap-scheduler.ts`, lần đầu 2 phút sau khi khởi động) và khi bấm **Map now** ở tab Mapping.

1. Domain của store: domain myshopify + domain chính lấy từ Shopify `shop.json` (đọc lại tối đa 1 lần/ngày) + domain thêm tay ("Extra domains", vd domain cũ quảng cáo còn trỏ tới).
2. Tài khoản quảng cáo được xét: những tài khoản mà chủ store hoặc thành viên store mở được (FacebookAdAccountAccess và tài khoản trong đăng nhập Facebook của họ).
3. Với mỗi quảng cáo, lấy link đích: ảnh/video đơn, carousel, catalog, dynamic creative; quảng cáo dùng bài viết có sẵn thì đọc link nút CTA của bài viết.
4. Mọi link của campaign trỏ về domain của **một** store → map vào store đó (`source = auto_url`). Domain con cũng tính (shop.brand.com → brand.com).
5. Quảng cáo không có link → dùng `utm_campaign` trên đơn hàng 90 ngày qua (bằng ID campaign, hoặc đúng tên campaign khi tên đó không trùng campaign khác) → `auto_utm`.

Quy tắc:
- Map tay luôn thắng: auto-mapper không bao giờ sửa mapping `manual`.
- Gỡ một campaign khỏi store bằng tay → campaign đó vào danh sách bỏ qua (`CampaignAutoMapSkip`), không tự map lại. Map tay lại thì xoá khỏi danh sách.
- Chuyển tay một campaign đang auto sang store khác → thành `manual`.
- Link trỏ về 2 store → báo "need a decision", để người map tay.
- Link đổi sang store khác → mapping auto được chuyển; quảng cáo bị xoá hết thì mapping auto giữ nguyên.
- Map mới hay chuyển store xong: đồng bộ spend campaign rồi tính lại P&L 14 ngày gần nhất của store.

Tab Mapping: thẻ "Auto-map by ad URL" (lần chạy gần nhất, campaign mới map, campaign cần người quyết, domain từng store); cột store của campaign có nhãn `auto · URL` / `auto · UTM` (rê chuột để xem link đã khớp).

API (`/api/facebook`): `GET /campaign-mapping/auto`, `POST /campaign-mapping/auto` (chạy ngay cho store của mình), `PUT /campaign-mapping/store-domains` `{ storeId, extraDomains[] }`.

Biến môi trường: `CAMPAIGN_AUTOMAP_DISABLED=1` tắt, `CAMPAIGN_AUTOMAP_INTERVAL_MIN` (mặc định 30).
