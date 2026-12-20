# Console Lite 的现代化验收基线

新版延续的是模联主席台：以委员会为工作单位，围绕席位与出席、发言名单、计时、文件、投票操作；投影是独立的现场画面。云端与本地版改变的是运行方式和多人协作范围。

> 注：下表中的原始旧版源码归档于 `legacy` 分支（提交 `13ef0b1`）；当前 `master` 分支仅保留新版工程与共享字体／图标资产。

| 旧版线索（`legacy` 分支） | 新版应保留的设计 |
| --- | --- |
| `controller/index.html`、`controller/frame.css`（基础样式已迁入 [`modern/local/base/frame.css`](../modern/local/base/frame.css)） | 白底、留白、轻量文字层级、以底栏承载主席台常用操作；底栏持续显示出席数和表决门槛 |
| `controller/views/home/home.html` | 用委员会名称作为主标题，让活跃发言名单、计时器和投票帮助主席判断会议进行到哪里 |
| `controller/views/seats/seats.html`、`shared/style/list.css`（基础样式已迁入 [`modern/local/base/list.css`](../modern/local/base/list.css)） | 一行一个席位、逐个标记出席；列表用左侧标记和字重区分进行中项目 |
| `projector/index.html`、`projector/styles/timer.css` | 白色投影画面、细字大号时间、灰色进度条，委员会名及出席信息在底部；发言名单突出当前与下一位 |
| [`fonts/fonts.css`](../fonts/fonts.css) | 保留 Roboto/Noto CJK 字形方向和 Material Icons；按实际使用打包资源，避免离线时依赖字体 CDN |

主席台和投影属于同一会议，但界面职责不同：主席可以编辑名单或准备下一项，投影只展示已发布内容。两版需要验证会议操作本身，例如“设置席位 → 点名 → 进入发言名单 → 推进发言 → 切投影”；界面截图与构建成功都不能代替流程验证。

旧版的席位拼音排序、多独立计时器、发言名单总计时/个人计时与拼音补全/拖拽/行内改名、多轮投票、PDF/Markdown 安全放映与原地覆盖替换/下载，以及旧版 LevelDB/tar 数据只读导入均已在两套新版中补齐并纳入自动化验收。
