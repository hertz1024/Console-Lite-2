# Console Lite 2 官网

官网服务于模拟联合国主席团。首屏用同一场会议的两个窗口说明主席台与会场大屏可以独立显示。主席台在编排发言名单，大屏仍在显示自由磋商的倒计时。首屏提供本地版与 Cloud 版两个桌面客户端下载入口。

## 视觉约定

- 白底，使用黑灰文字、细分隔线和大面积留白。只有两张产品截图用浅阴影区分前后关系。手机上保留双屏构图，标题与入口移至截图上方。点击任一窗口可以放大，并在两个画面之间切换。
- 正文颜色为 `#141414`，说明文字为 `#525252`，辅助文字为 `#696969`，未选中的功能图标为 `#757575`。分隔线为 `#e4e4e4`，主按钮为 `#1a1a1a`。
- 英文标题用 Roboto Light，倒计时用 Roboto Thin。正文用 Roboto Regular 和 Noto Sans CJK SC Regular。常规交互使用轻微的明度变化，并支持减少动态效果的系统偏好。
- 导航和首屏入口采用文字。功能演示沿用 `../web/src/App.vue` 和 `../local/model.js` 的 Material Icons 工具栏，统一使用实心图形。选中项同时显示深色图标和下划线。

| 功能 | 产品图标 |
| --- | --- |
| 席位点名 | `event_seat` |
| 发言名单 | `record_voice_over` |
| 会议计时 | `timer` |
| 资料投影 | `folder` |
| 电子表决 | `thumbs_up_down` |

## 本地资源

全部资源保存在 `assets/console-lite-brand/`，构建时由 Vite 添加内容指纹。

| 文件 | 来源 |
| --- | --- |
| `console-lite.png` | 原应用的 `../web/src/assets/console-lite.png`，用于站点图标、页头和页脚 |
| `chair.webp`、`projector.webp` | 从项目桌面版双屏示例中分别裁出主席台和投影窗口。画面为六席模拟会议，倒计时为 04:58。每张图 866 × 692 像素，无损 WebP |
| `roboto-regular.woff2`、`roboto-thin.woff2` | 与云端应用共用的 Roboto 字体子集，来自 `../web/src/assets/` |
| `roboto-light.woff2`、`sc-regular.woff2` | 从仓库 `fonts/` 下的 Roboto Light 和 Noto Sans CJK SC Regular 提取的字形 |
| `material.woff2` | 从仓库 `fonts/material.woff2` 提取的应用图标，补充菜单、下载、方向箭头和收起符号 |

更改文案和图标时，可用 `../web/src/assets/subset_fonts.py` 的 `subset_font` 与 `subset_material_icons` 更新本站子集，输出到本站资源目录。中文字符来源为 `index.html`、`main.js`、`vite.config.mjs` 和 `../common/i18n.js`。许可证随构建输出至 `/NOTICES.txt`。

## 功能与部署

保留 `#home`、`#demo`、`#versions`、`#faq` 和使用指南。五项演示在浏览器本地运行，使用示例数据。点名、表决和计时使用 `../common/` 中的共享逻辑。切换演示时倒计时继续运行。

官网由独立的 `console-lite-site` Worker 提供静态资源，线上配置在 `../cloudflare/site/cloudflare.config.ts`，本地预览使用 `wrangler.jsonc`。先发布会议服务并验证 `meet.consolelite.org/api/health` 和兼容路由 `consolelite.org/api/*`，再发布官网路由 `consolelite.org/*`。发布后复核两个健康接口。官网无需绑定会议数据、R2 或 Durable Objects。

安装包由 GitHub Releases 分发。选择客户端后可下载 Windows x64 的 EXE、Apple 芯片 Mac 或 Intel Mac 的 DMG，也可打开对应版本的发行页选择 ZIP。

安装包名称与大小来自 `release.json`。正常构建仅使用本地清单。发布新桌面版后，用有读取权限的 GitHub CLI 运行 `npm run update:site-release` 并检查变更。该命令会确认最新稳定版有六个完整的安装包，兼容 v2.1.0 和后续带 `-2` 的文件命名。将更新后的清单随官网一同发布。清单只包含仓库名、版本、文件名和大小。

Cloud v2.1.0 会向服务器请求会议界面。新版会议服务只提供 API，需要使用已内置界面的 Cloud 客户端。在切换服务器前，先发布配套客户端，更新清单并确认可以连接。下载窗口针对 v2.1.0 提示此限制。

在 `modern/` 目录使用 Node.js 24 或更高版本。初次构建执行 `npm ci` 和 `npm ci --prefix cloudflare`。

| 命令 | 用途 |
| --- | --- |
| `npm run build:site` | 生成 `dist/site/`，含本地字体、图片、许可证和六个安装包链接 |
| `npm run dev:site` | 重新构建并启动本地 Workers 服务 |
| `npm run test:site` | 构建后可用 Playwright 检查导航、演示、截图预览和下载选项。可用 `CONSOLE_LITE_BROWSER` 指定浏览器可执行文件 |
| `npm run deploy:site -- --dry-run` | 重新构建并预演官网发布，不切换线上流量 |
| `npm run deploy:site` | 使用当前 Cloudflare 账户构建并发布官网 |
