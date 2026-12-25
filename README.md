# [![Console Lite 2 — 模拟联合国会议控制台](docs/assets/cover.png)](https://consolelite.org/)

<p align="center">
  <a href="modern/desktop/package.json"><img alt="Electron 45" src="https://img.shields.io/badge/Electron-45-2463A9?style=flat&amp;labelColor=203451&amp;logo=electron&amp;logoColor=9FEAF9"></a>
  <a href="modern/package.json"><img alt="Vue 3" src="https://img.shields.io/badge/Vue-3-2463A9?style=flat&amp;labelColor=203451&amp;logo=vuedotjs&amp;logoColor=42D392"></a>
  <a href="modern/package.json"><img alt="TypeScript 6" src="https://img.shields.io/badge/TypeScript-6-2463A9?style=flat&amp;labelColor=203451&amp;logo=typescript&amp;logoColor=60A5FA"></a>
  <a href="modern/package.json"><img alt="Vite 8" src="https://img.shields.io/badge/Vite-8-2463A9?style=flat&amp;labelColor=203451&amp;logo=vite&amp;logoColor=C4A1FF"></a>
</p>

<p align="center">
  <a href="#下载与安装">下载</a> ·
  <a href="docs/local.md">本地版指南</a> ·
  <a href="docs/cloud.md">Cloud 指南</a> ·
  <a href="docs/development.md">开发文档</a> ·
  <a href="https://github.com/hertz1024/Console-Lite-2/releases">发行记录</a> ·
  <a href="https://consolelite.org/">官网</a>
</p>

**Console Lite 2** 是一款供模拟联合国主席团使用的桌面应用，支持点名、发言计时、文件投影和表决。

主席台和会场投影各有一个窗口。比如在自由磋商期间，主席可以切到发言名单，安排下一轮发言。大屏会继续显示倒计时，直到主席切换投影内容。

![本地版的两个窗口。左侧主席台列出六位发言代表，右侧会场投影显示自由磋商还剩 4 分 58 秒。](docs/assets/projection.png)

## 下载与安装

- **本地版**可以离线开会。主席按举牌结果逐席计票，会议和附件保存在同一个 `.clmeeting` 文件中。
- **Cloud** 允许主席团用多台电脑共同主持。代表也可以在自己的电脑上安装 Cloud，凭席位邀请参加[电子记名表决](docs/cloud.md#进行一轮电子记名表决)。

| 操作系统 | Console Lite 2 本地版 | Console Lite 2 Cloud |
| :--- | :---: | :---: |
| Windows x64 | [EXE][win] · [ZIP][win-zip] | [EXE][cloud-win] · [ZIP][cloud-win-zip] |
| macOS（Apple 芯片） | [DMG][mac] · [ZIP][mac-zip] | [DMG][cloud-mac] · [ZIP][cloud-mac-zip] |
| macOS（Intel 芯片） | [DMG][intel] · [ZIP][intel-zip] | [DMG][cloud-intel] · [ZIP][cloud-intel-zip] |

以上文件来自 [v2.2.0](https://github.com/hertz1024/Console-Lite-2/releases/tag/v2.2.0)。使用 ZIP 包时，请先完整解压。

## 示例会议

仓库附带了一场六席的模拟联合国环境大会，议题是防治海洋塑料污染。下载 [assembly.clmeeting](https://github.com/hertz1024/Console-Lite-2/raw/refs/heads/master/docs/examples/assembly.clmeeting)，在本地版里选「文件 → 打开会议…」即可载入。

在「计时器」里点「投影当前页面」，开始计时后切到「发言名单」，就能看到上图的效果。只有一块屏幕时，可以把两个窗口并排放。

[完整演练](docs/local.md#在本地版演练一场会议) · [双屏演示 GIF](docs/assets/rehearsal.gif) · [点名与表决规则](docs/voting.md)

## 从源码运行

两款客户端都使用 Electron。准备好 Node.js 24 或更高版本后，从仓库根目录安装依赖。

```sh
cd modern
npm ci
npm ci --prefix desktop
```

接下来在 `modern/` 目录下运行所需的客户端。

- 本地版先执行 `npm run build:desktop`，再执行 `npm run start:desktop`。
- Cloud 执行 `npm run dev`。这个命令只启动客户端，联机时还需要[会议服务](docs/deployment.md)。

代码目录、测试和打包说明见[开发指南](docs/development.md)。

## 反馈

遇到问题或有功能建议，欢迎在 [GitHub Issues](https://github.com/hertz1024/Console-Lite-2/issues) 里提出。报告问题时，请注明操作系统、客户端类型和版本，以及复现步骤。截图中请遮住会议邀请链接和恢复密钥。

## 许可

本项目基于 [CircuitCoder/Console-Lite](https://github.com/CircuitCoder/Console-Lite) 继续开发，采用 [MIT 许可证](LICENSE)。字体和图标的许可见 [Apache 2.0](fonts/LICENSE_APACHE.txt) 和 [SIL Open Font License](fonts/LICENSE_OFL.txt)。

[win]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-win32-x64-setup.exe
[win-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-win32-x64.zip
[mac]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-darwin-arm64.dmg
[mac-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-darwin-arm64.zip
[intel]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-darwin-x64.dmg
[intel-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-2.2.0-darwin-x64.zip
[cloud-win]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-win32-x64-setup.exe
[cloud-win-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-win32-x64.zip
[cloud-mac]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-darwin-arm64.dmg
[cloud-mac-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-darwin-arm64.zip
[cloud-intel]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-darwin-x64.dmg
[cloud-intel-zip]: https://github.com/hertz1024/Console-Lite-2/releases/download/v2.2.0/Console-Lite-2-Cloud-2.2.0-darwin-x64.zip
