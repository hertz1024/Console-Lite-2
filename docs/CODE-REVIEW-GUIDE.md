# Console Lite 代码审查与质量门禁规范

本文档固化本项目的自动化质量门禁、双后端一致性策略与分级审查流程，防止反复人工“挑刺”导致无限返工，确保每次改动都能快速、可靠地收敛。

## 一、三层质量防线

### 1. 确定性自动门禁（先机器、后人工）

在发起人工或 AI 审查前，先在 `modern/` 下跑通一键门禁：

```sh
npm run quality          # 版本一致 + oxlint + knip + Electron 安全 + npm audit + actionlint + gitleaks
npm run check            # vue-tsc 类型检查（server/web/vite）
npm run check:cloudflare # tsc 类型检查（cloudflare）
```

| 工具 | 配置文件 / 命令 | 负责拦截的问题 |
| --- | --- | --- |
| **`oxlint`** | [`modern/.oxlintrc.json`](../modern/.oxlintrc.json) · `npm run lint` | 覆盖 `tsconfig.json` 未包含的 `.js/.mjs/.cjs`（`desktop/`、`cloud-desktop/`、`local/`、`common/`、`scripts/`）与 TS/Vue 逻辑错误 |
| **`actionlint`** | `npm run lint:workflows` | `.github/workflows/*.yml` 的上下文错误（如 job 级 `runner.temp`）、YAML 未引号 `: ` 冒号、表达式与 Shell 缺陷 |
| **`knip`** | [`modern/knip.json`](../modern/knip.json) · `npm run lint:deadcode` | 未使用的文件、依赖与未声明二进制（已关闭 `exports`/`types` 规则以避免共享导出误报） |
| **`npm audit` + Dependabot** | [`.github/dependabot.yml`](../.github/dependabot.yml) · `npm run audit:deps` | 扫描 `modern/`、`desktop/`、`cloudflare/` 三份锁文件漏洞；生产运行时高危/严重漏洞阻断，构建工具传递依赖仅告警 |
| **`gitleaks`** | [`.gitleaks.toml`](../.gitleaks.toml) · `npm run scan:secrets` | 防止误提交 API Token、私钥、恢复密钥或签名证书密码 |
| **`semgrep`** | [`.semgrep/console-lite.yml`](../.semgrep/console-lite.yml) · `npm run scan:semgrep` | 自定义规则扫描原始 HTML 注入、Electron 危险偏好、`eval`、字符串拼接 `exec` |
| **Electron 安全审计** | [`modern/scripts/audit-electron.mjs`](../modern/scripts/audit-electron.mjs) · `npm run audit:electron` | 基线回归防线（剥离注释后静态断言 `sandbox`、`contextIsolation`、`nodeIntegration`、会话隔离、导航拦截、preload 禁用模块与 fuses 熔丝） |
| **NSIS `/WX`** | [`modern/desktop/package.mjs`](../modern/desktop/package.mjs) | 将 Windows 安装脚本警告提升为错误 |

### 2. 核心语义防线（共用契约 + 模糊 + 视觉）

- **双后端共享 API 契约测试**（`npm run test:contract`）：[`modern/common/contract/cloud-api.contract.mjs`](../modern/common/contract/cloud-api.contract.mjs) 只依赖 `baseUrl`，同一套用例同时验证 **Node.js + PostgreSQL** 私有化后端与 **Cloudflare Workers + Durable Objects + R2** 边缘后端，防止两套实现语义漂移。
- **随机/畸形输入模糊测试**（`npm run test:common`）：[`modern/common/fuzz.test.mjs`](../modern/common/fuzz.test.mjs) 使用 `fast-check` 对 Snappy、TAR、Markdown 安全净化、计时器/发言联动与多轮表决状态机做属性校验。
- **视觉快照回归对比**（`npm run test:visual`）：[`modern/common/visual-smoke.mjs`](../modern/common/visual-smoke.mjs) 使用 Playwright + `pixelmatch` 校验关键页面相对原版 Console Lite 视觉基线（`--update` 仅在有意调整视觉设计时执行）。

### 3. 人工 / AI 审查分级封顶原则

每次只审 **`git diff` 增量**，按以下三级严格封顶：

| 级别 | 判定标准 | 处理要求 |
| --- | --- | --- |
| **P0（阻断）** | 丢数据、越权访问、崩溃、CI 解析/构建阻断、密钥泄漏 | **必须当场修复并复测** |
| **P1（高危）** | 真实并发竞态、明确安全漏洞、核心功能错误、双后端契约不一致 | **必须修复并复测后合并** |
| **P2（改进）** | 极端理论边界、代码风格、可观测性小增强、非阻断防御 | **记入 Backlog，不在收尾阶段追改** |

标准收敛节奏：**工具门禁通过 → 相关测试/契约/E2E 通过 → 1 轮聚焦增量审查 + 1 轮 P0/P1 闭环复核 → 合并**。若同一模块超过 2 轮仍在冒出新 P1，优先考虑简化实现而非继续叠加补丁。

## 二、固定增量审查检查单

1. **权限边界**：`owner` / `editor` / `projector` / `voter` 角色隔离与封存只读状态是否严格保持？
2. **输入与渲染安全**：无未净化 HTML、路径穿越、重复 query 参数、未限流大请求体或 Electron 权限放宽？
3. **双后端同步**：若修改了 API 路由、命令载荷或返回值，是否同时更新 `server/`、`cloudflare/` 并通过 `test:contract`？
4. **CI 与成本**：若修改了 `.github/workflows/`，是否通过 `actionlint` 且未无故触发高倍率 macOS/Windows 矩阵？
5. **范围克制**：是否仅包含本次任务必要改动，没有顺手重写或引入多余的防御代码？
