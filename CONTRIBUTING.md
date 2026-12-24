# 贡献指南

感谢关注并参与 Console Lite 的开发与维护。本文档说明开发环境配置、目录结构、自动化质量门禁及 Pull Request 流程。

## 开发环境

- **Node.js**：`24 LTS` 或以上
- **数据库**（仅运行 Node.js + PostgreSQL 后端测试时需要）：PostgreSQL 16+
- **浏览器**：Windows 下 Playwright 验收默认使用 Microsoft Edge；Linux / macOS 可执行 `npm exec -- playwright install --only-shell chromium`

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `modern/common/` | 跨端共享模块（时长格式、四态出席与计票规则、拼音 Trie 与排序、安全 Markdown、SVG 二维码、会后导出模板、文件签名校验、流式 `.clmeeting` 归档、旧版 LevelDB／`.tar` 只读导入引擎与 API 契约测试） |
| `modern/web/` | 云端 Web 前端（Vue 3 + TypeScript + Vite 8，自动协商 WebSocket / SSE） |
| `modern/cloudflare/` | Cloudflare 边缘后端（Workers + SQLite Durable Objects + R2） |
| `modern/server/` | Node.js 24 + Express 5 + PostgreSQL 16 私有化后端（编译为纯 JS 运行） |
| `modern/local/` | 本地会议演示核心逻辑、原版样式复刻与便携单文件 HTML 构建 |
| `modern/desktop/` | 本地桌面版 Electron 外壳、`.clmeeting` 文档管理与跨平台打包脚本 |
| `modern/cloud-desktop/` | 独立云端联机桌面客户端（独立程序标识与隔离会话目录） |
| `fonts/`、`images/` | 共享字体与桌面应用图标资源 |
| `docs/` | 架构说明、本地形态说明与部署发布指南 |

## 常用检查与测试

以下命令均在 `modern/` 目录下执行：

```sh
# 静态质量门禁（版本一致性、oxlint、knip、Electron 安全审计、依赖审计、actionlint、gitleaks）
npm run quality

# 类型检查
npm run check
npm run check:cloudflare

# 共享模块、模糊测试与构建依赖检查
npm run test:common

# 全量构建（云端前端 + 便携 HTML + 编译后端 JS）
npm run build

# 各端测试
npm run test:local        # 便携 HTML 单元测试与离线双窗口 E2E
npm run test:desktop      # 本地桌面端文档/工具单测与 Electron E2E
npm run test:cloudflare   # Cloudflare Workers + DO + R2 端到端测试
npm run test:visual       # 关键页面视觉快照回归（对比基线）
```

如需验证 PostgreSQL 后端或双后端一致性，将 `TEST_DATABASE_URL` 指向独立测试库后运行：

```sh
npm test                  # PostgreSQL HTTP/SSE 集成测试
npm run test:contract     # 双后端共享 API 契约测试（11 组用例）
```

## 质量工具概览

| 工具 | 配置文件 | 作用 |
| --- | --- | --- |
| `oxlint` | `modern/.oxlintrc.json` | 覆盖 JS / MJS / CJS / TS / Vue 的静态代码检查 |
| `knip` | `modern/knip.json` | 检测未使用的文件与依赖 |
| `actionlint` | `npm run lint:workflows` | 校验 `.github/workflows/*.yml` 语法与上下文 |
| `gitleaks` | `.gitleaks.toml` | 防止误提交密钥、令牌或恢复密钥 |
| `semgrep` | `.semgrep/console-lite.yml` | 扫描原始 HTML 注入、不安全 Electron 偏好与动态代码执行 |
| `audit-electron` | `modern/scripts/audit-electron.mjs` | 静态断言 `sandbox`、`contextIsolation`、`nodeIntegration`、会话隔离与 fuses 熔丝 |

## 提交规范与注意事项

1. **双后端同步**：修改云端 API 路由、命令载荷、权限模型或表决规则时，需同时更新 `modern/server/` 与 `modern/cloudflare/`，并通过 `npm run test:contract` 验证一致性。
2. **严格安全边界**：
   - 不放宽 CSP（例如 `font-src 'self'`、`script-src 'self' 'wasm-unsafe-eval'`）。
   - 不直接渲染未经净化的 HTML；Markdown 仅允许经 `renderSafeMarkdown` 净化输出。
   - 不放宽 Electron `BrowserWindow` 的沙箱、上下文隔离与导航限制。
3. **版本统一**：涉及版本号变更时，保持 `modern/`、`modern/desktop/`、`modern/cloud-desktop/`、`modern/cloudflare/` 及其锁文件版本一致，并通过 `npm run verify:version` 校验。
4. **分支与 PR**：请基于 `master` 创建功能分支并提交 Pull Request，确保 CI 的 `verify`、`cloudflare` 与 `semgrep` 必检项全部通过后再合并。
