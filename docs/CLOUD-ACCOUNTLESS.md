# Console Lite Cloud 无账户架构

Console Lite Cloud 采用**无账户、按会议隔离授权**的云端协作架构。主席团、协作者、代表席位与会场投影无需注册或登录，即可通过各自独立的一次性邀请加入同一场会议。

## 1. 使用流程

1. 打开 Console Lite Cloud 或访问云端 Web 端，创建委员会后获得管理权会话（`owner`）。
2. 系统仅在创建或轮换时展示一次独立恢复密钥，供更换设备或清除本地数据后取回管理权。
3. 管理者在「设备与权限」中生成协作、投影或指定席位的一次性邀请链接（支持本地离线生成 SVG 二维码与可打印 A4 入场单）。
4. 接收者打开链接并确认加入后获得独立设备会话。主席台也可在独立会话窗口中直接打开会场投影并选择扩展屏。
5. 会议结束后，管理员可导出自包含离线 HTML 会议记录、整场逐席 CSV 及不含密钥的 JSON 备份，并封存或永久删除会议。封存前需结束所有进行中的表决；封存后会议进入只读状态，未使用的邀请会被撤销，计时自动暂停。

## 2. 权限与凭证模型

| 角色 | 允许的操作 | 限制 |
| --- | --- | --- |
| `owner`（管理者） | 会议全部业务操作、邀请发放与撤销、设备踢出、封存／重开、导出记录与删除会议 | 无法访问其他会议 |
| `editor`（协作者） | 席位、点名、发言名单、计时、表决与资料操作 | 无法管理权限、轮换恢复密钥或删除会议 |
| `projector`（投影端） | 仅读取已发布的投影状态与对应已发布资料 | 无法读取草稿、未发布议题／文件或执行写入 |
| `voter`（席位终端） | 查看当前电子表决及本席选票，封票前投票或改投 | 无法查看其他席位选票、草稿或控制投影 |
| `recovery`（恢复密钥） | 在新设备上轮换密钥并接管管理权 | 仅用于管理权恢复，不可作为日常邀请 |

- **会议隔离**：`meetingId` 仅用于定位会议，不构成任何访问凭证。每个席位同一时刻最多保留一个有效终端授权，新终端兑换后自动撤销旧终端；席位被移除时，关联终端及待用邀请同步失效。
- **秘密存储与撤销**：邀请令牌、会话令牌与恢复密钥均为密码学随机秘密，服务端仅保存摘要及元数据。未使用邀请与已加入设备分开管理，支持单独撤销。
- **邀请令牌格式**：一次性邀请采用 `<meetingId>.<secret>` 格式，便于无全局映射表地路由至对应会议实例并校验消费。
- **安全兑换**：邀请秘密通过 URL fragment（`/join#invite=<token>`）传递，页面读入内存后立即清空地址栏，仅在用户确认后通过 `POST` 兑换为 `HttpOnly`、`SameSite=Strict`、`Secure`（HTTPS 环境）同源 Cookie。
- **丢失响应重试**：邀请首次兑换或管理权恢复完成后 5 分钟内，同一窗口可凭原随机凭据取回同一次结果，防止网络抖动导致授权失联；超过时限或换发后原尝试失效。
- **密钥轮换**：执行管理权恢复会轮换新恢复密钥并撤销旧设备与未使用邀请。丢失全部有效管理会话与恢复密钥时，无法通过委员会名称或低权限会话找回。

## 3. 双后端架构

Console Lite Cloud 的前端（`modern/web/`）、独立桌面客户端（`modern/cloud-desktop/`）与核心领域规则（`modern/common/`、`modern/server/{model,votes,files,records,errors}.ts`）在两套后端间共享，前端根据 `/api/health` 返回的能力字段与 `X-Console-Realtime` 响应头自动协商实时协议与旧版归档导入模式：

```mermaid
flowchart TD
  Chair["主席 / 协作端 (Web 或 Desktop)"] -->|HTTPS 命令| Edge["云端服务入口"]
  Voter["代表席位终端"] -->|HTTPS 选票| Edge
  Projector["会场投影端"] <-->|WS / SSE 已发布视图| Edge

  subgraph CF["Cloudflare 边缘后端（主部署）"]
    Worker["Workers 入口与鉴权"]
    DO["SQLite Durable Objects\n（1 会议 = 1 实例 + WS Hibernation + Alarm）"]
    R2["私有 R2 存储桶\n（附件零出站流量费）"]
    Worker --> DO
    Worker --> R2
  end

  subgraph PG["Node.js + PostgreSQL 后端（私有化部署）"]
    Express["Express 5 HTTP + SSE"]
    Postgres["PostgreSQL 16\n（事务 / LISTEN-NOTIFY / Large Objects）"]
    Express --> Postgres
  end

  Edge --> Worker
  Edge --> Express
```

| 能力 | Cloudflare 边缘后端 (`modern/cloudflare/`) | Node.js + PostgreSQL 后端 (`modern/server/`) |
| --- | --- | --- |
| 状态存储 | Durable Object 内置 SQLite（单会议单线程串行事务） | PostgreSQL 16 行锁事务 |
| 实时通道 | WebSocket Hibernation（边缘自动心跳 `ping`/`pong`） | HTTP SSE + `LISTEN/NOTIFY` |
| 附件存储 | 私有 R2 Bucket（不可变版本键） | PostgreSQL Large Object 64 KiB 分块流式存储（兼容旧 `bytea`） |
| 旧版 `.tar` 导入 | 浏览器端懒加载纯 JS 解析后逐份上传 | 服务端直传解析导入（亦兼容前端解析） |
| 生命周期清理 | DO Alarm 自动清理（默认未封存 30 天 / 封存 14 天） | 运维脚本 `npm run db:cleanup` 按需清理 |

## 4. 一致性与现场行为

- **命令幂等与乐观并发**：所有写入携带 `commandId`、预期 `revision` 与参数，操作者角色由服务端从会话解析。重复 `commandId` 若载荷不同返回 `409 COMMAND_ID_REUSED`。
- **电子表决与并发写票**：不同席位可并发投票，封票与写票在同一事务内串行仲裁，封票成功后晚到的选票被拒绝。标记为「出席并投票」的席位禁止弃权（`409 ABSTAIN_NOT_ALLOWED`）。
- **席位稳定性**：每个席位使用稳定 ID，行内改名实时同步在线终端和进行中的表决，不撤销既有授权；已封票轮次保留历史快照名称。
- **断线行为**：云端为唯一权威状态源。断线时界面标注同步中断，投影保留上次确认画面；重连后重新拉取服务器快照。明确收到撤销通知时，投影立即清空画面。
- **附件与内容安全**：PDF／图片单文件上限 20 MB，Markdown 上限 2 MB，每场最多 40 份且总计 100 MB。上传校验魔数与 PNG IHDR 结构，Markdown 严格禁用原始 HTML；下载经 Cookie 鉴权并强制安全响应头，不暴露公开外链。
