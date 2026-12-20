# Console Lite

[![Travis](https://img.shields.io/travis/CircuitCoder/Console-Lite.svg?style=flat-square)](https://travis-ci.org/CircuitCoder/Console-Lite)
[![AppVeyor](https://img.shields.io/appveyor/ci/CircuitCoder/console-lite.svg?style=flat-square)](https://ci.appveyor.com/project/CircuitCoder/console-lite)
[![David](https://img.shields.io/david/CircuitCoder/Console-Lite.svg?style=flat-square)](https://david-dm.org/CircuitCoder/Console-Lite)
[![David Dev](https://img.shields.io/david/dev/CircuitCoder/Console-Lite.svg?style=flat-square)](https://david-dm.org/CircuitCoder/Console-Lite)

## Modernization

项目结构、已确认问题、数据兼容约束与分阶段迁移方案见 [现代化梳理](docs/MODERNIZATION.md)（2026-10-21）。以下开发步骤为旧版本流程，尚未在现代运行时下验证。

新版在 [`modern/`](modern/) 下并行提供两种使用方式：

| 版本 | 使用方式 | 文档 |
| --- | --- | --- |
| 云端联机 | 独立的 Console Lite Cloud 客户端连接云端服务，支持协作、席位电子投票和会场投影 | [云端架构](docs/CLOUD-ACCOUNTLESS.md) |
| 本地桌面 | 在 Windows 或 macOS 主持和投影，保存带附件的会议文件。也可使用便携 HTML | [本地桌面版](docs/LOCAL-PRESENTATION.md) |

新版构建和本机运行方式见 [modern/README.md](modern/README.md)。

[产品延续基线](docs/PRODUCT-CONTINUITY.md)记录两个新版共同继承的主席台工作方式和投影视觉。

此前的架构对比保留在 [架构重选](docs/ARCHITECTURE-OPTIONS.md)。旧提案中的局域网会场主机已被两条独立产品路线替代。

## Legacy development

```bash
# Install dependencies
yarn install --frozen-lockfile
yarn rebuildNative # Rebuild native modules for Electron

# Start from source:
yarn start

# Start only the server:
yarn server 
```

To build the executable package, please run the following commands.

```bash
yarn pack
```

If you want to run from source again, you need to reinstall the dev dependencies

## License

All source code within this repository are released under the MIT License. For a detailed license file, please refer to LICENSE.
