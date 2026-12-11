# Huy Hanh VPS Control — Cloudflare Worker riêng

Miền: `https://vps.huyhanhmarketing.io.vn`. Worker: `huyhanh-vps`.

Đây là ứng dụng riêng; không đổi Worker marketing `huyhanhmarketing`, DNS của tên miền chính hay n8n/9Router/Hermes/OpenClaw đang chạy. Mã nguồn nằm trong thư mục `vps-worker` trên nhánh hạ tầng riêng. Không merge nhánh này vào main chỉ để cập nhật VPS Control.

## Thành phần

- Worker phục vụ giao diện, API quản trị và Telegram webhook.
- D1 lưu trạng thái, lịch sử 7 ngày, hàng việc và nhật ký 30 ngày.
- Mỗi VPS chạy agent Python qua systemd, chỉ kết nối outbound HTTPS; không mở port quản trị hay lưu SSH key tổng.
- Agent kiểm tra danh sách dịch vụ cục bộ ở mỗi lần thực thi. Mặc định không cho xem log/restart.
- Lệnh restart được chuẩn bị rồi xác nhận, hết hạn sau 120 giây. Database và agent cùng chống thực thi lặp. Nếu mất phản hồi sau khi nhận việc, hiển thị kết quả chưa rõ, không tự chạy lại.
- V1 hỗ trợ dịch vụ Docker/systemd hệ thống; chưa tích hợp PM2, user-systemd, bật/tắt VPS qua provider API hoặc thực thi shell tùy ý.

## Build và kiểm tra

Không có dependency runtime hoặc bundler bên ngoài. Cần Node 24 để chạy test SQLite cục bộ; agent cần Python 3 trên Linux systemd.

```bash
cd vps-worker
node build.mjs
node --check dist/worker.mjs
node --test tests/worker.test.mjs
python3 -m unittest discover -s tests -p 'test_*.py' -v
```

`dist/worker.mjs` là Worker ESM một file, chứa giao diện và bộ cài agent. Có thể deploy qua Dashboard hoặc Wrangler. Chỉ deploy đúng Worker `huyhanh-vps`. Build command là `node build.mjs`, deploy command là `node deploy.mjs`. Biến build riêng `D1_DATABASE_ID` giữ ID database ở Cloudflare; script tạo cấu hình runtime trong CI thay vì đưa ID vào repo công khai. `keep_vars: true` giữ các runtime vars đã cấu hình tại Dashboard qua những lần deploy sau. Không commit file `dist/wrangler.runtime.json`.

## Cloudflare

1. Tạo Worker riêng `huyhanh-vps`; dùng mã `dist/worker.mjs`.
2. Tạo database D1 riêng `huyhanh-vps-db`, bind vào Worker bằng tên **DB**. Ghi database ID thật vào cấu hình Wrangler nếu sau này chuyển sang CI; không dùng ID mẫu.
3. Gắn Custom Domain `vps.huyhanhmarketing.io.vn` vào Worker mới. Không dùng route wildcard của tên miền chính.
4. Thiết lập Cron Trigger `* * * * *` cho Worker này để kiểm tra mất kết nối/cảnh báo và gửi thông báo chờ. Thay đổi Cron có thể cần vài phút để có hiệu lực.
5. Thêm runtime vars: `APP_ORIGIN=https://vps.huyhanhmarketing.io.vn`, `OWNER_EMAIL` là email quản trị đã xác minh; `ACCESS_TEAM_DOMAIN` và `ACCESS_AUD` lấy từ Access bên dưới.

Schema được tạo bằng các câu `CREATE TABLE IF NOT EXISTS` và bốn máy được thêm ở lần truy cập quản trị đã xác thực đầu tiên hoặc khi Cron chạy. Chưa cài agent thì trạng thái là “Chưa kết nối”, không giả số liệu.

## Xác thực Cloudflare Access

Tạo Self-hosted Access application cho **đúng hostname** `vps.huyhanhmarketing.io.vn`, **path `/api/*`**, chỉ Allow email chủ tài khoản đã xác minh. Dùng email OTP hoặc nhà cung cấp danh tính phù hợp. Không tạo policy Everyone/Bypass cho API quản trị.

`/agent/*` dùng khóa riêng từng VPS; `/telegram/webhook` dùng secret header của Telegram. Hai đường này không đi qua đăng nhập tương tác. Giao diện `/` là vỏ ứng dụng công khai, không có inventory/token/dữ liệu thật bên trong; mọi dữ liệu riêng và thao tác đều qua API được xác thực.

Đặt `ACCESS_TEAM_DOMAIN` bằng team domain thực tế dạng `TEN_TEAM.cloudflareaccess.com`, không có path; `ACCESS_AUD` bằng Application Audience của Access application này. Backend tự xác minh chữ ký RS256, issuer, audience, thời hạn và email; không tin header email đơn lẻ. Khi thiếu cấu hình, mọi API quản trị trả lỗi 503/401. Không thêm chế độ bỏ qua xác thực để thử giao diện.

Mở trang chủ, bấm “Đăng nhập quản trị”. Worker subdomain `workers.dev` cũng không vượt được kiểm tra JWT. Nếu không cần, có thể tắt workers.dev sau khi Custom Domain đã hoạt động.

## Telegram

1. Trong BotFather tạo **bot mới**, không dùng token Hermes/OpenClaw/n8n đang chạy.
2. Trong Worker Settings → Variables and Secrets thêm **Secret** tên `TELEGRAM_BOT_TOKEN`. Không lưu token trong GitHub hoặc trình duyệt phía người dùng.
3. Đăng nhập trang web → Kết nối → Kết nối webhook. Backend sẽ kiểm tra webhook hiện tại và từ chối ghi đè nếu bot đang nối hệ thống khác.
4. Mở đúng bot được trả về, nhắn `/start`.
5. Trên web tạo mã liên kết; nhắn `/link MA_LIEN_KET` trong chat riêng với bot. Mã dùng một lần, hết hạn sau 10 phút.
6. Sau khi liên kết, bot chỉ nhận lệnh quản trị từ đúng User ID và Chat ID đó.

```text
/status all
/status oracle
/services hermes
/logs hermes TEN_DICH_VU
/restart hermes TEN_DICH_VU
/web
/whoami
```

Bot phân biệt “đã xếp hàng”, “agent đã nhận” và “hoàn tất”. Restart phải bấm xác nhận đúng yêu cầu. Cảnh báo nền do Cron gửi khi máy mất kết nối hơn 2 phút, CPU/RAM trên 85% trong khoảng 5 phút hoặc disk trên 80%. Thời điểm gửi phụ thuộc lần Cron chạy, không phải thời gian thực tuyệt đối. Việc gửi thông báo có cơ chế thử lại; trong một số lỗi mạng có thể nhận thông báo trùng, nhưng không tự chạy lặp lệnh.

## Kết nối từng VPS

Danh sách ban đầu, cần xác minh hostname trước khi cài:

| Mã | Máy | Thông tin kết nối |
|---|---|---|
| oracle | Oracle Singapore | Lưu trong cấu hình riêng |
| openclaw | Jason OpenClaw | Lưu trong cấu hình riêng |
| hermes | Jason Hermes | Lưu trong cấu hình riêng |
| n8n | Jason n8n | Lưu trong cấu hình riêng |

Sau khi đăng nhập web, chọn “Cấp khóa agent” trên đúng máy. Khóa chỉ hiển thị một lần, chỉ lưu hash trong D1. Trên chính VPS đó:

```bash
hostname
cat /etc/os-release
uname -m
curl -fsS https://vps.huyhanhmarketing.io.vn/agent/install.py -o /tmp/jason-vps-install.py
sudo python3 /tmp/jason-vps-install.py
```

Installer hỏi mã máy, token ẩn và xác nhận INSTALL. Nó kiểm tra token và SHA256 của agent trước khi ghi file; không restart ứng dụng hiện có. Token không đi vào tham số shell/lịch sử câu lệnh. Nếu thư mục hoặc unit đã tồn tại, installer dừng để tránh ghi đè.

Kiểm tra:

```bash
sudo systemctl status jason-vps-agent --no-pager
sudo journalctl -u jason-vps-agent -n 20 --no-pager
```

Nếu thất lạc khóa, trên web có thể thu hồi khóa của đúng máy rồi cấp khóa mới. Với máy đã cài, sửa token trong `/etc/jason-vps-agent/config.json` bằng editor trong terminal và restart **riêng** `jason-vps-agent`; không chạy lại installer đè lên bản đang có. Khóa cũ bị vô hiệu không dừng được một lệnh mà agent đã bắt đầu trước đó.

## Cấp quyền dịch vụ

Trên từng VPS lấy đúng tên:

```bash
sudo docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
sudo systemctl list-units --type=service --all --no-pager
sudo cp -a /etc/jason-vps-agent/services.json /etc/jason-vps-agent/services.json.before-edit
sudo nano /etc/jason-vps-agent/services.json
```

Ví dụ **chỉ khi tên container thực tế là hermes-app**:

```json
{
  "hermes": {
    "type": "docker",
    "name": "hermes-app",
    "restart_allowed": false,
    "logs_allowed": false
  }
}
```

Đây là ví dụ, không phải tên dịch vụ đã xác minh trên hệ thống đại ca. Chỉ bật `restart_allowed: true` sau khi xác minh đúng dịch vụ và chọn thời điểm phù hợp. Với n8n production giữ false khi còn workflow đang chạy. Agent đọc lại file mỗi vòng; không cần restart ứng dụng.

`logs_allowed` mặc định false: log có thể chứa dữ liệu khách hàng/credentials. Bộ che token chỉ nhận diện một số mẫu, không bảo đảm che mọi thông tin. Khi bật, log tóm tắt đi qua Cloudflare D1 và, nếu yêu cầu qua bot, được gửi tới đúng chat quản trị. Chỉ cấp quyền sau khi xem loại log của dịch vụ.

## Dùng chung Oracle cho Claw và Hermes

Nếu máy đúng cấu hình 4 OCPU/24 GiB RAM đã dự kiến, có thể dành cho cả hai agent sử dụng model qua API. Cần kiểm tra tài nguyên thực tế bằng `nproc`, `free -h`, `df -h /`, `uname -m`. ARM64 cần image/binary tương thích cho từng phần phụ trợ; không mặc định mọi plugin/bộ trình duyệt đều có bản ARM.

Khuyến nghị triển khai sau: hai dịch vụ/user hoặc container riêng, volume/workspace/memory/bot token/cổng riêng, giới hạn CPU/RAM và số phiên trình duyệt. Đặt backup ở nơi độc lập. Cấu hình này không mặc định đủ để chạy LLM lớn cục bộ hay nhiều tác vụ browser song song. Không di chuyển/xóa hai VPS iNET hiện tại trước khi kiểm thử Oracle và phục hồi backup.

## Giới hạn và vận hành

- Chu kỳ agent mặc định 30 giây, lịch sử tài nguyên mỗi 5 phút. VPS tắt không nhận được lệnh; cần API nhà cung cấp cho thao tác bật/reset máy.
- Hiển thị “online” chỉ chứng minh agent còn kết nối; trạng thái container active/running không chứng minh workflow Pancake hoặc ứng dụng hoạt động đúng. Cần heartbeat/health check ứng dụng riêng nếu muốn giám sát nghiệp vụ.
- Mọi secret/token nhập trực tiếp trong Cloudflare hoặc terminal của VPS; không gửi vào repo công khai.
- Khi sửa source: build, chạy test, deploy đúng Worker mới. Nếu nối CI, production branch và root directory phải trỏ nhánh hạ tầng + `vps-worker`, không dùng workflow của Worker marketing.
- D1 không thay thế backup n8n/Hermes/OpenClaw. Sử dụng export/Time Travel của D1 đúng giới hạn gói và backup ứng dụng độc lập.
- Trước khi đưa vào vận hành, thử xác thực, CSRF, node offline, pairing Telegram và một dịch vụ test không ảnh hưởng production. Không thử restart n8n chỉ để nghiệm thu.

Tham khảo chính thức: [Cloudflare Workers](https://developers.cloudflare.com/workers/), [D1](https://developers.cloudflare.com/d1/), [Access JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/), [Telegram Bot API](https://core.telegram.org/bots/api).
