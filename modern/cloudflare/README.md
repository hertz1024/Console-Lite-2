# Console Lite Cloud — Cloudflare 边缘无服务器后端

面向模拟联合国“平时近零流量、大赛周末集中爆发”潮汐型负载的低成本边缘云端实现，基于 **Cloudflare Workers + Durable Objects（SQLite）+ R2**，与 `modern/server/`（Node.js + PostgreSQL 私有化版本）共享同一套前端、桌面客户端与领域业务规则。

## 核心架构特性

- **1 会议 = 1 独立 Durable Object（SQLite）**：每个委员会拥有隔离的单线程事务与存储，大型大会数十个会场同时电子记名表决互不竞争。
- **WebSocket Hibernation + 边缘自动心跳**：通过 `setWebSocketAutoResponse('ping', 'pong')` 在边缘零唤醒响应心跳，会场静默发言期间实例自动休眠，近零活跃时长计费。
- **R2 零出站流量费附件存储**：PDF、Markdown 与图片按版本键存于私有 R2 Bucket，经 Worker Cookie 鉴权后流式透传，多代表/投影拉取资料无出站流量费。
- **浏览器端旧版 `.tar` 归档解析**：避开 Worker 128 MB 内存上限，前端按需懒加载纯 JS 解析旧版 LevelDB `.tar`，结构化建会后逐份上传附件。
- **DO Alarm 自治数据生命周期**：默认未封存会议连续 **30 天**无操作自动清理，封存满 **14 天**自动清理（连同 R2 附件彻底销毁），前端界面同步明示保留期。

## 前置条件

1. 已注册 Cloudflare 账号并开启 R2（存储与零出站流量费）。Workers **Free Plan** 即可运行 SQLite Durable Objects（单实例上限 1 GB），如预计大型大赛高并发周末超出每日免费额度，可按需开启 Workers Paid 计划。
2. 本机已安装 Node.js 24+。

## 本地开发与端到端测试

```sh
# 1. 在 modern/ 构建云端前端静态资产
cd modern
npm ci
npm run build:cloud

# 2. 安装 Cloudflare 工具链（cf + Wrangler bundler）并生成类型/检查类型
cd cloudflare
npm ci
npm run check

# 3. 本地启动（cf dev --mode local 省略生产 domains/WEB_ORIGIN，本地模拟 Workers + SQLite Durable Objects + R2 + Static Assets）
npm run dev

# 4. 运行全链路端到端集成测试（含 WebSocket 广播、R2 上传/替换/下载、浏览器旧版 .tar 导入与 DO Alarm 自动回收）
npm test
```

## 生产部署配置

官方公共实例运行于 **`https://console.hertzmun.xyz`**（Worker `console-lite-cloud`，私有 R2 存储桶 `console-lite-files` / `APAC`，`WEB_ORIGIN=https://console.hertzmun.xyz`，已启用 Logs、5% Traces 与 Issues 可观测性以及公开 `POST` 边缘 WAF 限流规则）。本地开发请使用 `npm run dev`（显式 `--mode local`），不会锁定生产域名与 `WEB_ORIGIN`。更多部署与发布细节见 [部署与发布指南](../../docs/DEPLOYMENT.md)。

如需自行另建实例，步骤如下：

1. **创建私有 R2 存储桶**（只需执行一次）：

   ```sh
   cd modern/cloudflare
   cf auth login
   cf r2 buckets create --name console-lite-files
   ```

2. **（可选）自定义域名与保留期配置**：
   - 在 `cloudflare.config.ts` 中根据需要调整 `INACTIVE_RETENTION_DAYS`（默认 `30`）与 `ARCHIVED_RETENTION_DAYS`（默认 `14`）。
   - 如绑定自定义域名，可在 `cloudflare.config.ts` 的 `worker.triggers` 中增加 `triggers.fetch({ pattern: ..., zone: ... })` 或在 Cloudflare 控制台为 `console-lite-cloud` Worker 添加 Custom Domain，并在 `worker.env` 中设置 `WEB_ORIGIN: bindings.text("https://<你的域名>")`（HTTPS 站点会自动启用 `Secure` Cookie）。
   - 如希望发版构建的 `Console Lite Cloud` 桌面客户端默认预填此官方域名，在 GitHub 仓库 Settings → Variables 中配置 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN=https://<你的域名>`。
   - 若需查看实时日志或写入 Secret，可执行 `npx wrangler tail console-lite-cloud` 或 `npx wrangler secret put <NAME> --name console-lite-cloud`。

3. **构建前端并一键部署**：

   ```sh
   cd modern
   npm run build:cloud
   cd cloudflare
   npm run deploy
   ```

4. **Cloudflare WAF 边缘限流规则**（零代码防恶意建会/刷爆配额）：
   - **Free Plan**（当前官方域名 `hertzmun.xyz` 已启用）：`http_ratelimit` 额度为 1 条（10 秒窗口、Block 10 秒），已合并保护 `console.hertzmun.xyz` 上的公开 `POST` 入口（`/api/meetings`、`/api/meetings/import-structured`、`/api/invites/redeem`、`*/recover`），阈值 30 次/10 秒。
   - **Pro 及以上计划**（可按接口拆分更细粒度阈值）：
     - 对 `POST /api/meetings` 与 `POST /api/meetings/import-structured`：按 IP 限制每 10 分钟最多 20 次；
     - 对 `POST /api/meetings/*/recover`：按 IP 限制每 10 分钟最多 15 次；
     - 对 `POST /api/invites/redeem`：按 IP 限制每 10 分钟最多 60 次（如大型会场统一出口 NAT，可适当放宽兑换限流）。
