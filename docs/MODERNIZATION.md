# Console Lite 项目梳理与现代化路线

审查日期：2026-10-21。代码基线：`13ef0b1`（2019-03-02）。

2026-11-16 更新：现行方向为 [云端无账户](CLOUD-ACCOUNTLESS.md) 与 [本地演示](LOCAL-PRESENTATION.md) 并行开发。本地版取消局域网联机。本文的 Electron/Vue/LevelDB 路线与 [原架构对比](ARCHITECTURE-OPTIONS.md) 保留作历史参考，旧版问题与数据基线继续有效。

本轮完成源码与锁文件审查、JavaScript 语法检查和三个隔离探针；尚未完成依赖安装、真实数据库兼容验证、桌面启动或打包验证。下文区分已确认行为、源码风险和建议方案。

## 1. 项目定位与范围

这是模拟联合国会议管理桌面软件，具备本机离线使用和局域网协作能力。现代化应优先保证会议操作稳定、旧数据可恢复、投影持续同步。

| 能力 | 主要入口 | 应保留的行为 |
| --- | --- | --- |
| 会议管理 | `controller/action.js`、`server/backend/main.js` | 新建、选择会议，启动本机服务或连接局域网服务 |
| 席位与出席 | `controller/views/seats/` | 名单编辑、拼音排序、出席统计、多数门槛计算 |
| 计时器 | `shared/components/timer*`、`server/backend/conference.js` | 启动、停止、重启、重置、到时通知 |
| 发言名单 | `controller/views/list*/` | 名单顺序、当前位置、个人与总计时联动 |
| 投票 | `controller/views/vote*/` | 多轮投票、弃权/赞成/反对/跳过、结果投影 |
| 会议文件 | `controller/views/file*/`、`shared/util.js` | 上传、修改、保存、PDF/图片/Markdown 预览 |
| 投影 | `projector/` | 独立窗口，同步计时、文件、投票和发言名单 |
| 数据搬迁 | `importer/`、`main.js` | 整库 tar 导入导出 |
| 服务发现 | `polo` 在控制台与服务端的调用 | 自动发现局域网服务、手动输入地址、只读连接 |

仓库共 108 个跟踪文件；其中 JavaScript 32 个、HTML 14 个、CSS 27 个。按非空行统计，这三类约 7,100 行。代码规模适合分阶段重构，现有业务划分也值得保留。

## 2. 当前架构

```mermaid
flowchart TD
  Main[Electron 主进程 main.js] --> Controller[主席控制台 controller]
  Main --> Projector[投影窗口 projector]
  Main --> Importer[导入导出窗口 importer]
  Controller <-->|IPC 经主进程转发| Projector
  Main --> Server[本机 HTTP / Socket.IO 服务]
  Controller <-->|Socket.IO| Server
  Other[其他局域网客户端] <-->|Socket.IO| Server
  Server --> Backend[会议业务 Conference]
  Backend --> DB[LevelDB 元数据]
  Backend --> Files[磁盘附件]
  Controller --> Discovery[polo 服务发现]
  Server --> Discovery
```

- `main.js`：应用生命周期、窗口、快捷键、服务启动、IPC、归档导入导出。
- `util.js`：原生菜单、导入导出窗口、基于 MinIO 的更新检查。
- `controller/action.js`：约 950 行，混合连接、界面状态、业务操作和投影同步，是前端耦合最集中的文件。
- `controller/connection/`：已有通信封装，可作为迁移协议层的起点。
- `server/server.js`：HTTP 服务启动、口令生成、局域网服务发布。
- `server/socket.js`：全局命名空间负责会议目录；每场会议独立命名空间，接收命令并广播事件。
- `server/backend/main.js`：数据库打开、会议索引、会议实例管理。
- `server/backend/conference.js`：席位、计时器、附件、投票、发言名单及持久化。
- `shared/`：计时控件、拼音补全 Trie、文件渲染；同时混合 UI 与纯逻辑。
- `bin/`：原生模块重建、打包、Travis/AppVeyor 发布上传。

目前前端通过 `require()` 直接使用 `fs`、`path`、Electron 和网络发现能力，HTML 模板由 `fs.readFileSync()` 在运行时加载。未配置现代前端构建工具、TypeScript 或独立 preload 边界。

## 3. 技术栈与升级阻碍

以下旧版本取自 `yarn.lock`，不是仅根据 `package.json` 范围推测。

| 部分 | 当前基线 | 建议方向与主要阻碍 |
| --- | --- | --- |
| 桌面运行时 | Electron `3.0.0-beta.4` | 迁到实施时受支持的稳定分支；先处理 renderer 权限、remote、对话框、拖放与协议 API |
| 前端 | Vue `2.5.17`，CommonJS，分离 HTML 模板 | Vue 3 + Vite；先转换模板加载与入口，再逐模块迁移 |
| 开发工具运行时 | 旧 CI 使用 Node 10 | 建议 Node 24 LTS；与 Electron 内置 Node 分开管理 |
| 本地存储 | levelup 3 / encoding-down 5 / leveldown `4.0.1` | 增加存储适配层，再验证现代 Level 实现；暂不默认改数据库类型 |
| 实时协议 | socket.io / client `2.1.1` | 成对迁到 4.x；明确旧客户端兼容期限，验证命名空间与二进制附件 |
| PDF | pdfjs-dist `2.0.489` | 更新并适配 loading task、viewport、worker 打包及渲染任务生命周期 |
| 文本与附件 | markdown-it 8、tar `4.4.6` | 处理 HTML 净化、归档校验和导入回滚，同时升级库 |
| 拼音 | pinyin `2.8.3` | 核对 API、排序与补全效果；锁文件还含可选原生依赖 nodejieba |
| 服务发现 | polo `0.8.1` | 独立成适配器，评估维护情况；保留手动连接兜底 |
| 工程工具 | ESLint `5.3.0`，electron-packager 12，electron-rebuild 1 | 更新 lint 配置和打包工具，补充类型检查与自动化验证 |
| CI / 分发 | Travis + AppVeyor，MinIO 上传 | 建议 GitHub Actions；构建产物、签名和更新渠道分阶段验证 |

Vue 2 已于 2023-12-31 结束维护，见 [Vue 官方说明](https://v2.vuejs.org/eol/)。本次核验中 Node 24 为 LTS，见 [Node 发布状态](https://nodejs.org/en/about/previous-releases)。[Vite 官方指南](https://vite.dev/guide/)提供 Vue/TypeScript 入口。

Electron 的 `remote`、`File.path` 及默认权限模型已发生破坏性变更，直接修改版本号会使现有界面和拖放流程失效，见 [Electron 变更记录](https://www.electronjs.org/docs/latest/breaking-changes)。现代 Level 也有初始化、回调和缺失键语义变更，见 [Level 升级指南](https://github.com/Level/level/blob/master/UPGRADING.md)。

## 4. 优先风险与证据

P0 指首批需要处理的数据或权限风险；P1 指业务正确性与迁移阻碍。源码审查不等同于完整漏洞利用或真实桌面复现。

| 优先级 | 发现与证据 | 影响 / 处理方向 |
| --- | --- | --- |
| P0 | `shared/util.js` 启用 Markdown `html: true`，控制台及投影通过 `v-html` 展示；窗口没有显式配置隔离或 CSP，依赖旧 Electron 默认权限 | 不可信 HTML 可进入高权限页面。禁止原始 HTML或净化输出，处理席位编辑的 `innerHTML`，移除 renderer 的 Node 权限 |
| P0 | `server/socket.js` 的 `getFile` 只检查 ID 非空；`Conference.getFile/editFile` 直接拼接路径 | ID 可包含父目录片段。隔离探针已证实路径可越出附件根目录，未实际读取外部文件；需校验 ID、记录归属及路径边界 |
| P0 | `main.js` 的 `doImport` 先清空存储目录再开始读取归档 | 坏包、读取失败或解包失败可能丢失原数据；改为临时目录校验、备份、停服检查、可恢复切换，拒绝越界路径和链接条目 |
| P0 | `addTimer` 的三次 `db.put` 和 `addFile` 的索引写入，把 `resolve(...)` 的返回值当作回调参数传入 | 计时器隔离探针证实三次回调均为 undefined，写入完成数为 0 时已报告成功；需正确等待持久化并验证失败路径与部分写入 |
| P1 | `_startTimer` 先把 ID 标为运行中，读到 0 后直接 return | 隔离探针复现：不调用回调且运行标记未清除；需定义零值语义，并覆盖快速启停竞态和负数输入 |
| P1 | Socket 事件在解构参数后才检查字段，缺少统一 schema；投票下标、轮数、名单指针缺乏完整边界检查 | 畸形参数可能抛错，非法值可能进入数据库；新增统一校验、异常隔离、大小限制和稳定错误响应 |
| P1 | `server/server.js` 的 shutdown 只关闭数据库；`main.js` 在 quit 事件发起异步关闭 | 未统一停止 HTTP、Socket.IO、服务发现、计时器和数据库；增加可等待的关闭顺序与重复调用保护 |
| P1 | 数据修改广泛使用读—改—写，多键写入用 Promise.all | 并发命令可能丢失更新，多键写入可能部分成功；同一业务操作使用串行化/批写，附件与索引增加失败恢复 |
| P1 | `ConferenceConnection` 缺少断开清理方法；控制台仍判断并调用其 connected/disconnect | 连接切换与监听清理行为需验证；统一连接生命周期、重连全量同步和请求超时 |
| P1 | `npm test` 实际仅运行 ESLint，无已跟踪的业务测试文件 | 升级后缺少行为保障；优先覆盖持久化、计时、只读权限、投票及数据搬迁 |
| P2 | 更新检查使用 `store.bjmun.org`，发布上传使用 `store.easymun.com`；依赖生成的 VERSION 文件 | 渠道和元数据来源需确认；本轮未验证旧服务可用性或域名归属，发布前应明确受控更新来源 |

只读访问是当前显式功能：无写口令仍可列会议、获取状态和下载附件。应先明确旁观者的可见范围，再设计权限；不能把所有只读连接一概当作错误。当前服务默认未指定绑定地址、使用 HTTP、以 query 传口令且打印口令，需在保留局域网场景的同时改进鉴权、日志和网络暴露策略。

Electron 权限隔离、IPC 发送者校验和导航限制可参考 [官方安全指南](https://www.electronjs.org/docs/latest/tutorial/security)。

## 5. 数据与协议兼容约束

桌面模式把 `app.getPath('userData')` 设为数据根目录；独立服务默认使用 `server/backend`。应统一可配置的数据目录，并验证首次启动会创建存储根目录。

```text
storage/
  main.db/                 # list -> [{ id, name }]
  <conference-id>.db/      # 一场会议的业务数据
  <conference-id>.files/   # 附件文件名为随机 ID
```

会议数据库的主要键：

| 数据 | 键与内容 |
| --- | --- |
| 席位 | `seats` -> 席位及出席状态数组 |
| 计时 | `timers` -> 元数据；`timer:<id>` -> 总时长；`timer:<id>:left` -> 剩余时长 |
| 文件 | `files` -> `{ id, name, type }` 数组；内容在 `.files` 目录 |
| 投票 | `votes` -> 元数据；`vote:<id>:status` -> 轮次/运行状态；`vote:<id>:matrix` -> 投票矩阵 |
| 发言名单 | `lists` -> 元数据；`list:<id>:seats` -> 席位序列；`list:<id>:ptr` -> 当前位置 |

迁移要求：

1. 旧数据先做完整副本；新存储实现首次验证仅操作副本，不能假定磁盘格式和 JSON 编码自动兼容。
2. 增加数据格式版本、显式迁移记录和可独立校验的逻辑导出。保持会议/附件 ID、投票枚举和名单顺序。
3. 校验旧 tar 的 `storage/` 前缀、数据库与附件完整性、重复条目、越界路径、链接及体积；失败时原数据保持可用。
4. 当前活动计时值在内存中，停表才写剩余值；明确退出、崩溃、休眠唤醒后的恢复语义，再决定如何持久化。
5. 首轮尽量保留业务事件名和字段；单独记录协议版本，测试只读、控制端、重连与投影一致性。
6. Socket.IO 2 客户端与新服务的兼容需要显式配置和测试；若必须共存，可评估临时 `allowEIO3`，并规定移除条件，见 [Socket.IO 官方选项](https://socket.io/docs/v4/server-options#alloweio3)。

## 6. 建议目标结构

增量升级候选为 Electron + Vue 3 + Vite，逐步引入 TypeScript。先保留单仓库与现有业务模型，通过文件夹和接口建立边界。独立会场主机等替代架构见本文开头链接，以下目录不代表最终冻结选型。

```text
src/
  main/          # 窗口、菜单、生命周期、受控文件操作
  preload/       # 明确且最小的 contextBridge 能力
  renderer/
    controller/  # 主席控制台
    projector/   # 投影
    importer/    # 数据迁移界面
  server/        # 可独立启动的 HTTP、Socket.IO、服务发现适配器
  domain/        # 会议业务、投票规则、计时与状态转换
  storage/       # 存储接口、Level 实现、数据版本与迁移
  shared/        # 类型、协议、纯函数
tests/           # 关键业务、存储、协议与桌面集成验证
```

- renderer 使用浏览器 API，模板编译进产物，移除 `fs` 和 `remote`；上传优先读取 File 字节，原生对话框由主进程处理。
- preload 按业务操作暴露能力，不暴露任意 IPC 通道、任意文件路径读写或完整 Electron 对象。
- 所有窗口显式使用 `nodeIntegration: false`、`contextIsolation: true`，最终启用适当 sandbox；同步迁移 CSP、导航和新窗口限制。
- 主进程与独立服务复用业务层和存储层。待边界稳定后，再评估是否需要把服务移到独立进程。
- 计时状态明确时间基准和休眠规则，测试时注入时钟；避免以 interval 回调次数作为唯一计时依据。
- 先保留 Options API 和既有视觉行为，需要时再改 Composition API、状态管理或 UI 设计。

## 7. 分阶段实施与验收

### M0：建立基线与保护数据

- 固定业务清单、数据目录、协议字段与可恢复备份约定。
- 为已复现的持久化回调、零秒计时、附件路径边界建立回归测试，再修复。
- 补充只读/写入权限、投票规则、导入失败保留原数据的测试。
- 把原 `test` 的 lint 含义拆清；增加独立业务测试命令，保留旧锁文件作为历史基线。
- 若必须复原旧桌面运行，使用隔离环境和数据副本记录结果；不把旧版运行时当作正式发布目标。

验收：关键行为有可重复测试，失败持久化不会回报成功，错误导入不会破坏数据，路径越界被拒绝。

### M1：先跑通现代工程纵切面

- 固定 Node 24 LTS、单一包管理器及其版本，生成并提交匹配的新锁文件。
- 引入 Vite 的多页面入口和 Vue 3，建立受控 preload 与现代 Electron 主进程。
- 提取存储适配器，使用数据副本验证现代 Level 读写，处理缺失键及异步 API 差异。
- 先打通“启动 → 新建/打开会议 → 一只计时器 → 投影 → 正常退出”的最小完整链路。
- 加入 CI 的锁定安装、lint、测试和构建；以 Windows x64 为当前环境的首个验证平台。

验收：干净检出可重复安装和构建；最小链路在现代 Electron 中通过；renderer 无 Node 直接访问。

### M2：逐个迁移业务模块

- 按席位 → 独立计时器 → 发言名单与联动计时 → 投票 → 文件预览的顺序迁移。
- Socket.IO 服务端和客户端成对更新，统一参数校验、命令确认、超时和重连同步。
- 更新 PDF worker、Markdown 渲染、文件下载与拖放，验证投影所有展示模式。
- 完成导入导出的临时目录校验、备份恢复和应用生命周期管理。

验收：本机离线、两个局域网客户端、只读连接、断线重连、投影与数据重开均通过；旧样本逐项比对一致。

### M3：交付与维护闭环

- 更新打包工具，确认 Windows/macOS/Linux 的实际支持范围后逐个平台验证。
- 校验打包后的原生模块加载、字体/worker 资源路径、首次启动、日志与错误反馈。
- 明确产物命名、签名、更新元数据和受控下载来源；正式发布前完成打包回归。
- 更新 README、开发/发布说明与数据恢复步骤，再考虑界面升级和新功能。

验收：目标平台干净机器可安装使用，升级保留数据，备份可恢复，更新来源明确且可验证。

## 8. 本轮验证结果与尚缺证据

| 检查 | 结果 | 边界 |
| --- | --- | --- |
| Git 状态 | 审查前工作树干净，最新提交为 2019-03-02 | 未操作远端或历史提交 |
| 语法 | 32/32 个跟踪 JS 文件通过 `node --check` | 使用本机 Node `26.7.0`，不证明旧依赖可运行 |
| 原有测试命令 | `npm test` 失败：找不到 eslint | 当前未安装 node_modules，本机无 yarn；不是已确认 lint 违规 |
| 计时器持久化探针 | 成功回调时完成写入数为 0，三个 db.put 的回调类型均为 undefined | VM 加载原始 Conference，使用延迟替身数据库，不触碰真实数据库 |
| 零秒启动探针 | 回调未调用，运行标记仍存在 | 使用替身数据库，无真实 interval 启动 |
| 附件路径探针 | `../outside.txt` 规范化后越出附件根目录 | fs.readFile 被替换为记录路径，无真实外部文件读取或网络请求 |

仍需在实施中取得：真实旧数据库/导出包的副本样本、旧应用实际运行基线、目标操作系统与架构、最低系统版本、只读用户可见范围、旧客户端共存要求、分发与更新渠道。当前仓库未提供这些证据，因此不承诺已完成数据兼容或跨平台验证。

首轮只新增梳理文档及 README 入口，业务代码、依赖版本和数据文件均未改动。后续采用云端无账户方向，保留 M0 的数据保护与行为基线，按云端架构文档实施会议创建、凭证、协作、投影与恢复闭环，并验证旧数据转换。
