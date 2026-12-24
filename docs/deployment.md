[Console Lite 2](../README.md) / 部署与维护　·　[开发与验证](development.md)　·　[Cloud 协作](cloud.md)

# 部署与维护 Cloud 会议服务

本页供会议服务维护者使用。[本地客户端](local.md)无需部署服务。使用 [Console Lite 2 Cloud](cloud.md) 协作时，部署方需要为所有参会电脑提供同一个会议服务地址。

**产品官网和会议服务使用独立地址。** 官网域名留给产品介绍和下载。会议界面和放映资源随客户端分发，服务器只需提供会议接口和实时同步。下表使用示例域名 `meet.example.org`，部署时请换成实际的会议服务域名。

| 使用位置 | 示例 | 用途 |
| --- | --- | --- |
| Cloud 启动器、打包变量 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN` | `https://meet.example.org/` | 参会电脑连接的根地址。收到邀请的用户直接粘贴完整链接 |
| 服务端 `WEB_ORIGIN` | `https://meet.example.org` | 与客户端使用的协议、域名和端口一致 |
| 反向代理或监控的健康检查 | `https://meet.example.org/api/health` | 直接返回成功响应和 JSON，`status` 为 `ok` |

启动器的健康检查限时 5 秒，不接受重定向。**请用 `/api/health` 判断服务是否在线。** 两种后端对根路径 `/` 返回 `404 WEB_CLIENT_DISABLED`，这是预期行为。仅在本机调试时可使用 HTTP 回环地址。

选择下列一种后端。两种部署各自保存会议、授权和资料。更换服务地址前请安排数据交接。

| 方案 | 会议状态 | 附件 | 实时同步 | 清理方式 |
| --- | --- | --- | --- | --- |
| [Node.js + PostgreSQL](#nodejs--postgresql) | PostgreSQL | PostgreSQL 大对象 | SSE | 手动或定时运行清理命令 |
| [Cloudflare Workers](#cloudflare-workers) | 每场会议一个 Durable Object，使用 SQLite | R2 | WebSocket | Durable Object 闹钟 |

使用 Node.js 24 或更高版本。从仓库根目录安装依赖。

```sh
cd modern
npm ci
```

后续命令均在 `modern/` 中执行。若用源码联调，请在参会电脑上按[开发指南](development.md#启动-cloud-客户端)安装桌面依赖并启动 Cloud 客户端。

## Node.js + PostgreSQL

### 1. 准备数据库

为会议服务单独建库。CI 使用 PostgreSQL 16。数据库用户需能创建和更新表、函数、触发器，并读写大对象。若已有角色 `console_user`，可用具备相应权限的数据库管理员执行 `createdb -O console_user console_lite`。

将 [`.env.example`](../modern/.env.example) 复制为 `modern/.env`。已有配置请直接编辑，避免覆盖连接信息。把 `DATABASE_URL` 换成实际连接串，以下示例仅供本机调试。

```dotenv
DATABASE_URL=postgresql://console_user:replace_me@127.0.0.1:5432/console_lite
HOST=127.0.0.1
PORT=3000
SECURE_COOKIES=false
```

只在服务器环境变量或本机 `.env` 中保存真实凭据。测试使用另一个数据库和 `TEST_DATABASE_URL`。

### 2. 构建、迁移并启动

```sh
npm run build:server
npm run db:migrate
npm start
```

看到 `Meeting schema ready.` 表示迁移已完成。启动后，在同一台电脑的 Cloud 客户端中输入 `http://127.0.0.1:3000/` 并连接，应看到委员会入口。健康检查 `GET /api/health` 应返回 `{"status":"ok","realtime":"sse"}`。

### 3. 接入 HTTPS

假设由同机反向代理终止 TLS，并把请求转发到 `127.0.0.1:3000`。将下列值合并到配置中，替换示例域名，重启服务。

```dotenv
NODE_ENV=production
WEB_ORIGIN=https://meet.example.org
SECURE_COOKIES=true
TRUST_PROXY=loopback
```

- `WEB_ORIGIN` 填 Cloud 客户端连接的会议服务源，含协议和非默认端口。**特别检查模板里的 `SECURE_COOKIES=false`**，它会覆盖 HTTPS 自动判断。上线时改为 `true` 或移除该行以使用自动判断。
- `TRUST_PROXY` 应匹配实际经过的可信代理。只有所有请求都恰好经过一层可信代理时才考虑填 `1`。代理要正确传递客户端地址和协议，避免无条件信任全部转发头。
- 保持 `/api/meetings/:id/events` 长连接，关闭该路径的响应缓冲和缓存。服务每 15 秒发送一次心跳，代理读取超时应长于此间隔。上传请求体限制需容纳 20 MB 的单个文件。
- 服务通过 PostgreSQL `LISTEN` 接收变更通知。若使用连接池代理，请确保长连接可持续接收通知。

### 4. 估算会场容量

[Node.js 服务](../modern/server/app.ts)按来源地址限制请求和实时连接。例如，80 台代表电脑共用一个公网 IP 并同时通过邀请入场时，默认的每 IP 60 次邀请兑换和 50 条 SSE 连接都可能不足。彩排时请把主席台、投影端和重连也算进去。

| 环境变量 | 默认值 | 含义 |
| --- | ---: | --- |
| `RATE_LIMIT_WINDOW_MS` | 600000 | 滑动窗口，单位为毫秒 |
| `RATE_LIMIT_CREATE_MAX` / `RATE_LIMIT_RECOVER_MAX` / `RATE_LIMIT_REDEEM_MAX` | 20 / 15 / 60 | 窗口内每个来源创建、恢复、兑换邀请的次数 |
| `SSE_LIMIT_PER_IP` / `SSE_LIMIT_PER_MEETING` / `SSE_LIMIT_TOTAL` | 50 / 500 / 5000 | 每 IP、每场和当前进程的并发实时连接上限 |
| `PG_POOL_MAX` | 20 | 每进程数据库连接池上限，低于 10 的配置回退到默认值 |

这些参数只适用于 Node.js 方案。调整前先确认代理传递的来源地址准确，再按同一出口下的设备数量和服务容量配置。

### 5. 备份与清理

备份 PostgreSQL 时包含 **Large Objects**，否则附件可能只剩元数据。升级或清理前建议在独立环境试恢复，打开一份 PDF 检查内容。

```sh
npm run db:cleanup -- --dry-run
npm run db:cleanup -- --dry-run --archived-days=14 --inactive-days=30
```

两条命令都只统计。第一条按默认 7 天窗口检查过期或已用、已撤销的邀请，旧指令和已撤销授权。第二条额外统计封存超过 14 天或未封存且超过 30 天无操作的会议。

**去掉 `--dry-run` 会实际删除匹配的数据。** 未传 `--archived-days` 和 `--inactive-days` 时，清理命令不会删除整场会议。Node.js 服务不会自动执行该命令。需要周期性清理时，可在核对备份、阈值和统计后配置定时任务。可用参数见[清理脚本](../modern/server/cleanup.ts)。

## Cloudflare Workers

### 1. 本地演练

进入 `modern/`，安装 Cloudflare 依赖并启动模拟服务。若已在当前终端运行客户端，请另开终端。

```sh
npm ci --prefix cloudflare
npm run check:cloudflare
npm run dev --prefix cloudflare
```

将终端输出的回环地址粘贴到 Cloud 客户端的连接框。`GET /api/health` 应显示 `status` 为 `ok`、`realtime` 为 `ws`，并返回保留天数。开发命令使用 `local` 模式，不绑定生产域名。本地状态与线上环境分开。

### 2. 配置自己的资源

> **发布前检查域名绑定。** [项目生产配置](../modern/cloudflare/cloudflare.config.ts) 使用 `meet.consolelite.org`，同时保留 `consolelite.org/api/*` 和 `LEGACY_ORIGIN` 兼容已有邀请。自建服务时请删除兼容路由、旧域名与 `LEGACY_ORIGIN`，将 `domains` 和 `WEB_ORIGIN` 换成自己的会议地址。若发行包预置了连接地址，也要核对 [Cloud 客户端打包设置](development.md#构建发行包)。

在同一份配置中核对以下项目。

| 配置 | 部署前核对 |
| --- | --- |
| `domains`、`WEB_ORIGIN` | 将两项分别设为会议服务域名和对应的 HTTPS 源，例如 `meet.example.org` 和 `https://meet.example.org`。 |
| `worker.name`、`MEETINGS` | 若更名，同步修改绑定中的 `worker`。保留导出的 `MeetingDurableObject` 和 SQLite 存储配置。 |
| `FILES` | 确认目标账号可使用 R2，核对桶名和访问权限。默认桶名为 `console-lite-files`。 |
| `INACTIVE_RETENTION_DAYS`、`ARCHIVED_RETENTION_DAYS` | 默认分别为 30 天和 14 天。到期会清理会议和附件。调整后检查入口提示及健康接口。 |

### 3. 验证与发布

先在 `modern/` 下进行打包预演。该命令不会切换线上流量。

```sh
npm run deploy --prefix cloudflare -- --dry-run
```

检查输出中的 Worker 名称、Durable Object 和 R2 绑定。预演只验证打包，还需核对账号权限、会议服务域名和 `WEB_ORIGIN`。正式发布时使用已授权的目标账号，在 `modern/` 执行 `npm run deploy --prefix cloudflare`。这会更新线上服务。

## 上线验收与排错

若健康检查成功但客户端未显示委员会入口，先检查客户端的内置资源。源码启动时用 `npm run dev` 重新构建并启动。打包时先执行 `npm run build:cloud`，再[生成并验证发行包](development.md#构建发行包)。无需把 `dist/cloud/` 复制到服务器。

1. 在 Cloud 客户端中连接会议服务，检查 `/api/health` 的实时协议是否符合所选后端。Node.js 健康检查访问数据库，但不验证表结构。若健康检查正常而创建失败，请核对迁移记录。
2. 按 [Cloud 协作指南](cloud.md)创建测试委员会。用独立投影窗口或另一台电脑上的 Cloud 客户端接受投影邀请，发布计时器，确认大屏同步启停。若写入请求返回 403，核对 HTTPS、`WEB_ORIGIN` 和代理传递的源。
3. 在会场网络中让代表通过各自电脑上的 Cloud 客户端兑换邀请并投票。若返回 429，检查入场速度、共享 IP、连接上限及代理配置。若大屏长时间不更新，分别检查 SSE 缓冲或 WebSocket 升级。
4. 上传一份测试 PDF，发布后翻页。结束表决，下载 HTML、CSV、JSON 及资料原件，确认文件可打开，再结束演练。
