# Console Lite

面向模拟联合国会议的现代化主席台与会场投影系统，延续原版 Console Lite 的极简白底设计语言、主席台工作流与会场视觉节奏。

> **分支说明**
> - `master`：当前维护的**现代新版**（Node.js 24+、Electron 45、Vue 3、TypeScript、Vite 8；Cloudflare Workers + SQLite Durable Objects + R2 边缘主部署与 Node.js + PostgreSQL 16 私有化双后端）。
> - `legacy`：2019 年原始 Electron 3 + Vue 2 旧版源码归档（提交 `13ef0b1`），仅供历史参考与迁移对照。

## 版本形态

全部新版源码位于 [`modern/`](modern/)，提供两种独立使用方式，并内置纯 JS 只读旧版 LevelDB／`.tar` 数据迁移工具：

| 版本 | 使用方式 | 适用场景 | 文档 |
| --- | --- | --- | --- |
| **云端联机（Console Lite Cloud）** | 独立桌面客户端 + Web 端连接云端服务，无账户建会、多角色授权、席位电子表决与实时会场投影 | 主席团多设备协作、代表席位电子投票、远程或大会场联动 | [云端无账户架构](docs/CLOUD-ACCOUNTLESS.md) |
| **本地桌面（Console Lite）** | Windows / macOS 独立桌面应用，支持 `.clmeeting` 单文件保存与独立扩展屏投影；另提供单文件便携 HTML | 单机线下主持、无网络环境演示与便携携带 | [本地会议桌面版](docs/LOCAL-PRESENTATION.md) |

## 快速开始

所有构建、运行、打包与旧版数据迁移命令均在 [`modern/`](modern/) 目录下执行，详细说明见 [modern/README.md](modern/README.md)：

```bash
cd modern
npm ci
npm run check
npm run test:common
npm run build
```

- **本地桌面版**：`npm ci --prefix desktop && npm run build:desktop && npm run start:desktop`（打包：`npm run package:desktop`）
- **本地便携 HTML**：`npm run build:local`，打开 `modern/dist/local/Console-Lite-Local.html`
- **云端服务端与客户端**：
  - **Cloudflare 边缘无服务器主部署**（推荐，按需弹性零休眠计费）：详见 [modern/cloudflare/README.md](modern/cloudflare/README.md)（Workers + SQLite Durable Objects + R2）。
  - **Node.js + PostgreSQL 私有化部署**（高校/组委会自托管）：配置 `modern/.env` 中的 `DATABASE_URL`，依次执行 `npm run build:server && npm run db:migrate && npm run build:cloud && npm start`；客户端运行 `npm run start:cloud-desktop`（打包：`npm run package:cloud-desktop`）。
- **旧版数据迁移**：支持在本地桌面版菜单、云端入口页或通过 `npm run import:legacy -- <旧版 clexport.tar 或 storage 目录> --out <输出目录>` 无损导入旧版 LevelDB／`.tar` 数据。

## 仓库目录

- `modern/`：现代新版全部源码（`common/`、`server/`、`cloudflare/`、`web/`、`local/`、`desktop/`、`cloud-desktop/`）
- `fonts/`、`images/`：共享字体与桌面应用图标资产（含 Apache 2.0 与 SIL OFL 1.1 许可证）
- `docs/`：现代化梳理、架构决策、产品延续基线与版本设计文档
- `.github/workflows/modern.yml`：跨平台（Ubuntu / Windows / macOS）自动化测试、双后端验证与打包工作流
- `.github/workflows/release.yml`：Tag 触发的跨平台安装包 / 便携包 / 校验和自动化发布流水线
- `.github/dependabot.yml`、`.semgrep/console-lite.yml`、`.gitleaks.toml`：依赖更新与静态安全/密钥扫描配置

## 文档索引

- [新版工程与运行说明](modern/README.md)
- [产品延续基线](docs/PRODUCT-CONTINUITY.md)
- [生产发布与边缘云端部署方案](docs/RELEASE-AND-EDGE-DEPLOYMENT.md)
- [代码审查与质量门禁规范](docs/CODE-REVIEW-GUIDE.md)
- [云端无账户架构](docs/CLOUD-ACCOUNTLESS.md)
- [本地会议桌面版](docs/LOCAL-PRESENTATION.md)
- [现代化梳理记录](docs/MODERNIZATION.md)
- [架构重选记录](docs/ARCHITECTURE-OPTIONS.md)

## License

All source code within this repository is released under the MIT License. See [LICENSE](LICENSE) for details.
