[Console Lite 2](../README.md) / 开发与验证　·　[部署会议服务](deployment.md)

# 桌面客户端开发与验证

在 Windows 或 macOS 上准备 Node.js 24 或更高版本及 npm。CI 使用 Node.js 24 和 PostgreSQL 16。两款客户端共用 `desktop/` 下的 Electron 工具链。从仓库根目录开始执行。

```sh
cd modern
npm ci
npm ci --prefix desktop
```

以下命令都在 `modern/` 中运行。每个终端都要先进入这个目录。

## 启动本地客户端

```sh
npm run build:desktop
npm run start:desktop
```

`build:desktop` 将本地界面、字体和放映所需的资源写入 `dist/desktop-renderer/`。修改 `local/` 或其引用的共享模块后，重新构建并启动。只执行 `npm run build` 不会生成这份桌面资源。

本地版无需数据库。可以打开[六席示例会议](examples/assembly.clmeeting)做一次回归检查。

- 在「计时器」投影并启动「自由磋商」。切换到「发言名单」后，投影窗口应继续倒计时。
- 在底栏「文件」中预览并投影《第 1 号决议草案》，确认附件能随会议打开。
- 按 [README 的演练步骤](../README.md#在本地版演练一场会议)封票、另存为新文件，重开后检查票数和附件。

## 启动 Cloud 客户端

`npm run dev` 会依次构建会议界面、启动 Electron。它只启动客户端，会议服务需[单独运行](#联调会议服务)。需要分步调试时，使用以下两条命令。

```sh
npm run build:cloud
npm run start:cloud-desktop
```

`build:cloud` 把 `web/src/` 中的会议界面和放映资源写入 `dist/cloud/`。修改代码后先退出客户端。界面有改动时重新运行 `npm run dev`，只改了启动器或主进程时执行 `npm run start:cloud-desktop` 即可。

### 客户端如何连接

1. [启动器](../modern/cloud-desktop/launcher.js)接受 HTTPS 根地址或完整邀请链接。本机回环地址可使用 HTTP。[主进程](../modern/cloud-desktop/main.mjs)直接请求 `/api/health`，超时为 5 秒。响应须为成功状态，JSON 中的 `status` 须为 `ok`，不接受重定向。
2. 连接成功后，主进程从 `dist/cloud/` 读取界面、字体和放映资源，把 `/api` 请求转发到所选服务。打包后同一目录位于 `app.asar` 内。修改会议界面需要更新客户端安装包。
3. 主窗口和独立投影窗口分别保留自己的授权。[预加载脚本](../modern/cloud-desktop/preload.cjs)只向主窗口提供记录与附件的保存功能。排查导出问题时，从 [RecordDownload.vue](../modern/web/src/RecordDownload.vue) 跟踪请求及系统保存对话框。

### 联调会议服务

客户端和会议服务分别启动。主席台与独立投影窗口使用各自的授权。调试投影时，用「设备与权限 → 创建投影邀请 → 打开会场投影」，在新窗口确认加入。

- **Node.js + PostgreSQL**　按[部署指南](deployment.md#nodejs--postgresql)建库、配置 `.env`、构建并迁移。用 `npm start` 启动服务，在另一终端启动 Cloud 客户端并连接 `http://127.0.0.1:3000/`。改动 `server/` 后重新执行 `npm run build:server` 并重启服务。更新表结构后在开发库运行 `npm run db:migrate`。
- **Cloudflare 本地模拟**　执行 `npm ci --prefix cloudflare` 和 `npm run dev --prefix cloudflare`。将终端显示的本机地址填入已构建的 Cloud 客户端。无需 PostgreSQL。

## 代码入口

| 需要改动 | 从这里读起 |
| --- | --- |
| 本地主席台、投影画面、会议状态 | [local/app.js](../modern/local/app.js) 处理交互，[local/model.js](../modern/local/model.js) 生成投影画面并读写会议状态 |
| 本地窗口、菜单与 `.clmeeting` 读写 | [desktop/main.mjs](../modern/desktop/main.mjs)、[desktop/documents.mjs](../modern/desktop/documents.mjs)、[会议归档](../modern/common/meeting-archive.mjs) |
| Cloud 启动器和独立投影窗口 | [cloud-desktop/main.mjs](../modern/cloud-desktop/main.mjs)、[连接表单](../modern/cloud-desktop/launcher.js) |
| Cloud 会议界面、设备权限、实时同步 | [App.vue](../modern/web/src/App.vue)、[api.ts](../modern/web/src/api.ts)、[realtime.ts](../modern/web/src/realtime.ts) |
| 会议命令及两种云端实现共用的规则 | [server/model.ts](../modern/server/model.ts)、[server/votes.ts](../modern/server/votes.ts) |
| Express 路由与 PostgreSQL 存储 | [server/app.ts](../modern/server/app.ts)、[server/meetings.ts](../modern/server/meetings.ts)、[schema.sql](../modern/server/schema.sql) |
| Worker 路由、每场会议的状态与附件 | [worker.ts](../modern/cloudflare/src/worker.ts)、[meeting-do.ts](../modern/cloudflare/src/meeting-do.ts) |
| 共享计票、记录导出及接口契约 | [common/voting.js](../modern/common/voting.js)、[common/records.js](../modern/common/records.js)、[云端契约测试](../modern/common/contract/cloud-api.contract.mjs) |

## 按改动选择验证

```sh
npm run lint
npm run check
npm run test:common
```

| 改动范围 | 准备 | 验证命令 |
| --- | --- | --- |
| 本地客户端的文件、窗口与投影 | 执行 `npm run build:desktop` | `npm run test:desktop` |
| 本地界面和布局基准 | 执行 `npm run build:local` 生成测试所需的界面资源 | `npm run test:local`、`npm run test:visual` |
| Cloud 启动器与内置界面 | [打包 Cloud](#构建发行包)，将 `CONSOLE_LITE_CLOUD_EXECUTABLE` 设为应用可执行文件的绝对路径 | `npm run test:cloud-launcher`，无需数据库 |
| Cloud 会议与多角色协作 | 安装桌面依赖，设置 `TEST_DATABASE_URL`，执行 `npm run build:cloud` | `npm run test:cloud` |
| PostgreSQL 后端 | 设置 `TEST_DATABASE_URL` | `npm test`，只测接口契约用 `npm run test:contract` |
| Cloudflare 后端与客户端联调 | 安装桌面依赖，执行 `npm ci --prefix cloudflare` 和 `npm run build:cloud` | `npm run check:cloudflare`、`npm run test:cloudflare` |

- **验证打包结果**　`test:desktop` 和 `test:cloud` 默认用 Electron 运行源码。要测试打包后的应用，将 `CONSOLE_LITE_DESKTOP_EXECUTABLE` 或 `CONSOLE_LITE_CLOUD_EXECUTABLE` 分别设为本地版或 Cloud 可执行文件的绝对路径。即使指定了可执行文件，`test:cloud` 也会检查 `dist/cloud/index.html` 是否存在。
- **检查 Cloud 界面是否随包分发**　[启动器测试](../modern/cloud-desktop/launcher-smoke.mjs)只提供健康检查接口。客户端应能显示「委员会」，并且不会向测试服务请求界面资源。要验证邀请、投影、投票和记录导出，再运行[多角色测试](../modern/web/smoke.mjs)。
- **单独建立测试库**　可在 `modern/.env` 设置 `TEST_DATABASE_URL`，指向如 `console_lite_test` 的专用数据库。测试会创建、迁移并删除独立 schema，数据库用户需要建 schema 的权限。未设置变量时，单独的契约测试会跳过，完整服务端测试会报错。
- **检查界面差异**　Playwright 测试可用 `npm exec -- playwright install chromium` 准备 Chromium。视觉测试失败时先看 `dist/visual-diffs/`。确认设计变更后再执行 `npm run test:visual:update`，该命令会写入基准图。
- **验证共享逻辑**　改了计票或导出时，同时运行本地版和 Cloud 测试。修改 Cloud 请求或响应时，分别验证 PostgreSQL 与 Cloudflare，两者共用一套接口契约。
- **发布前检查**　`npm run quality` 包含版本、静态检查和依赖审计。先安装两个子项目的依赖，检查输出中的跳过项，并单独运行上表中相关的功能测试。

## 构建发行包

在目标平台上安装桌面依赖。打包本地版前执行 `npm run build:desktop`，打包 Cloud 前执行 `npm run build:cloud`。每次更新界面后都要重新构建，再从下表选择一条打包命令。

| 客户端 | 仅生成 ZIP | 生成 ZIP 和安装包 |
| --- | --- | --- |
| 本地版 | `npm run package:desktop` | `npm run package:desktop:installer` |
| Cloud | `npm run package:cloud-desktop` | `npm run package:cloud-desktop:installer` |

本地版输出到 `dist/desktop/`，Cloud 输出到 `dist/cloud-desktop/`。

Windows 生成安装包需要 NSIS，可用 `MAKENSIS` 指向 `makensis.exe`。macOS 生成 DMG。

若要预置 Cloud 连接地址，在打包前设置 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN`，使用会议服务的 HTTPS 根地址，省略 `/api`、查询参数和邀请信息。源码启动时从环境变量读取，打包后从应用内的 `build-config.json` 读取。预设地址变更后需要重新打包，已安装的客户端也可在「会议 → 连接服务器…」中手动切换。

发布前以 `npm run verify:version` 核对主包、桌面端、Cloudflare 和锁文件。平台矩阵及验证步骤见 [CI 工作流](../.github/workflows/modern.yml)、[发布工作流](../.github/workflows/release.yml)和[产物清单](../modern/common/release-meta.mjs)。
