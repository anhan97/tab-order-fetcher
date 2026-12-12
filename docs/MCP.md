# MCP chỉ số store cho agent

Endpoint `POST /api/mcp` là một MCP server (Streamable HTTP, stateless, chỉ đọc). Agent (Claude Code, board agent…) nối vào đây để đọc P&L, KPI, sản phẩm, đơn hàng, campaign Facebook và chi phí của store. Số liệu trùng với Dashboard: cùng service `getDailyRange`, cùng cách tính KPI (`backend/src/lib/ecom-metrics.ts`, frontend import qua `@contract/ecom-metrics`).

## Tạo token

Menu người dùng (góc phải) → **API tokens (MCP)** → đặt tên, chọn store (không tick = mọi store mình mở được), chọn hạn → **Create token**. Token `mcp_…` chỉ hiện một lần; server chỉ lưu SHA-256.

- Token đọc đúng những gì chủ token được xem: store lấy từ quyền sở hữu / StoreMember của người đó. Bị gỡ quyền store thì token cũng mất quyền ngay.
- Không có quyền `fees.view`: phí cổng thanh toán bị ẩn, lợi nhuận báo trước phí (giống Dashboard).
- Không có quyền `facebook.view`: `get_ad_performance` từ chối; `get_pl` vẫn có tổng ad spend.
- Tài khoản bị PENDING / SUSPENDED: mọi token của người đó ngừng chạy.
- Revoke có hiệu lực ngay. Tối đa 20 token còn hạn mỗi người.

## Nối agent

Claude Code:

```bash
claude mcp add --transport http store-metrics https://<domain>/api/mcp \
  --header "Authorization: Bearer mcp_..."
```

File cấu hình MCP (`.mcp.json` hoặc `--mcp-config`):

```json
{
  "mcpServers": {
    "store-metrics": {
      "type": "http",
      "url": "https://<domain>/api/mcp",
      "headers": { "Authorization": "Bearer mcp_..." }
    }
  }
}
```

## Tool

| Tool | Dùng để |
|---|---|
| `list_stores` | Store token đọc được, mức truy cập, có thấy phí / campaign không |
| `get_pl` | P&L + KPI (MER, BE MER, CPA, AOV, profit %, COGS %, refund rate, ROAS Meta), bảng theo ngày / tuần / tháng |
| `compare_periods` | So 2 kỳ (kỳ liền trước, cùng ngày tuần trước / tháng trước / năm trước, hoặc tự chọn), thay đổi từng KPI |
| `get_product_performance` | Top sản phẩm / variant: units, doanh thu dòng, COGS, lãi gộp, margin, tỉ lệ đơn refund, units thiếu giá vốn |
| `get_order_stats` | Cơ cấu đơn: refund, trạng thái, tốc độ ship, quốc gia, cổng thanh toán, hãng ship, supplier, UTM + lỗi fulfillment đang mở |
| `list_orders` | Xem từng đơn (không có tên / email / SĐT / địa chỉ / mã tracking của khách), lọc theo lỗi, trạng thái, refund, quốc gia, sản phẩm, utm_campaign |
| `get_ad_performance` | Campaign Facebook đã map vào store: spend, CTR, CPC, CPM, purchase / ROAS theo Meta, cộng đơn và doanh thu thật của store theo `utm_campaign` |
| `get_costs` | Từng khoản chi trên doanh thu, operating cost theo nhóm, sản phẩm thiếu giá vốn, phí theo cổng thanh toán |

Khoảng ngày: `range` (`today`, `yesterday`, `last_7d`, `last_14d`, `last_30d`, `last_90d`, `this_week`, `last_week`, `mtd`, `last_month`, `ytd`) hoặc `from` / `to` dạng `YYYY-MM-DD`. Mặc định 7 ngày gần nhất.

Độ mới: hôm nay tính live (cache 5 phút), 3 ngày gần nhất tính lại mỗi lần gọi (Facebook còn cập nhật spend), ngày cũ hơn đọc snapshot.

## Biến môi trường (backend)

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `MCP_DEFAULT_TZ` | `America/Los_Angeles` | Timezone quyết định "hôm nay" khi agent không truyền `tz`. Mặc định giống Dashboard (`DEFAULT_TZ` gửi qua `X-Tz`) để hôm nay và 3 ngày gần nhất khớp. Ngày cũ hơn là snapshot do scheduler tính theo `PL_DEFAULT_TZ` (mặc định `Etc/GMT+6`). |
| `MCP_RATE_LIMIT_PER_MIN` | `120` | Số lần gọi tối đa mỗi phút cho một token |

## Kỹ thuật

- `backend/src/mcp/protocol.ts`: JSON-RPC (initialize, ping, tools/list, tools/call), không dùng SDK; GET / DELETE trả 405 (không có SSE, không có session).
- `backend/src/mcp/tools.ts`: định nghĩa tool, lời dặn cho agent (định nghĩa chỉ số).
- `backend/src/mcp/{pl,store-queries,range,context}.ts`: lấy số liệu, ẩn phí, phân quyền store.
- `backend/src/lib/api-token.ts`, `backend/src/routes/api-tokens.routes.ts`: tạo / liệt kê / revoke token (ghi AuditLog `api_token.create` / `api_token.revoke`).
- Test: `backend/tests/mcp-protocol.test.ts`, `backend/tests/mcp-metrics.test.ts`, `backend/tests/mcp.integration.test.ts` (cần `TEST_DATABASE_URL`), `src/components/ApiTokensDialog.test.tsx`.
