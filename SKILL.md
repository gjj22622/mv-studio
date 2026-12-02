---
name: mv-studio
description: 跨專案呼叫本機 MV Studio（Node 24 零依賴 AI MV 與短影音剪輯工作台），直接在目前專案資料夾內零複製掃描音檔與雙畫幅（9:16／16:9）素材、自動 FFT 節拍分析、接觸表看圖選鏡、對拍快剪、WebGL2×3D LUT 調色、雙層字幕、抽幀驗收並將 MP4／FCPXML 輸出回當前專案資料夾。適用於 Antigravity、Claude Code、OpenAI Codex／ChatGPT CLI 與支援 MCP 的 AI。觸發時機：使用者說「/mv-studio」「用 MV Studio」「用 mv studio 剪」「剪 MV」「對拍快剪」「剪副歌精華」「剪 9:16 與 16:9」「幫我剪這支片」。
trigger: /mv-studio
---

# /mv-studio — 跨專案 AI 剪輯工作台 Skill

讓任何 AI（**Antigravity / Claude Code / OpenAI Codex / ChatGPT / Cursor**）在**任意專案資料夾（`cwd`）**內，直接調度本機 **MV Studio** 完成選鏡、對拍剪輯、電影調色、雙層字幕、視覺抽幀驗收與廣播級算圖。

> **核心原則**：
> 1. **零複製讀素材**：直接讀取當前專案資料夾內的絕對路徑，不把數 GB 影片搬進 MV Studio。
> 2. **成片回存當前專案**：算圖完成後自動複製回當前專案的交付資料夾（例如 `./output/` 或使用者指定路徑）。
> 3. **雙通道皆可用**：已掛載 `mv-studio` MCP 時直接呼叫原生 MCP 工具；未掛載 MCP 時直接執行本 Skill 附帶的零依賴工具 `scripts/mvctl.mjs`，免改任何設定即可開工（連接觸表與抽幀圖片都能直接落檔檢視）。

---

## 0. 工具定位（跨 AI 通用）

- **控制工具路徑**：與本 `SKILL.md` 同層的 `scripts/mvctl.mjs`（以下簡稱 `<MVCTL>`，依目前 AI 載入本檔的實際目錄替換）：
  - Antigravity：`C:\Users\gjj22\.gemini\config\skills\mv-studio\scripts\mvctl.mjs`
  - Claude Code：`C:\Users\gjj22\.claude\skills\mv-studio\scripts\mvctl.mjs`
  - OpenAI Codex：`C:\Users\gjj22\.codex\skills\mv-studio\scripts\mvctl.mjs`
  - 通用標準（`.agents`）：`C:\Users\gjj22\.agents\skills\mv-studio\scripts\mvctl.mjs`
- **MV Studio 引擎路徑自動解析順序**（由 `mvctl.mjs` 自動處理，無需寫死）：
  1. `$MV_STUDIO_HOME` / `%MV_STUDIO_HOME%`
  2. `~/tools/mv-studio`
  3. `C:\Users\gjj22\OneDrive\TBSA理事長機器人\TBSA_2027年度企劃案\90_共用工具\MVStudio`
  4. 新電腦若皆無，執行 `node <MVCTL> ensure --clone` 自動從 `https://github.com/gjj22622/mv-studio.git` 取得（零 `npm install`）。
- **環境需求**：Node.js 24+、系統 `PATH` 可呼叫 `ffmpeg` 與 `ffprobe`。

---

## 1. 標準跨專案剪輯閉環（6 步驟）

在**使用者的專案資料夾（`cwd`）**內依序執行：

### Step 1：確認並啟動 MV Studio（預設 `:47920`）
```bash
node "<MVCTL>" ensure
```
- 已在執行會直接回傳 `READY`；未啟動會在背景拉起並等到 HTTP 200。
- 多專案同時剪輯互不干擾時，所有指令加上 `--port 47921` 即可另起獨立實例。

### Step 2：掃描當前專案資料夾的音檔與素材
```bash
node "<MVCTL>" scan .
```
- 自動找出 `.mp3/.wav/.m4a` 主音軌與 `.mp4/.mov/.png/.jpg` 素材資料夾，並依資料夾命名自動辨識 `9x16`、`16x9` 或單一畫幅，回傳 `suggestion`。
- 若使用者已明確指定音檔或資料夾，直接沿用使用者指定路徑。

### Step 3：零複製建立 MV 專案（自動 FFT 節拍分析＋初剪）
```bash
node "<MVCTL>" init \
  --name "<專案名稱>" \
  --audio "<音檔絕對路徑>" \
  --dir9 "<主素材或 9:16 資料夾路徑>" \
  --dir16 "<16:9 同名配對資料夾路徑（選填）>" \
  --beats 4
```
- 僅有單一畫幅時省略 `--dir16`，系統會讓 `9:16` 與 `16:9` 自動共用素材。
- 若需臨時補匯入單一支鏡頭或封面圖：
  ```bash
  node "<MVCTL>" add-media --file "<檔案絕對路徑>" --aspect 9:16
  ```
- 若要切回先前建過的專案：先跑 `node "<MVCTL>" projects`，再跑 `node "<MVCTL>" load <projectId>`。

### Step 4：先看畫面再剪輯（禁止盲剪！）
在排鏡或換鏡前，必先查節拍並**實際看過素材畫面**：
```bash
# 查看專案總覽、鏡頭清單與健康度（防重複／主鏡佔比）
node "<MVCTL>" mcp get_project

# 取得 BPM、小節第一拍與高能量重拍時間點
node "<MVCTL>" mcp get_beats

# 產出單一素材的 4 欄帶時間戳接觸表 JPEG（先看懂畫面再挑 sourceStart）
node "<MVCTL>" mcp look_at_media --args-file args.json --save-image .mvstudio_qa/cs_S01.jpg
```
> **Windows PowerShell 傳 JSON 技巧**：PowerShell 容易吃掉單行引號，呼叫帶參數的 `mcp` 工具建議用 `--stdin` 或 `--args-file`：
> ```powershell
> '{"assetId":"S01","frames":8,"aspect":"9:16"}' | node "<MVCTL>" mcp look_at_media --stdin --save-image .mvstudio_qa/cs_S01.jpg
> ```
> 接著立刻用 AI 自身的圖片讀取工具開啟 `SAVED_IMAGE=...` 檢視鏡頭內容，挑出最乾淨、無穿幫的 `sourceStart`。

### Step 5：對拍排鏡、調色與動態字幕
透過原生 MCP 工具或 `node "<MVCTL>" mcp <toolName> --stdin` 精修：
- **對拍快剪**：`cut_to_beats`（`start`, `end`, `beatsPerCut`: `2|4|8`, `assetIds`, `look`, `flashOnDownbeat`）
- **單鏡精調**：`add_clip` / `update_clip`（`assetId`, `start`, `duration`, `sourceStart`, `speed`, `zoom`, `fadeIn`, `fadeOut`, `flash`: `"none"|"white"|"gold"`）/ `split_clip` / `delete_clips`
- **純黑屏息**：`add_clip` 傳 `assetId: "BLACK"`
- **電影調色（WebGL2 × 17³ `.cube` 3D LUT 像素一致）**：`set_grade`
  - 10 種內建色票 (`look`)：`none`、`cold`、`warm`、`epic_gold`、`bright_red`、`desat`、`warm_film`、`teal_orange`、`cool_night`、`mono`
- **動態字幕**：`upsert_subtitle`（`kind`: `"zh"` 單層 | `"tw"` 雙層＋拼音 | `"classical"` 金色合唱 | `"echo1"` | `"echo2"`）
- **短版區間裁切**：`set_in_out`（例如副歌精華 30s：`{"inPoint": 45.2, "outPoint": 72.8}`；全片傳 `null`）
- **隨時可復原**：每次修改都會進 100 步 Undo 歷史（`undo` / `redo`），打開 `http://127.0.0.1:47920` 人類可即時預覽並接手微調。

### Step 6：視覺抽幀驗收 ＋ 算圖回存當前專案
1. **防呆檢查**：呼叫 `get_project` 檢查 `telemetry`，確認無相鄰重複鏡頭。
2. **雙畫幅視覺驗收**：於關鍵切點與重拍處呼叫 `get_frame` 擷取 `9:16` 與 `16:9` 實際畫面，用讀圖工具確認構圖、字幕位置與無異常畫面：
   ```powershell
   '{"time": 12.5, "aspect": "16:9"}' | node "<MVCTL>" mcp get_frame --stdin --save-image .mvstudio_qa/check_12s_16x9.jpg
   ```
3. **廣播級算圖並自動複製回當前專案**：
   ```bash
   # 輸出 9:16 直式（全片或 --range in_out 短版）
   node "<MVCTL>" export --aspect 9:16 --range full --lufs --out "./output/成片_9x16.mp4"

   # 輸出 16:9 寬銀幕
   node "<MVCTL>" export --aspect 16:9 --range full --lufs --out "./output/成片_16x9.mp4"

   # （選填）輸出 FCPXML 1.10 給 DaVinci Resolve / Final Cut Pro 精修
   node "<MVCTL>" fcpxml --aspect 16:9 --out "./output/成片_16x9.fcpxml"
   ```
   - 不需燒錄字幕時加上 `--no-subs`。
   - 算圖完清理暫存的 `.mvstudio_qa/`（若專案需保持乾淨），並向使用者回報本機成片路徑與 Web 預覽連結 `http://127.0.0.1:47920`。

---

## 2. 24 個原生 MCP 工具速查

若當前 AI 用戶端已註冊原生 MCP Server，可直接調用以下工具（無需透過 `mvctl.mjs`）：

```json
{
  "mcpServers": {
    "mv-studio": {
      "url": "http://127.0.0.1:47920/mcp"
    }
  }
}
```

| 分類 | 工具名稱 |
| :--- | :--- |
| **檢視與看圖 QA** | `get_project` · `list_media` · `get_beats` · `look_at_media` · `get_frame` · `list_looks` |
| **時間軸剪輯** | `add_clip` · `update_clip` · `split_clip` · `delete_clips` · `set_grade` · `cut_to_beats` |
| **字幕與標記** | `list_subtitles` · `upsert_subtitle` · `delete_subtitle` · `set_marker` · `delete_marker` |
| **畫幅／復原／輸出** | `set_aspect` · `set_in_out` · `seek` · `undo` · `redo` · `export_video` · `export_status` |

---

## 3. 安全與交付紅線

1. **絕對不修改或覆蓋原始素材**：MV Studio 以唯讀參考方式存取專案音檔與影片，算圖輸出務必寫到獨立檔名（例如 `./output/` 或 `./00_定稿成品/`）。
2. **成片必做視覺驗收**：交付 MP4 前至少抽查 3 個關鍵時間點（開頭、副歌重拍、結尾）的實際畫面，確認字幕無亂碼、無穿幫物件與畫幅無裁切異常。
3. **多專案隔離**：在切換專案或新建專案前，若上一部片尚未匯出，先確認是否需保留（所有專案狀態皆自動儲存於 `MVStudio/projects/*.mvproj.json`，隨時可用 `projects` + `load` 切回）。
