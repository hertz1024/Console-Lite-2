# 部署与发布指南

本文档说明 Console Lite Cloud 的双后端生产部署方式，以及桌面客户端跨平台打包与 GitHub Releases 自动化发布机制。

## 一、Cloudflare 边缘后端部署（推荐）

Cloudflare Workers + SQLite Durable Objects + R2 架构适合平时流量极低、赛时集中爆发的模联大会场景：每场会议独占一个 SQLite Durable Object，静默发言期自动休眠，R2 附件下发零出站流量费。

### 1.1 创建资源与部署

需要 Node.js 24+ 与已开启 R2 的 Cloudflare 账号。以下命令在 `modern/` 与 `modern/cloudflare/` 中执行：

```sh
# 构建云端前端静态资产
cd modern
npm ci
npm run build:cloud

# 登录 Cloudflare 并创建私有 R2 存储桶（首次）
cd cloudflare
npm ci
cf auth login
cf r2 buckets create --name console-lite-files

# 类型检查与部署
npm run check
npm run deploy
```

详细配置见 [`modern/cloudflare/README.md`](../modern/cloudflare/README.md)。本地开发请使用 `npm run dev`（`cf dev --mode local`），不会锁定生产域名与 `WEB_ORIGIN`。

### 1.2 域名、保留期与边缘限流

- **自定义域名与源校验**：在 `modern/cloudflare/cloudflare.config.ts` 中配置 `worker.domains` 与 `WEB_ORIGIN`（HTTPS 自动启用 `Secure` Cookie）。云端服务端必须部署在独立根路径（`/`）下。
- **自动数据回收**：在 `cloudflare.config.ts` 的 `worker.env` 中调整 `INACTIVE_RETENTION_DAYS`（默认 `30`）与 `ARCHIVED_RETENTION_DAYS`（默认 `14`）。每次会议写入都会顺延 DO Alarm，到期后自动清空 R2 对象并销毁 DO 存储。
- **边缘 WAF 限流**：建议为公开 `POST` 入口（`/api/meetings`、`/api/meetings/import-structured`、`/api/invites/redeem`、`*/recover`）配置 Cloudflare `http_ratelimit` 规则。Free Plan 可合并为单条规则（例如 30 次 / 10 秒）；Pro 及以上计划可按接口拆分建会、恢复与兑换限流。
- **客户端默认地址**：在 GitHub 仓库 `Settings → Variables` 中设置 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN=https://<你的域名>` 后，自动化发版构建的 `Console Lite Cloud` 桌面端会在首次启动时自动预填该地址（用户仍可随时切换至自建私服）。

## 二、Node.js + PostgreSQL 私有化部署

适合高校或组委会在校内／自有服务器自托管，完整保留 SSE 实时推送与 PostgreSQL 事务持久化。

### 2.1 初始化与启动

需要 Node.js 24+ 与 PostgreSQL 16+。将 `modern/.env.example` 复制为 `modern/.env` 并配置 `DATABASE_URL` 后执行：

```sh
cd modern
npm ci
npm run build:server
npm run build:cloud
npm run db:migrate
npm start
```

生产入口均运行编译后的纯 JS（`dist/server/server/*.js`），不依赖 `tsx`。附件采用 PostgreSQL Large Object（`content_oid`）64 KiB 分块流式传输，并兼容旧 `bytea` 记录。

### 2.2 环境变量与运维

| 变量 | 说明 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 直连或会话池连接串（`LISTEN/NOTIFY` 需要会话级连接） |
| `HOST` / `PORT` | 监听地址与端口（默认 `3000`） |
| `WEB_ORIGIN` | 公开访问源（如 `https://console.example.edu`） |
| `SECURE_COOKIES` | 托管在 HTTPS 后设为 `true` |
| `TRUST_PROXY` | 位于反向代理后按需配置，确保限流读取真实客户端 IP |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_CREATE_MAX` / `RATE_LIMIT_RECOVER_MAX` / `RATE_LIMIT_REDEEM_MAX` | 滑动窗口限流参数（IPv6 自动按 `/64` 归并） |
| `SSE_LIMIT_PER_IP` / `SSE_LIMIT_PER_MEETING` / `SSE_LIMIT_TOTAL` | 并发实时连接上限（大型同出口 NAT 会场可按需调高） |
| `PG_POOL_MAX` / `STATIC_DIR` | 连接池上限与静态资源目录 |

定期清理可先执行 `npm run db:cleanup -- --dry-run` 预览，再按需传入 `--archived-days=N` 或 `--inactive-days=N` 执行清理。反向代理需及时转发 SSE 长连接（关闭响应缓冲）。

## 三、桌面端打包与自动化发布

### 3.1 版本号规则

`modern/package.json`、`modern/desktop/package.json`、`modern/cloud-desktop/package.json`、`modern/cloudflare/package.json` 及对应锁文件必须保持同一 SemVer 版本号，由 `npm run verify:version` 强制校验。推送 `v*.*.*` Tag 会自动触发 [`.github/workflows/release.yml`](../.github/workflows/release.yml)；含 `-` 后缀的预发布 Tag（如 `-beta.1`）会自动标记为 GitHub Pre-release。

### 3.2 产物矩阵

每次发布产出 14 项资产（13 项交付文件 + `SHA256SUMS.txt`）：

- **Console Lite（本地桌面版）**：Windows x64（`*-setup.exe` NSIS 免管理员安装包，自动注册 `.clmeeting` 关联 + 便携 `.zip`）、macOS Apple Silicon（`.dmg` + `.zip`）、macOS Intel（`.dmg` + `.zip`）
- **Console Lite Cloud（云端联机版）**：Windows x64（`*-setup.exe` + `.zip`）、macOS Apple Silicon（`.dmg` + `.zip`）、macOS Intel（`.dmg` + `.zip`）
- **便携单文件离线版**：`Console-Lite-Local.html`
- **校验清单**：`SHA256SUMS.txt`

### 3.3 安全熔丝与商业签名预留

正式发布构建启用 `CONSOLE_LITE_DISABLE_INSPECT=1`，在 `@electron/packager` 后锁定全部 `@electron/fuses` 安全熔丝（`RunAsNode: false`、`EnableNodeOptionsEnvironmentVariable: false`、`EnableNodeCliInspectArguments: false`、`OnlyLoadAppFromAsar: true`）。

`modern/desktop/package.mjs` 与 `.github/workflows/release.yml` 已预留商业签名与 Apple 公证钩子：

- **Windows**：配置 `WINDOWS_SIGN_PFX` 与 `WINDOWS_SIGN_PASSWORD` 启用代码签名。
- **macOS**：配置 `APPLE_SIGN_IDENTITY` 及 `APPLE_NOTARY_*` 启用 Developer ID 签名与公证（未配置时使用 ad-hoc 签名并由 Release 说明指引用户通过系统安全提示）。
