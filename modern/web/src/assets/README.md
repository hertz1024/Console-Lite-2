# 浏览器字体与图标

`console-lite.png` 来自仓库共享资产 `images/icon_256x256.png`。`material.woff2` 来自 `fonts/material.woff2`。

两个 Roboto 子集来自仓库根目录共享字体 `fonts/Roboto-Thin.ttf` 和 `fonts/Roboto-Regular.ttf`。`CL Interface SC` 是从 `fonts/NotoSansCJKsc-Regular.otf` 提取的界面用字子集，采用独立字体名称。用户输入的未覆盖字符由系统字体补足。

已生成的 WOFF2 随代码提供。维护界面词汇后，如需更新子集，可在仓库根目录运行以下命令。

```sh
python -m pip install 'fonttools[woff]'
python modern/web/src/assets/subset_fonts.py
```
