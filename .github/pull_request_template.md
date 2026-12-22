## 变更摘要

-

## 影响的端与模块

- [ ] `modern/server/`（Node.js + PostgreSQL 私有化后端）
- [ ] `modern/cloudflare/`（Cloudflare Workers + Durable Objects + R2 边缘后端）
- [ ] `modern/web/`（云端前端与双协议协商）
- [ ] `modern/local/` / `modern/desktop/`（本地桌面版与便携 HTML）
- [ ] `modern/cloud-desktop/`（独立云端桌面端）
- [ ] `.github/workflows/` / 构建发布脚本 / 文档

## 本地门禁验证

- [ ] `npm run quality`（`verify:version`、`oxlint`、`knip`、`audit:electron`、`audit:deps`、`actionlint`、`gitleaks`）
- [ ] `npm run check` & `npm run check:cloudflare`
- [ ] 相关测试通过（若改 API / 权限 / 状态机，已跑通双后端契约测试 `test:contract`）
- [ ] 若改 UI 布局，已核验视觉快照 `npm run test:visual`

## 增量审查检查单（P0/P1 必改，P2 记 Backlog）

- [ ] 权限隔离（`owner` / `editor` / `projector` / `voter`）与封存只读边界未被破坏
- [ ] 无新增原始 HTML 注入、路径穿越、未限流大请求体或 Electron 权限放宽
- [ ] 未提交任何密钥、恢复密钥、证书密码或临时测试产物
- [ ] 仅包含本任务范围改动，无顺手重构或过度防御性代码
