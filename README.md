# ![Console Lite 2 · 模拟联合国会议控制台](docs/assets/cover.png)

<p align="center">
  <a href="https://consolelite.org/">官网</a>　·
  <strong><a href="https://github.com/hertz1024/Console-Lite-2/releases">下载桌面客户端</a></strong>　·
  <a href="#选择客户端">版本选择</a>　·
  <a href="#在本地版演练一场会议">六席演练</a>　·
  <a href="docs/local.md">本地主持</a>　·
  <a href="docs/cloud.md">Cloud 协作</a>　·
  <a href="docs/voting.md">表决规则</a>
</p>

**Console Lite 2** 是为模拟联合国主席团设计的 Windows 和 macOS 桌面应用。一台电脑就能完成点名、发言计时、资料放映和逐席唱票。需要多人协作时，主席团和代表可以用各自电脑上的 Cloud 客户端加入同一场会议。

**主席台与大屏独立显示。** 主席在电脑上编排下一轮发言名单时，会场仍能看到自由磋商倒计时。

![本地客户端的两个窗口。左侧主席台正在编排六席发言名单，右侧会场大屏继续显示自由磋商倒计时。](docs/assets/projection.png)

## 选择客户端

| 会场安排 | [Console Lite 2 · 本地版](docs/local.md) | [Console Lite 2 Cloud · 联机版](docs/cloud.md) |
| --- | --- | --- |
| 主持 | 一台电脑，断网也能开会 | 主席团在各自的电脑上分工协作 |
| 投影 | 将独立窗口送到扩展屏 | 用主席电脑的独立窗口，或邀请另一台电脑负责投影 |
| 表决 | 主席按举牌结果逐席录入 | 支持逐席唱票，也可由代表在各自的客户端记名投票 |
| 会后交接 | 用 `.clmeeting` 一并保存会议和附件 | 管理员保管恢复凭据，导出会议记录并下载资料原件 |

<details>
<summary><strong>查看 Cloud 电子表决实景</strong>　主席台、代表电脑与会场大屏</summary>

![Cloud 客户端中，主席核对六席选票，巴西代表确认本席的赞成票，大屏同步显示已发布的票数。](docs/assets/ballot.png)

代表在自己的电脑上提交选票。主席点「发布本轮」后，会场才能看到逐席票态和票数。[了解如何分发邀请与开启表决](docs/cloud.md)

</details>

### 下载与安装

在 [GitHub Releases](https://github.com/hertz1024/Console-Lite-2/releases) 的 **Assets** 中按系统选择安装包或 ZIP 压缩包。本地版文件名以 `Console-Lite-2-` 加版本号开头，联机版以 `Console-Lite-2-Cloud-` 开头。选择 ZIP 时，先完整解压，再启动其中的应用。

| 操作系统 | 安装包后缀 | 压缩包后缀 |
| --- | --- | --- |
| Windows · x64 | `win32-x64-setup.exe` | `win32-x64.zip` |
| macOS · Apple 芯片 | `darwin-arm64.dmg` | `darwin-arm64.zip` |
| macOS · Intel 芯片 | `darwin-x64.dmg` | `darwin-x64.zip` |

### 第一次开会

- **本地版主持人**　只需在主席电脑上安装。选「文件 → 新建会议」，也可以直接打开下方的示例。
- **Cloud 主持人**　在「云端联机」中输入会务组提供的**会议服务器地址**，连接后创建委员会，保存恢复凭据，再[按角色分发邀请](docs/cloud.md#邀请主席团和代表)。
- **Cloud 受邀者**　在自己电脑的 Cloud 客户端中粘贴**完整邀请链接**，点「连接 → 确认加入」。加入后核对委员会和角色，代表还要核对席位。

## 在本地版演练一场会议

下载[六席示例会议](docs/examples/assembly.clmeeting)的原始文件，保存为 `assembly.clmeeting`。示例已备好发言名单、五分钟自由磋商计时器和一份决议草案。只有一块屏幕时，可将主席台和投影窗口并排摆放。接入投影仪时，先把显示模式设为「扩展」。

1. **打开会议**　保存手头的工作，选「文件 → 打开会议…」载入示例。首页显示「联合国环境大会」，底栏显示 `6/6`。
2. **试双屏**　进入「计时器」，点「投影当前页面」和「开始」。切到「发言名单」，观察投影窗口的倒计时。再次投影，点「下一位并计时」，中国席开始发言。
3. **放映草案**　进入底栏的「文件」，预览随会议附带的《第 1 号决议草案》，再点「投影当前页面」。除示例中的 Markdown 外，也可以放映 PDF 和图片。
4. **逐席唱票**　进入「投票」，点「开始第 1 轮 → 逐席计票」。依次按 `1 1 1 2 2 3`，核对后点「封票」。
5. **保存演练结果**　选「文件 → 另存为…」，用新文件名保存，方便下次从原示例重新开始。

> **3 票赞成、2 票反对、1 票弃权，草案通过。** 示例按 5 张有效票计算过半数。[为什么底栏的简单多数仍是 4 票？](docs/voting.md)

## 使用指南

- [本地主持与双屏投影](docs/local.md)　指定显示器、定格画面、放映资料、保存与换机
- [Cloud 协作与电子表决](docs/cloud.md)　创建委员会、邀请副主席和代表、连接投影、恢复管理权
- [点名与表决](docs/voting.md)　确认弃权资格、核对门槛、补录或重新表决

## 从源码启动

准备 Node.js 24 或更高版本及 npm。从仓库根目录安装两款客户端共用的依赖。

```sh
cd modern
npm ci
npm ci --prefix desktop
```

在 `modern/` 目录选择一款客户端启动。

- **本地版**　运行 `npm run build:desktop` 构建界面，再运行 `npm run start:desktop`。无需数据库。
- **Cloud 联机版**　运行 `npm run dev` 构建界面并启动桌面客户端。联机时还需连接独立运行的会议服务。

[开发、测试与打包](docs/development.md)　·　[部署 Cloud 会议服务](docs/deployment.md)

## 来源与许可

Console Lite 2 基于 [CircuitCoder / Console-Lite](https://github.com/CircuitCoder/Console-Lite) 继续开发，采用 [MIT 许可证](LICENSE)。字体与图标的许可见 [Apache 2.0](fonts/LICENSE_APACHE.txt) 和 [SIL Open Font License](fonts/LICENSE_OFL.txt)。
