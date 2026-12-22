# 生产发布与边缘云端部署方案

本文档记录 Console Lite 下一阶段生产交付、低成本边缘云端架构与自动化发版的已确认设计方案。

> **当前状态**：阶段一（双端自动化发版、NSIS/DMG 封装与默认云端地址注入）与阶段二（Cloudflare 边缘后端、双协议协商与浏览器端旧版 `.tar` 导入）代码均已完成独立审查并合入 `master`；Cloudflare 工程已迁移至 `cf` CLI（`cloudflare.config.ts`）并已正式部署上线至 **`https://console.hertzmun.xyz`**（`console-lite-files` `APAC` R2 桶、SQLite Durable Objects、Logs/Traces/Issues 可观测性与边缘公开 `POST` WAF 限流规则已落地；GitHub 变量 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN` 已配置）。**`v2.0.0-rc.2` 本地发版与初步公网压测已完成**（Windows x64 5 项正式发行产物与 `SHA256SUMS.txt` 已产出并经熔丝/默认地址实测，3 委员会 ×（20 席位 + 主席 + 投影）= 66 条并发 `wss://` 压测零丢票通过且已清理）；待办：macOS `arm64`/`x64` 打包与实体机/投影仪实测、真实历史 `.tar` 样本验证、多网络下排查并发 R2 大文件下载吞吐，以及远端 CI 配额恢复后补跑。

## 核心决策总览

| 决策维度 | 已确认方案 | 核心理由 |
| --- | --- | --- |
| **云端主部署架构** | **Cloudflare Workers + Durable Objects（内置 SQLite）+ R2** | 贴合模联“平时近零流量、大赛周末集中爆发”的潮汐负载：1 会议 1 隔离实例、闲时休眠近零成本、大型大会天然水平分片、R2 附件下发零出站流量费 |
| **旧服务端去留** | **双后端共存** | Cloudflare 作为官方低成本主部署；保留现有 `modern/server`（Node.js 24 + Express 5 + PostgreSQL 16）供高校与组委会校内私有化部署，双端共享核心领域逻辑与 API 契约 |
| **实时推送通道** | **双协议协商** | Cloudflare 端使用 Durable Objects WebSocket Hibernation（会场静默期休眠不计活跃时长）；Node/PG 端保持既有 SSE + `LISTEN/NOTIFY` 零破坏；前端按服务端宣告自动选用，无 404 降级报错 |
| **成本防线与清理** | **DO Alarm 自动回收 + 配额封顶** | 未封存会议连续 **30 天**无操作自动清理，已封存会议保留 **14 天**供下载后清理（连同 R2 附件彻底销毁）；沿用单文件 20 MB、单会议 100 MB、40 份上限，界面明示保留期 |
| **客户端交付形态** | **ZIP + Windows NSIS + macOS DMG + 便携 HTML** | 保留现有 `@electron/packager` + `@electron/fuses` 安全熔丝流水线，追加轻量原生封装（Windows 免 UAC 安装与 `.clmeeting` 关联、macOS DMG 拖入安装），不做应用内静默自动更新 |
| **签名与公证** | **暂不做商业签名/公证（预留接口）** | Windows 不签名、macOS 维持 ad-hoc 签名；Release 自动附带首次打开系统拦截说明，并在打包与 CI 中预留证书 Secret 钩子以便日后接入 |
| **版本与连接体验** | **三端统一版本从 `v2.0.0-rc.1` 起步；默认地址可注入** | 统一 `modern`、本地桌面版、云端桌面版版本号并由 Tag 自动触发 GitHub Releases；`Console Lite Cloud` 支持打包期注入默认官方地址（未配置则留空），始终允许切换私服 |

---

## 一、边缘云端架构设计（Cloudflare Workers + Durable Objects + R2）

### 1.1 运行拓扑与存储划分

- **入口 Worker**：承载构建后的云端前端静态资源（Workers Static Assets）及 `/api/*` 路由，负责安全响应头（CSP、同源校验、基础边缘限流）和路由分发。
- **会议状态分片（1 会议 = 1 Durable Object）**：每个 `meetingId` 映射到独立的 Durable Object（启用 SQLite 存储后端），单实例内部串行执行该会议的全部命令事务、电子表决写票、席位权限校验与快照生成，消除跨会场锁竞争与单库连接池瓶颈。
- **附件对象存储（Cloudflare R2）**：会议 PDF、图片与 Markdown 原文按不可变随机键 `meetings/<meetingId>/files/<fileId>-v<version>-<blobId>` 存入私有 R2 Bucket（防并发原地替换覆写或误删），由 DO 私有表 `file_blobs` 维护映射。下载请求经 Worker 鉴权（校验 `HttpOnly` + `SameSite=Strict` + `Secure` Cookie）后流式返回，既不暴露公开外链，又享受 R2 零出站流量费。

### 1.2 双后端共享与目录边界

双后端共享同一套前端（`modern/web`）、同一款独立云端桌面端（`modern/cloud-desktop`）以及全部纯领域规则，避免逻辑分叉：

- **直接复用的纯 TypeScript / JS 领域模块**：`modern/server/model.ts`、`votes.ts`、`files.ts`、`records.ts`、`errors.ts`、`modern/common/markdown-bytes.js`。
- **现有私有化后端保留不动**：`modern/server/` 继续服务高校机房与自建 PostgreSQL 场景，维持全部现有测试与数据库迁移脚本。
- **新增边缘后端目录**：`modern/cloudflare/`，包含 `cloudflare.config.ts`（`wrangler.config.ts` 存放 Wrangler bundler 构建设置）、Worker 路由入口、Meeting Durable Object 实现（SQLite Schema、事务执行、WebSocket Hibernation、Alarm 自动清理）及 R2 适配层。

### 1.3 关键分布式边界处理

1. **无全局表的邀请令牌路由**：
   - 将一次性邀请令牌格式统一升级为 `<meetingId>.<secret>`（对前端仍为不透明字符串）。
   - `POST /api/invites/redeem` 收到令牌后，Worker 直接提取 `<meetingId>` 路由至对应 Durable Object 校验哈希与一次性消费，无需额外维护全局 KV/D1 映射表。
   - Node/PG 端同步兼容该令牌格式（数据库仍仅存 SHA-256 哈希，更新 `redeemInviteBody` 长度/格式校验即可平滑兼容）。
2. **双协议实时协商（WebSocket Hibernation / SSE）**：
   - 服务端在响应头（如 `X-Console-Realtime: ws` 或 `sse`）及能力字段中显式宣告实时传输方式，前端读取后直连对应通道，避免盲试产生控制台报错。
   - **Cloudflare 端**：使用 Durable Objects WebSocket Hibernation API（`state.acceptWebSocket` + `serializeAttachment` 持久化 `token`、`role`、`lastRevision`）。会议听取发言等静默时段实例自动休眠，几乎不产生 Duration 费用；一旦发生状态提交、电子表决或权限撤销，实例瞬间唤醒并按角色（`owner`/`editor`/`projector`/`voter`）过滤推送最新快照或 `revoked` 事件。
   - **Node/PG 端**：维持现有 SSE + PostgreSQL `LISTEN/NOTIFY` 实现不变。
3. **附件上传一致性与配额**：
   - 沿用 `modern/server/files.ts` 的魔数校验与上限约束（单文件 20 MB、Markdown 2 MB、单会议 100 MB、40 份文件）。
   - 上传先验权与校验内容，再写入 R2，随后在 Durable Object SQLite 中提交文件元数据；若元数据提交失败则补偿删除对应 R2 对象；替换或删除文件时同步清理旧 R2 对象。
4. **旧版 `.tar`（LevelDB）归档导入与 Worker 128 MB 内存限制**：
   - Cloudflare Worker 单实例内存上限为 128 MB，直接在边缘节点整包读入 100 MB 旧版 `.tar` 存在 OOM 风险。
   - 实施时将 `modern/common/legacy-import` 中无 `node:fs` 依赖的纯 `Uint8Array` 解析入口解耦，使浏览器端可直接本地解析旧版 `.tar` 中的会议结构与附件，再调用标准建会与逐文件上传 API 写入 Durable Object 与 R2；Node/PG 端继续保留现有直传导入端点。
5. **数据自动回收（DO Alarm）与防滥用**：
   - 每次会议有效写入或状态变更刷新 `lastActivityAt`，并将 DO Alarm 顺延至 `lastActivityAt + 30 天`。
   - 会议封存时将 DO Alarm 设定为 `archivedAt + 14 天`（若早于原 30 天期限则提前）。
   - Alarm 到期触发后，先分页列出并删除 `meetings/<meetingId>/` 下全部 R2 对象，确认清空后再执行 `storage.deleteAll()` 销毁 DO 实例存储。
   - 配合 Cloudflare 边缘 WAF / Rate Limiting 规则保护建会、兑换邀请与密钥恢复接口；云端界面（首页提示与封存弹窗）明确告知保留周期，引导会后及时导出 HTML 记录、CSV 票数和 JSON 备份。

---

## 二、双端桌面打包与 GitHub Releases 自动化设计

### 2.1 版本号统一与发版规则

- 将 `modern/package.json`、`modern/desktop/package.json`、`modern/cloud-desktop/package.json` 与 `modern/cloudflare/package.json`（及对应锁文件）统一为同一版本号。
- 首个现代版公开发布从 **`v2.0.0-rc.1`**（GitHub Pre-release）起步，覆盖现有旧版 `v1.0.6` 之上的主版本演进；经真实机器与首次发布链路验证后推进至 `v2.0.0` 正式版。
- 发布流水线在构建前强制断言 Git Tag（去除前缀 `v`）与四份 `package.json` 及三份锁文件中的 `version` 完全一致；Tag 包含 `-` 后缀（如 `-rc.1`）时自动将 Release 标记为 Pre-release。

### 2.2 打包流水线与安全加固

保留 `modern/desktop/package.mjs` 现有的 `@electron/packager` + Electron 官方校验和 + `@electron/fuses` 安全熔丝体系，将“测试构建”与“发版构建”清晰隔离：

1. **测试验证阶段**：先按现有方式构建并执行全量真机端到端验收（`test:desktop` 与 `test:cloud`），验证通过后再进入正式封装。
2. **正式发版封装阶段**：
   - 注入 `CONSOLE_LITE_DISABLE_INSPECT=1`，锁定全部安全熔丝（`RunAsNode: false`、`EnableNodeOptionsEnvironmentVariable: false`、`EnableNodeCliInspectArguments: false`、`OnlyLoadAppFromAsar: true`）。
   - **Windows (`win32-x64`)**：在 `windows-2025` runner 使用 NSIS (`makensis`) 编译仓库内维护的 `.nsi` 脚本，为本地版和云端版分别产出每用户免 UAC 安装程序（`.exe`，含开始菜单/桌面快捷方式与卸载器；本地版额外注册 `.clmeeting` 文件关联以便双击直开），同时保留便携 `.zip`。
   - **macOS (`darwin-arm64`、`darwin-x64`)**：延续现有 ad-hoc 签名与 `codesign --verify --deep --strict` 验证，通过原生 `hdiutil` 生成含 `.app` 与 `/Applications` 替身的压缩 `.dmg`，同时保留便携 `.zip`。
   - **便携单文件 HTML**：同步构建并发布 `Console-Lite-Local.html`。
   - **完整性校验**：汇总全部发布产物生成 `SHA256SUMS.txt` 一并附于 Release。

### 2.3 签名、公证与更新边界

- **无商业签名策略**：当前阶段 Windows 不做代码签名、macOS 保持 ad-hoc 签名；不在应用内实现静默自动更新。
- **安装说明自动随 Release 发布**：Release 正文模板包含 Windows SmartScreen（「更多信息 → 仍要运行」）及 macOS Gatekeeper（「系统设置 → 隐私与安全性 → 仍要打开」或终端移除隔离属性）的清晰操作步骤。
- **日后升级预留**：在打包脚本与 Release 工作流中为 Apple Developer ID 签名/公证（`APPLE_CERTIFICATE`、`APPLE_API_KEY` 等）与 Windows 代码签名预留条件分支，后续补齐证书即可启用，无需推翻打包链路。

### 2.4 `Console Lite Cloud` 默认服务器配置

- 打包 `Console Lite Cloud` 时支持读取环境变量 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN`（由 GitHub Actions Repository Variable 注入；未配置时留空）。
- 客户端首次启动且本地尚未保存过服务器地址时，自动预填该默认地址；用户可一键连接官方云端，也随时可在启动器或菜单切换至高校自建私服或直接粘贴会议邀请链接。

### 2.5 GitHub Releases 工作流（`.github/workflows/release.yml`）

- **触发方式**：推送 `v*.*.*` Tag（或手动 `workflow_dispatch` 演练）。
- **产物矩阵**：
  - `Console-Lite-<ver>-win32-x64-setup.exe` / `Console-Lite-<ver>-win32-x64.zip`
  - `Console-Lite-<ver>-darwin-arm64.dmg` / `Console-Lite-<ver>-darwin-arm64.zip`
  - `Console-Lite-<ver>-darwin-x64.dmg` / `Console-Lite-<ver>-darwin-x64.zip`
  - `Console-Lite-Cloud-<ver>-win32-x64-setup.exe` / `Console-Lite-Cloud-<ver>-win32-x64.zip`
  - `Console-Lite-Cloud-<ver>-darwin-arm64.dmg` / `Console-Lite-Cloud-<ver>-darwin-arm64.zip`
  - `Console-Lite-Cloud-<ver>-darwin-x64.dmg` / `Console-Lite-Cloud-<ver>-darwin-x64.zip`
  - `Console-Lite-Local.html`
  - `SHA256SUMS.txt`

---

## 三、推荐分阶段实施路线

1. **阶段一：双端自动化发版与 `v2.0.0-rc.1`**
   - 统一三端版本号为 `2.0.0-rc.1`，接入 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN` 构建期注入能力。
   - 在 `modern/desktop/` 增补 Windows NSIS（含 `.clmeeting` 关联）与 macOS DMG 封装脚本。
   - 新增 `.github/workflows/release.yml`（含版本一致性校验、生产熔丝加固、产物 SHA-256 与系统拦截指引模板）。
   - 复测并审查后推送 `master`、打 `v2.0.0-rc.1` 验证三平台自动化发布。
2. **阶段二：Cloudflare 边缘云端后端与 `v2.0.0-rc.2`**
   - 实现 `modern/cloudflare/`（Workers + Durable Objects SQLite + WebSocket Hibernation + R2 + 30d/14d Alarm 自动清理）。
   - 升级邀请令牌自包含 `<meetingId>` 路由与双协议实时协商（前端自动识别 `ws` / `sse`），补齐前端保留期提示与浏览器端旧版 `.tar` 解析链路。
   - 补齐本地 `cf dev` / Miniflare 端到端集成测试及双后端回归测试，发布 `v2.0.0-rc.2` 并接入官方域名部署验证。
3. **阶段三：公网实机演练与 `v2.0.0` 正式版**
   - 完成 Windows / macOS 双端安装包与 Cloudflare 公网大会场并发压测验收，收敛缺陷后正式发布 `v2.0.0`。
