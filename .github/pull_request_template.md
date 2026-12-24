## 变更摘要

-

## 影响的模块

- [ ] `modern/server/`（Node.js + PostgreSQL 后端）
- [ ] `modern/cloudflare/`（Cloudflare Workers + Durable Objects + R2 后端）
- [ ] `modern/web/`（云端 Web 界面）
- [ ] `modern/local/` / `modern/desktop/`（本地桌面版与便携 HTML）
- [ ] `modern/cloud-desktop/`（独立云端桌面客户端）
- [ ] `.github/workflows/` / 构建脚本 / 文档

## 验证清单

- [ ] `npm run quality`（版本一致性、`oxlint`、`knip`、Electron 安全审计、依赖审计、`actionlint`、`gitleaks`）
- [ ] `npm run check` 与 `npm run check:cloudflare`
- [ ] 相关单元／端到端测试通过（涉及 API、权限或状态机变更时已运行 `npm run test:contract`）
- [ ] 涉及界面布局变更时已核验 `npm run test:visual`

## 安全性与兼容性检查

- [ ] 权限隔离（`owner` / `editor` / `projector` / `voter`）与封存只读边界完好
- [ ] 无原始 HTML 注入、路径穿越、未受限大请求体或 Electron 权限放宽
- [ ] 未提交任何密钥、恢复密钥、证书密码或构建产物
