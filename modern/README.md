# Console Lite 工程与命令参考

本文档提供 Console Lite 各端（本地桌面版、便携单文件 HTML、独立云端客户端及双云端后端）的构建、配置、运行与测试说明。产品总览与快速下载请见仓库根目录 [README.md](../README.md)。

2019 年原始 Electron 3 + Vue 2 源码归档于 `legacy` 分支，仅供历史参考与旧版数据迁移对照。

需要 Node.js 24 LTS 或以上版本。以下命令均从 `modern/` 运行。

## 本地桌面版

```sh
npm ci
npm ci --prefix desktop
npm run build:desktop
npm run start:desktop
```

桌面版使用原版的底栏、名单样式和字体。点击页面右上角的投影图标发布当前页面，底栏投影图标开关窗口。用「投影 → 选择显示器」在扩展屏全屏，按 `F11` 可切换投影全屏。投影菜单也提供预览、定格、黑屏和清除。

- **会议文件与旧版迁移**　「文件」菜单可新建、打开、保存和另存为，并支持「导入旧版归档 (.tar)…」与「导入旧版数据目录…」（纯 JS 只读解析旧版 LevelDB `.db` 与 `.files`，绝不破坏源数据）。一个 `.clmeeting` 文件包含席位、点名、多份发言名单、多个计时器、表决和原始 PDF／Markdown／图片。打开后可从保存的 PDF 页继续准备，当前页面由主席确认后再投影。
- **会中保存**　写入带附件的会议文件时，主席台显示「正在保存会议」，可继续点名、计时和投影翻页。手动保存记录开始保存时的会议状态，随后发生的编辑进入自动恢复，也可再次保存进会议文件。
- **恢复**　编辑内容和附件会自动保存在应用数据目录，下次启动继续。可以打开便携 HTML 导出的 v1–v4 JSON，然后另存为会议文件；也可运行 `npm run import:legacy -- <clexport.tar 或 storage 目录> --out <输出目录>` 批量把旧版委员会转换为 `.clmeeting`。
- **现场操作**　点击席位名称完成点名，批量编辑支持按拼音排序。支持多个独立计时器与搜索过滤，归零后提示到时。发言名单支持多份具名名单、搜索过滤、拼音 Trie 自动补全（`Tab` 补全）、拖拽重排与点击行内改名，保留「下一位并计时」与双时钟互锁。逐席计票按 `1` 赞成、`2` 反对、`3` 弃权、`0` 暂过，并可切换按票态分组排序（未投→赞成→反对→弃权）。
- **资料放映**　支持 PDF、安全渲染的 Markdown (`.md`，禁用原始 HTML 防 XSS，支持控屏翻屏同步投影) 与图片（PNG／JPEG／GIF／WebP／BMP），支持同类型原地覆盖替换与原文件另存/下载。
- **表决历史**　可准备多项具名表决。每轮保存开票时的席位名单和封票结果。在「轮次」里选中记录，再点右上角投影按钮上屏。「补录上一轮」沿用上一轮席位和票态，「重新表决」按最新出席名单以空票开始。准备另一轮时，投影继续显示已发布的轮次。
- **计票口径与时长格式**　支持按出席席位或出席并投票者计算过半数、三分之二，也支持指定赞成票数和仅计票。按出席并投票者计算时，分母只计赞成和反对；标记为「出席并投票」的席位不得弃权。打开本地版 v1／v2 的会议时，有票的旧议题导入为一轮可继续计票的记录，保留原门槛。计时与发言时钟已与云端统一：小于 1 小时显示 `MM:SS`，达到或超过 1 小时显示 `HH:MM:SS`（如 `02:00:00`），全组时长输入同时兼容 `120:00` 与 `02:00:00`。
- **会后记录导出**　「文件」菜单支持导出自包含严格 CSP 的离线 HTML 会议记录（含四态出席、多份发言名单、已封票表决与资料清单）及整场逐席 CSV（带 UTF-8 BOM 与公式注入防护），投票页支持导出已封票单轮 CSV。

运行 `npm run package:desktop` 将当前平台的程序打包为便携 `.zip` 到 `dist/desktop/`；运行 `npm run package:desktop:installer`（或设置 `CONSOLE_LITE_BUILD_INSTALLER=1`）时，Windows 会额外使用 NSIS 生成免管理员安装包（`*-setup.exe`，自动注册 `.clmeeting` 双击关联），macOS 会额外使用 `hdiutil` 生成带 `/Applications` 快捷方式的 `.dmg`。GitHub Actions 为 Windows x64、Apple Silicon 和 Intel Mac 配置了测试与 Tag 触发的自动化 Release 流水线（[`.github/workflows/release.yml`](../.github/workflows/release.yml)）。未配置商业签名证书时 macOS 使用 ad-hoc 签名；`modern/desktop/package.mjs` 已预留 `APPLE_SIGN_IDENTITY`、`APPLE_NOTARY_*`、`WINDOWS_SIGN_PFX` 与 `WINDOWS_SIGN_PASSWORD` 签名与公证钩子。

## 便携 HTML

运行 `npm run build:local` 生成 `dist/local/Console-Lite-Local.html`。用 Chrome 或 Edge 打开。底栏、名单和投影与桌面版共用同一界面。用右上角「会议文件」导入导出 JSON，并可直接导出离线 HTML 会议记录与整场逐席 CSV；投票页支持导出已封票单轮 CSV。PDF、Markdown (`.md`) 和图片单独保留。

桌面版支持通过「文件」菜单与 CLI（`npm run import:legacy`）只读导入旧版 Electron 导出的 LevelDB／`.tar` 数据包；便携 HTML 与桌面版均支持离线放映 PDF、Markdown (`.md`) 与图片。

## 独立云端客户端与双云端后端

Windows 解压云端包后运行 `Console Lite Cloud.exe`。macOS 使用 `Console Lite Cloud.app`。两套应用使用不同的程序标识和数据目录。进入云端连接窗后填入服务器地址或会议邀请链接。**云端服务端必须部署在独立根域名或根路径（`/`）下**，客户端会拒绝非根路径连接地址与跨域重定向，以确保邀请链接与本地会话边界安全。

云端提供两套共用前端与领域规则的服务端实现（前端按 `/api/health` 自动协商实时通道与旧版导入模式）：

- **Cloudflare 边缘无服务器后端（[`cloudflare/`](cloudflare/README.md)）**：基于 Workers + SQLite Durable Objects + R2，1 会议 1 隔离实例、WebSocket Hibernation 休眠近零计费、R2 零出站流量费、30 天无操作 / 封存 14 天由 DO Alarm 自动清理，适合潮汐型模联大会与公开低成本托管。
- **Node.js + PostgreSQL 私有化后端（`server/`）**：采用 HTTP + SSE + PostgreSQL `LISTEN/NOTIFY`，适合高校或组委会在校内/自有服务器完全私有化部署。

使用私有化 PostgreSQL 数据库启动服务时，将 `.env.example` 复制为 `.env` 并填写 `DATABASE_URL`：

```sh
npm ci
npm run build:server
npm run build:cloud
npm run db:migrate
npm start
```

Node/PG 生产入口（`npm start`、`npm run db:migrate`、`npm run db:cleanup`）均运行 `npm run build:server` 编译输出的纯 JS（`dist/server/server/*.js`），生产运行不依赖 `tsx`。附件上传与下载已演进为 PostgreSQL Large Object（`content_oid`）64 KiB 分块流式传输（上传网络 I/O 不持有会议行锁，替换与删除由触发器 `meeting_files_lo_cleanup` 自动回收旧对象）；迁移与读取继续兼容既有 `bytea`（`content`）旧记录，原地替换旧记录时自动切换至 `content_oid` 并清空 `content`。

另开终端运行 `npm ci --prefix desktop` 和 `npm run start:cloud-desktop`。同机演练时填入 `http://127.0.0.1:3000`，会场多设备连接实际部署的 HTTPS 地址。运行 `npm run package:cloud-desktop` 会把当前平台的云端应用打包为便携 `.zip` 到 `dist/cloud-desktop/`，运行 `npm run package:cloud-desktop:installer`（或设置 `CONSOLE_LITE_BUILD_INSTALLER=1`）会额外生成安装包；设置 `CONSOLE_LITE_CLOUD_DEFAULT_ORIGIN=https://...` 可在打包期注入首次启动默认云端地址，同时始终允许用户在启动器切换到自建私服或一键切回默认云端地址。

当前云端支持委员会创建与旧版 `.tar` 归档直接导入、角色邀请、席位四态点名（未点名、出席、出席并投票、缺席，含拼音排序）与稳定席位改名、批量逐席独立入场（含离线二维码与可打印 A4 入场单）、多份具名发言名单与联动计时（含拼音 Trie 补全、拖拽重排与行内改名）、多独立计时器与搜索过滤、多轮表决（含按出席席位／出席并投票者口径与按票态分组视图）、PDF／Markdown／图片资料投影与原地覆盖替换和原文件下载、正式投影、重连、撤销、恢复、整场备份与永久删除。选择计时器、发言名单或资料上屏后，启停计时、推进发言、翻页、滚屏与原地替换会实时更新投影。更改计时名称或时长后需重新发布。断线时投影保留上次确认画面并标注连接中断，重新连接后同步服务器状态。

- **邀请管理**　「设备与权限」分开显示未使用邀请与已加入设备。可撤销未使用的链接，或换发新链接并同时使旧链接失效。确认加入后未收到响应时，留在原窗口再点「确认加入」。第一次兑换成功后的五分钟内，同一窗口可以凭原尝试恢复同一授权。管理权恢复会轮换密钥并撤销旧设备与未使用邀请。
- **管理权恢复**　如果恢复时未收到结果，保留当前窗口，连接恢复后点击「重试恢复」。服务端首次完成恢复后的五分钟内，同一次请求可取回已换发的凭据。随后保存新密钥，并重新邀请会场投影和协作设备。
- **席位与批量入场**　点击席位行可切换出席，同行可切换「出席并投票」、标记缺席或行内改名。每个席位使用稳定 ID，改名会实时同步在线终端和进行中的表决，不会撤销已加入设备或待用邀请，已封票历史保留原名。「设备与权限」支持按出席席位（同时包含「出席」与「出席并投票」）或全部未入场席位批量生成逐席独立的一次性邀请，并默认跳过已入场席位；单条邀请与批量列表均在本地离线生成纯 SVG 二维码（支持展开查看），并可点击「下载入场单」／「下载打印入场单 (HTML)」导出严格 CSP、零脚本零外链的 A4 网格打印单（EC-M 超长自动回退 EC-L）。在标题旁打开「编辑名单」，保存前可以检查将移除的席位。其他设备改动名单后，先载入最新名单再编辑保存。
- **多发言名单与联动计时**　支持创建多份具名发言名单与名称搜索，分别设置每位发言和全组时长（0 表示不限）。输入席位时提供拼音 Trie 自动补全（支持全拼/简拼、`Tab` 补全），支持鼠标拖拽重排与点击行内改名。个人与全组时钟精确互锁，任一到点同时停止。「下一位并计时」原子完成交接并立即启动。准备或计时其他名单时，正在投影的名单保持不变。
- **多独立计时器**　支持创建多个具名独立计时器、名称搜索过滤、暂停后修改时长与到时提醒；可任选一个发布到投影并实时同步启停与重置。
- **资料投影、原地替换与下载**　「文件」支持搜索过滤，支持上传 PDF、安全渲染的 Markdown (`.md`，单文件上限 2 MB，禁用原始 HTML 防 XSS，支持滚屏与翻屏同步) 与 PNG／JPEG／GIF／WebP 图片（PDF/图片单文件 20 MB，每场最多 40 个且总计 100 MB）。支持原地覆盖替换同类型文件（正在投影时自动递增版本并实时刷新投影）与原文件下载/另存。投影端仅能读取当前已发布的资料，未发布前预览和翻页不会打断现场画面。
- **会场投影**　在「设备与权限」创建投影邀请，再点击「打开会场投影」。独立窗口确认加入后可通过「会场 → 投影到显示器」全屏，或按 `F11` 切换。投影授权使用自己的会话。重开窗口可以继续使用同一授权。
- **电子记名表决**　先点名，从「设备与权限」为代表生成对应席位的邀请。每轮开票后代表按赞成、反对或弃权，可以在封票前改投；标记为「出席并投票」的席位禁止弃权（终端按钮禁用，服务端拒绝 `ABSTAIN_NOT_ALLOWED`）。已发布的会场画面实时更新逐席结果和总数。电子表决的新一轮从空白选票开始。
- **规则与历史**　支持仅计票、出席并投票者过半数／三分之二、按出席席位过半数／三分之二与指定赞成票数（逐席唱票另可选「旧规则：不计弃权三分之二」）。按出席并投票者口径计算时只有赞成、反对进入分母；保留「逐席唱票」及暂过补录，标记为「出席并投票」的席位同样不得弃权。每轮结束后可查原始逐席结果。选择「发布本轮」后，现场窗口同步该轮，准备下一轮时画面保持原样。

- **会后记录、备份与删除**　管理员打开顶部「会议记录」，可下载离线 HTML（含四态出席及出席并投票统计、多份发言名单、已结束表决与资料清单）、整场逐席 CSV，以及不含密钥的整场 JSON 备份快照。管理员和编辑也可以在投票页单独下载已结束的一轮 CSV。独立客户端通过系统保存窗口选择文件位置。管理员也可在同一页面永久删除本场会议及其全部授权和资料。
- **封存与重新开放**　结束所有进行中的表决后，管理员可以封存会议。封存暂停所有计时与发言名单时钟、撤销未使用的邀请，并将会议设为只读。已授权设备可继续查看，投影保留正式画面（含已发布资料）。管理员重新开放后，已授权设备可恢复操作，暂停的计时需要手动继续。

公开入口（建会、恢复、兑换）内置滑动窗口限流（IPv6 自动按 `/64` 归并），可通过环境变量 `TRUST_PROXY`、`RATE_LIMIT_WINDOW_MS`、`RATE_LIMIT_CREATE_MAX`、`RATE_LIMIT_RECOVER_MAX`、`RATE_LIMIT_REDEEM_MAX` 调整；多人同出口 NAT 会场可通过 `SSE_LIMIT_PER_IP`、`SSE_LIMIT_PER_MEETING`、`SSE_LIMIT_TOTAL` 调整实时连接上限；数据库连接池与静态资源目录支持 `PG_POOL_MAX` 与 `STATIC_DIR`。运维定期清理可执行 `npm run db:cleanup -- --dry-run` 预览，确认后去掉 `--dry-run`；如需按天清理已封存或长期不活动会议，可显式传入 `--archived-days=N` 或 `--inactive-days=N`。

入口页提供「导入旧版」选项，可直接上传原版 Electron 导出的 `.tar` / `.tar.gz` 归档，选择其中任一委员会一次性迁移席位、多计时器、多发言名单、历史表决与支持放映的资料并生成新委员会与恢复密钥。

需要前端热更新时，保留后端 `npm start`，另开终端执行 `npm run dev`。后端 `WEB_ORIGIN` 设为 `http://127.0.0.1:5173`；前端代理后端默认端口 3000，可用 `CONSOLE_API_URL` 修改。

托管时对外提供 HTTPS，设置 `WEB_ORIGIN` 为公开的网站源、`SECURE_COOKIES=true`。按平台配置 `HOST` 和 `PORT`，让代理及时转发 SSE 长连接。初始化和版本更新时先执行 `npm run build:server`，再执行 `npm run db:migrate`。同步使用 PostgreSQL 会话级通知，`DATABASE_URL` 应连接持久化数据库的直连地址或会话池地址。 [PostgreSQL LISTEN 文档](https://www.postgresql.org/docs/16/sql-listen.html)

## 本地版与云端版功能差异

本地版（桌面端与便携 HTML）与云端协作版已通过 `modern/common/` 共享出席状态（4 态：未点名、出席、出席并投票、缺席；出席并投票者不得弃权）、标准计票口径（仅计票、出席并投票者过半数／三分之二、按出席席位过半数／三分之二、指定赞成票数）、时钟显示格式（小于 1 小时 `MM:SS`，达到或超过 1 小时 `HH:MM:SS`，如 `02:00:00`；本地全组时长输入兼容 `120:00` 与 `02:00:00`）与会后 HTML／CSV 导出模板，但仍保留以下有意的产品边界差异：

- **席位上限与入场方式**：本地版支持最多 500 个席位（单机操作）；云端版支持最多 200 个席位，通过独立设备授权对应席位，并提供离线二维码与可打印 A4 入场单。
- **旧规则与轮次操作细节**：本地版旧规则为「出席席位减弃权后三分之二」（仅打开旧会议时保留），并提供显式的「补录上一轮」与「重新表决」按钮；云端逐席唱票新建表决时可选「旧规则：不计弃权三分之二」（`target = -1`），续开下一轮沿用上一轮已投结果，电子表决新一轮从空白选票开始。
- **附件大小上限**：本地版 PDF／图片单文件 100 MB、Markdown 10 MB（桌面版随 `.clmeeting` 打包）；云端版 PDF／图片单文件 20 MB、Markdown 2 MB，每场最多 40 个且总计 100 MB。

## 工程与打包说明

- **字体资源选型**：桌面本地版（`dist/desktop-renderer/`）打包内置完整 `NotoSansCJKsc` `.otf` 字体，以便离线单机环境下准确渲染用户自由输入的任意汉字与代表团名称，无法仅靠静态 UI 字符子集替代。
- **桌面打包与版本统一**：`modern/package.json`、`desktop/package.json`、`cloud-desktop/package.json` 与 `cloudflare/package.json`（及对应锁文件）必须保持统一版本号（由 `npm run verify:version` 校验）。云端客户端（`cloud-desktop/`）与本地桌面端（`desktop/`）共用 `desktop/package.json` 与 `desktop/package-lock.json` 锁定的 Electron 及打包工具链依赖，打包阶段统一启用 `@electron/fuses` 安全熔断选项（默认启用 `RunAsNode=false`、`EnableNodeOptionsEnvironmentVariable=false`、`OnlyLoadAppFromAsar=true`，测试打包保留 `EnableNodeCliInspectArguments` 以兼容 Playwright `_electron.launch()` 实机 E2E 验证；正式发行构建通过 `CONSOLE_LITE_DISABLE_INSPECT=1` 一并禁用 CLI 调试参数）。

## 验证

```sh
npm run check
npm run test:common
npm run build
```

`npm test` 运行真实 PostgreSQL 的 HTTP 与 SSE 集成测试，需要将 `TEST_DATABASE_URL` 指向独立测试库。云端构建后运行 `npm run test:cloud`，验收邀请换发、兑换响应丢失、会场断线恢复、独立席位并发投票和封票。设置 `CONSOLE_LITE_CLOUD_EXECUTABLE` 可测试打包后的云端客户端。若同时设置 `CONSOLE_LITE_QA_TLS_CERT` 和 `CONSOLE_LITE_QA_TLS_KEY`，演练服务以本机 HTTPS 启动，测试客户端仅对此测试证书公钥放行，并检查 Secure 会话 Cookie。Windows 浏览器测试默认使用 Edge，其他环境可用 `npm exec -- playwright install --only-shell chromium`。

构建便携版后用 `npm run test:local` 验证断网双窗口流程。构建桌面版后用 `npm run test:desktop` 验证保存、恢复和独立投影。设置 `CONSOLE_LITE_DESKTOP_EXECUTABLE` 可让测试启动打包后的程序。

详细架构与部署说明见 [云端无账户架构](../docs/CLOUD-ACCOUNTLESS.md)、[本地桌面版与便携版](../docs/LOCAL-PRESENTATION.md) 与 [部署与发布指南](../docs/DEPLOYMENT.md)。
