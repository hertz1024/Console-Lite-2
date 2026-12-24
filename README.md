<div align="center">
  <img src="images/icon_256x256.png" width="96" height="96" alt="Console Lite Logo" />
  <h1>Console Lite</h1>
  <p><strong>面向模拟联合国会议的极简主席台、会场投影与电子表决系统</strong></p>
  <p>
    <a href="https://github.com/hertz1024/Console-Lite/releases/tag/v2.0.0"><img alt="Release v2.0.0" src="https://img.shields.io/badge/release-v2.0.0-111827?style=flat-square" /></a>
    <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" /></a>
    <img alt="Node.js 24+" src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" />
    <img alt="Electron 45" src="https://img.shields.io/badge/electron-45.8-47848f?style=flat-square&logo=electron&logoColor=white" />
    <img alt="Vue 3" src="https://img.shields.io/badge/vue-3.5-42b883?style=flat-square&logo=vue.js&logoColor=white" />
    <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Web-64748b?style=flat-square" />
  </p>
  <p>
    <a href="#版本形态与下载">下载与在线体验</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#架构概览">架构概览</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#安全与质量保障">安全与质量</a> ·
    <a href="#文档索引">文档索引</a>
  </p>
</div>

---

Console Lite 延续经典模拟联合国主席台的极简白底设计语言、单页工作区与底部常驻状态栏，提供**云端联机协作（无账户）**、**本地独立桌面应用**与**免安装便携 HTML** 三种形态。界面与会场投影均随窗口可用宽高自适应缩放，兼顾笔记本控屏、竖屏终端与 1080p / 4K 大屏投影。

- **准备与播出分离**：主席可提前编辑名单、准备下一份资料或新一轮表决；仅在明确发布后切换现场投影画面。已发布的计时器、发言名单与资料随现场操作实时同步。
- **零注册门槛**：云端版无需邮箱、手机号或账号体系，创建委员会即获管理权，并通过一次性链接／二维码向协作者、代表席位与投影端独立授权。
- **双云端后端可选**：既提供基于 **Cloudflare Workers + SQLite Durable Objects + R2** 的低成本弹性边缘方案，也保留 **Node.js 24 + PostgreSQL 16** 供高校与组委会私有化部署。

## 版本形态与下载

前往 [**Releases**](https://github.com/hertz1024/Console-Lite/releases/latest) 获取 Windows x64、macOS Apple Silicon 与 macOS Intel 发行包及 `SHA256SUMS.txt` 校验清单；云端版也可直接通过浏览器访问官方实例。

| 形态 | 交付物 | 适用场景 | 入口 / 说明 |
| --- | --- | --- | --- |
| **Console Lite Cloud**<br>云端联机版 | 独立桌面客户端（`.exe` / `.dmg` / `.zip`）+ Web 端 | 主席团多设备协作、代表席位电子记名表决、大会场实时联动 | [在线体验](https://console.hertzmun.xyz) · [无账户架构](docs/CLOUD-ACCOUNTLESS.md) |
| **Console Lite**<br>本地桌面版 | Windows / macOS 桌面应用（`.exe` 安装包支持 `.clmeeting` 关联 / `.dmg` / `.zip`） | 单机线下主持、无网络环境演示、完整保存会议文件与附件、扩展屏独立投影 | [本地形态说明](docs/LOCAL-PRESENTATION.md) |
| **便携离线版** | 单文件 `Console-Lite-Local.html` | 无需安装、双击浏览器即用的临时会议演示（支持离线 PDF / Markdown / 图片放映） | [Releases 下载](https://github.com/hertz1024/Console-Lite/releases/latest) |

> **首次打开提示**：当前开源发布产物暂未接入商业代码签名与 Apple 公证。Windows 如出现 SmartScreen 提示，点击「更多信息 → 仍要运行」；macOS 将应用拖入「应用程序」后，如遇 Gatekeeper 拦截，可在「系统设置 → 隐私与安全性」点击「仍要打开」，或执行 `xattr -dr com.apple.quarantine "/Applications/Console Lite.app"`（云端版替换为 `Console Lite Cloud.app`）。

## 核心特性

### 席位、点名与入场授权
- **四态出席模型**：支持「未点名 / 出席 / 出席并投票 / 缺席」，底栏实时计算出席数与各类表决门槛；批量编辑支持按拼音排序。
- **稳定席位 ID（云端）**：行内改名实时同步至在线代表终端与进行中的表决，不撤销既有授权；已封票历史保留当时的席位名称。
- **离线二维码与 A4 入场单（云端）**：按出席席位或全部未入场席位批量生成逐席独立的一次性邀请，内置纯本地 SVG 二维码，并可导出零脚本、零外链的可打印 A4 网格入场单（EC-M 超长自动回退 EC-L）。

### 发言名单与计时器
- **多份具名发言名单**：支持名单搜索、**拼音 Trie 自动补全**（全拼 / 简拼，`Tab` 补全）、鼠标拖拽重排与点击行内改名。
- **个人与全组双时钟互锁**：「下一位并计时」原子完成交接并立即启动；任一时钟归零同时停止，中途暂停不消耗全组预算，换人仅重置个人时间。
- **多独立计时器**：支持并行维护多个具名计时器、搜索过滤、暂停后修改时长与到时提醒；时钟显示统一规范——小于 1 小时为 `MM:SS`，达到或超过 1 小时为 `HH:MM:SS`（如 `02:00:00`），本地全组时长输入同时兼容 `120:00` 与 `02:00:00`。

### 表决系统
- **电子记名表决（云端）**：参照联合国大会实时表决流程，代表在各自席位终端提交赞成、反对或弃权，封票前可改投；大屏实时刷新逐席票态与汇总，封票后原子锁定结果。
- **逐席唱票（双端）**：支持快捷键录入（本地：`1` 赞成 / `2` 反对 / `3` 弃权 / `0` 暂过）、暂过补录、直接改票与按票态分组排序（未投 → 赞成 → 反对 → 弃权）。
- **标准计票口径**：支持「仅计票」「出席并投票者过半数 / 三分之二」「按出席席位过半数 / 三分之二」「指定赞成票数」（云端逐席唱票另提供「旧规则：不计弃权三分之二」）。按出席并投票者口径计算时，分母仅计赞成与反对；标记为「出席并投票」的席位禁止弃权。
- **多轮历史**：每轮保存开票名单与封票快照，可任选历史轮次发布上屏，准备下一轮时现场画面保持不变。

### 资料放映与会场投影
- **安全离线渲染**：支持 PDF（内置 PDF.js）、Markdown（`.md`，严格禁用原始 HTML 防 XSS）与图片（PNG / JPEG / GIF / WebP；本地版另支持 BMP）。
- **控屏同步与原地替换**：已发布资料支持跨窗口翻页、Markdown 滚屏同步、同类型原地覆盖替换（实时刷新投影）与原文件下载／另存；上传校验魔数与 PNG IHDR 结构，损坏或截断图片不会覆盖当前画面。
- **会场投影控制**：支持独立扩展屏全屏（`F11`）、定格、黑屏、预览与清除。云端版使用独立会话，重开窗口可恢复同一投影授权。

### 会后导出、备份与旧版迁移
- **会后记录导出**：双端均支持导出自包含严格 CSP 的离线 HTML 会议记录、带 UTF-8 BOM 与公式注入防护的整场逐席 CSV，以及已封票单轮 CSV；云端另提供不含密钥的 JSON 备份快照。
- **`.clmeeting` 单文件存档（本地桌面版）**：gzip 压缩流式写入单文件（上限 512 MiB），完整携带多轮表决与全部原始附件；后台自动恢复机制保障意外退出不丢进度。
- **旧版 LevelDB／`.tar` 无损迁移**：内置纯 JS 只读解析引擎，支持在本地桌面版菜单、云端入口页（浏览器端懒加载解析）或 CLI 将 2019 原版 Electron 导出的 `.tar` 归档／`storage` 目录转换为现代会议数据，绝不修改源数据。

### 本地版与云端版边界对照

| 维度 | Console Lite（本地桌面 / 便携 HTML） | Console Lite Cloud（云端联机） |
| --- | --- | --- |
| 席位上限 | 500 席 | 200 席 |
| 附件大小上限 | PDF / 图片 100 MB，Markdown 10 MB | PDF / 图片 20 MB，Markdown 2 MB（每场最多 40 份 / 总计 100 MB） |
| 表决方式 | 逐席唱票（快捷键 + 补录轮 / 重新表决） | 电子记名表决 + 逐席唱票 |
| 数据持久化 | `.clmeeting` 单文件 / JSON + 自动恢复 | Cloudflare DO SQLite + R2，或 PostgreSQL 16 + Large Objects |
| 数据保留期 | 本地用户自主管理 | 官方云端：未封存连续 30 天无操作 / 封存满 14 天自动清理 |

## 架构概览

```mermaid
flowchart TD
  subgraph Clients["客户端（统一极简主席台与自适应投影）"]
    Web["Web 浏览器端\n(Vue 3 + TypeScript + Vite 8)"]
    CloudDesktop["Console Lite Cloud\n(独立 Electron 桌面端)"]
    LocalDesktop["Console Lite\n(本地 Electron 桌面端)"]
    Portable["Console-Lite-Local.html\n(零安装单文件)"]
  end

  Common["共享领域与工具层 (modern/common/)\n时长 · 四态出席与计票 · 拼音 Trie · 安全 Markdown\nSVG 二维码 · 导出模板 · 文件签名 · LevelDB/TAR 导入"]

  subgraph Edge["Cloudflare 边缘后端（推荐主部署）"]
    Worker["Workers 入口与鉴权"]
    DO["SQLite Durable Objects\n(1 会议 = 1 实例 · WS Hibernation · Alarm)"]
    R2["私有 R2 存储桶\n(零出站流量费)"]
    Worker --> DO
    Worker --> R2
  end

  subgraph SelfHost["Node.js + PostgreSQL 后端（私有化部署）"]
    NodeAPI["Express 5 (编译纯 JS)\nHTTP + SSE"]
    PG["PostgreSQL 16\n(行锁事务 · LISTEN/NOTIFY · Large Objects)"]
    NodeAPI --> PG
  end

  Web --> Common
  CloudDesktop --> Common
  LocalDesktop --> Common
  Portable --> Common
  Web -->|HTTPS + WS / SSE| Worker
  Web -->|HTTPS + SSE| NodeAPI
  CloudDesktop -->|HTTPS + WS / SSE| Worker
  CloudDesktop -->|HTTPS + SSE| NodeAPI
```

## 快速开始

开发环境需要 **Node.js 24 LTS** 或以上版本。以下命令从仓库 `modern/` 目录开始执行：

### 1. 构建并运行本地桌面版

```sh
cd modern
npm ci
npm ci --prefix desktop
npm run build:desktop
npm run start:desktop
```

打包当前平台安装包：`npm run package:desktop:installer`（便携 `.zip`：`npm run package:desktop`）。

### 2. 构建便携离线 HTML

```sh
cd modern
npm run build:local
# 用 Chrome 或 Edge 打开 modern/dist/local/Console-Lite-Local.html
```

### 3. 部署 Cloudflare 边缘云端（推荐）

```sh
cd modern
npm ci
npm run build:cloud

cd cloudflare
npm ci
cf auth login
cf r2 buckets create --name console-lite-files
npm run deploy
```

本地开发启动 `npm run dev`（使用 `cf dev --mode local`，不锁定生产域名），详细步骤见 [modern/cloudflare/README.md](modern/cloudflare/README.md)。

### 4. 部署 Node.js + PostgreSQL 私有化云端

需要 PostgreSQL 16+。将 `modern/.env.example` 复制为 `modern/.env` 并配置 `DATABASE_URL`：

```sh
cd modern
npm ci
npm run build:server
npm run build:cloud
npm run db:migrate
npm start
```

另开终端启动独立云端桌面客户端：`npm ci --prefix desktop && npm run start:cloud-desktop`。完整环境变量、限流与清理选项见 [部署与发布指南](docs/DEPLOYMENT.md)。

### 5. 命令行导入旧版数据

```sh
cd modern
npm run import:legacy -- <旧版 clexport.tar 或 storage 目录> --out <输出目录>
```

## 安全与质量保障

- **严格内容安全策略（CSP）**：禁止内联危险脚本与未授权外链字体（`font-src 'self'`），Markdown 渲染严格禁用原始 HTML 与危险协议，导出的 HTML 会议记录与 A4 入场单均为零脚本自包含文档。
- **桌面安全加固**：渲染进程强制启用 `sandbox` 与 `contextIsolation`、关闭 `nodeIntegration`、隔离主席台与投影会话，并在发行打包期锁定 `@electron/fuses` 安全熔丝（`RunAsNode: false`、`EnableNodeOptionsEnvironmentVariable: false`、`EnableNodeCliInspectArguments: false`、`OnlyLoadAppFromAsar: true`）。
- **无账户权限边界**：`meetingId` 仅作定位符；秘密均以密码学随机数生成并仅存摘要；兑换使用 URL fragment 并即时清址，配合 `HttpOnly` + `SameSite=Strict` + `Secure` Cookie 与滑动窗口限流。
- **自动化验证链路**：内置双后端共享 API 契约测试（11 组用例防止 Cloudflare 与 PostgreSQL 行为漂移）、`fast-check` 模糊测试、`pixelmatch` 视觉快照回归、`oxlint`、`knip`、`actionlint`、`gitleaks`、`semgrep` 与 Electron 安全基线审计。

## 仓库结构

```text
Console-Lite/
├── modern/
│   ├── common/          # 跨端共享纯模块、API 契约测试与旧版 LevelDB/TAR 导入引擎
│   ├── web/             # 云端 Web 前端（Vue 3 + TypeScript + Vite 8）
│   ├── cloudflare/      # Cloudflare Workers + SQLite Durable Objects + R2 边缘后端
│   ├── server/          # Node.js 24 + Express 5 + PostgreSQL 16 私有化后端
│   ├── local/           # 本地会议演示核心逻辑、样式与便携 HTML 构建
│   ├── desktop/         # 本地 Electron 桌面壳、.clmeeting 存档与跨平台打包脚本
│   ├── cloud-desktop/   # 独立云端联机 Electron 桌面客户端
│   └── scripts/         # 版本校验、服务端编译、安全审计与发布辅助脚本
├── fonts/               # 共享字体资产（Roboto / Noto Sans CJK / Material Icons）
├── images/              # 应用图标资产
├── docs/                # 架构说明、本地形态说明与部署发布指南
├── .github/             # CI/CD 工作流、Release 流水线与 Dependabot 配置
├── .semgrep/            # 静态安全扫描规则
└── .gitleaks.toml       # 密钥泄漏扫描配置
```

## 文档索引

- [工程与命令参考](modern/README.md)
- [云端无账户架构](docs/CLOUD-ACCOUNTLESS.md)
- [本地桌面版与便携版](docs/LOCAL-PRESENTATION.md)
- [部署与发布指南](docs/DEPLOYMENT.md)
- [Cloudflare 边缘后端部署](modern/cloudflare/README.md)
- [贡献指南](CONTRIBUTING.md)

## 参与贡献

欢迎提交 Issue 与 Pull Request，参与前请阅读 [贡献指南](CONTRIBUTING.md)。

## 历史版本

2019 年原始 Electron 3 + Vue 2 版本源码归档于 [`legacy`](https://github.com/hertz1024/Console-Lite/tree/legacy) 分支，仅供历史参考与旧版数据迁移对照。

## 许可证

本仓库源代码基于 [MIT License](LICENSE) 开源（Copyright © 2016 Liu Xiaoyi）。`fonts/` 目录下的字体资产分别遵循 [Apache License 2.0](fonts/LICENSE_APACHE.txt) 与 [SIL Open Font License 1.1](fonts/LICENSE_OFL.txt)。
