# Third-Party Notices

本專案為個人自製之 Antigravity 模型用量監控與繁體中文化整合修復工具。

其中 `l10n/` 目錄所收錄之台灣繁體中文字典與介面翻譯引擎核心來自開源社群專案：
- **atonnyshen/antigravity2-TW**（`https://github.com/atonnyshen/antigravity2-TW`）
- 授權條款：MIT License（詳見 `l10n/LICENSE`）

感謝上游開源維護者與社群貢獻者對台灣繁體中文化字庫的持續維護！
本專案對 `l10n/src/preload_runtime.js` 之 `CODE_ISOLATION_SELECTOR` 補充了 `#agy-quota-bar-host, #agy-quota-bar-popover, [data-agy-quota-bar]` 隔離規則，以確保繁中翻譯與自製右上角用量監控元件和平共存。
