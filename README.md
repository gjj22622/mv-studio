# 🎬 MV Studio

**跨平台（Windows / macOS / Linux）零依賴 AI MV 剪輯工作台**  
靈感源自 [robbietilton/Editroom](https://github.com/robbietilton/Editroom) · **Node 24 原生 TypeScript · 0 npm 依賴 · WebGL2 × 3D LUT 即時調色 · FFT 節拍對點 · 原生 MCP Server**

![MV Studio Interface](docs/screenshot.png)

---

## ✨ 為什麼做 MV Studio？

[Editroom](https://github.com/robbietilton/Editroom) 證明了一款極輕量、原生整合 AI Agent（MCP）與節拍偵測的剪輯軟體能帶來多流暢的創作體驗，唯獨它僅支援 macOS Apple Silicon。

**MV Studio** 把這套極簡高效與 AI 協作哲學帶到 **Windows / macOS / Linux 全平台**，並專為 **音樂錄影帶（MV）與短影音雙畫幅製程** 打造專屬能力：

- **🪶 極致輕量、零 `npm install`**：整個後端採 Node 24 原生 TypeScript 執行，前端採純 Vanilla JS + WebGL2 + Canvas，clone 下來免裝任何套件即可秒開。
- **📱↔🖥️ 9:16 × 16:9 雙畫幅同軌連動**：同一條時間軸成對綁定直式（Shorts / Reels / TikTok）與橫式（YouTube / 寬銀幕）素材，一鍵切換預覽並個別匯出廣播級成片。
- **🎨 WebGL2 × 17³ `.cube` 3D LUT 像素一致調色**：前端 WebGL2 著色器與後端自動烘焙的 Adobe `.cube` 3D LUT 共用同一套調色數學，內建 10 種電影色票（冷藍、暖琥珀、史詩金輝、慶典紅金、青橙電影、底片暖調等），即時預覽與 FFmpeg 輸出色彩同步。
- **🥁 內建 FFT 節拍與小節偵測 + 一鍵對拍快剪**：移植 Editroom 的 22050Hz 頻譜通量節拍演算法，自動分析歌曲 BPM、小節第一拍（Downbeat）與高解析波形；支援時間軸**拍點吸附**與**每 2/4/8 拍自動對拍排鏡**。
- **🛡️ MV 導演專屬防呆儀表板**：即時偵測相鄰重複鏡頭、非回放區重複鏡頭與主打鏡頭佔比，並內建**重擊 2 格白閃／金閃**與**雙層＋拼音動態字幕**（支援禁用錯字自動攔截）。
- **🤖 原生 Streamable HTTP MCP Server（24 個原子工具）**：Antigravity / Claude Code / Codex 可直接透過 `http://127.0.0.1:47920/mcp` 檢視 **4 欄帶時間戳接觸表（Contact Sheet）**、抽幀驗收、換鏡、調色、對拍重剪、改字幕與算圖，前端同步顯示**浮動 AI 副導游標**，且每一步都能 `Ctrl+Z` 一鍵復原。
- **🎞️ 專業交付**：25fps 整數影格鎖定 H.264 MP4（支援全片與 In/Out 30s/60s 短版裁切、`-14 LUFS` 響度標準化）與 **FCPXML 1.10**（相容 DaVinci Resolve / Final Cut Pro）。

---

## 🚀 30 秒快速啟動（Quick Start）

### 環境需求
- **Node.js 24+**（支援原生執行 `.ts`，無需任何建置工具）
- **FFmpeg**（系統 `PATH` 可呼叫 `ffmpeg` 與 `ffprobe`）

### Windows 使用者
1. 若尚未安裝 Node 24 或 FFmpeg，以 PowerShell 執行一鍵安裝腳本：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install-windows.ps1
   ```
2. 直接雙擊 **`start.bat`**（或在終端機執行 `npm start`），瀏覽器會自動打開 `http://127.0.0.1:47920`。

### macOS / Linux 使用者
```bash
# macOS 安裝環境
brew install node ffmpeg

# 啟動 MV Studio（自動開啟瀏覽器）
chmod +x start.command
./start.command
# 或直接執行
npm start
```

> **首次啟動自動建立 120 BPM 雙畫幅示範 MV**：即使手邊還沒準備歌曲與鏡頭，首次啟動會自動用 FFmpeg 於數秒內生成 16 秒 120 BPM 示範音軌與 4 組 9:16/16:9 動態漸層素材，讓你立刻體驗調色、對拍快剪、字幕與匯出！

### 常用啟動參數
```bash
npm start      # 一般啟動（自動載入最近專案；全新環境自動生成示範 MV）
npm run demo   # 強制載入內建 120 BPM 示範 MV
npm run lan    # 區網分享模式（0.0.0.0:47920，同 Wi-Fi 同事可連線審片；/mcp 仍鎖定本機安全迴路）
```

---

## 📂 如何剪自己的 MV？

點擊頂部 **`＋新 MV`** 提供兩種建案模式：
1. **選取本機檔案（推薦）**：直接點選一首 `.mp3`/`.wav` 歌曲與多支 `.mp4`/`.mov`/`.png`/`.jpg` 鏡頭（若同時提供同檔名的 16:9 鏡頭將自動成對綁定），系統立即計算 BPM 並依小節自動排好初剪。
2. **指定本機資料夾（零複製模式）**：直接貼上本機音檔與鏡頭資料夾絕對路徑，適合數 GB 大型素材庫，不複製任何檔案。

在剪輯過程中，也可隨時**把影片或圖片拖拉進左側「媒體庫」**或點 **`＋匯入`** 即時加鏡。

---

## 🤖 連接 AI 剪輯副導（MCP 設定）

MV Studio 內建符合規範的本機迴路 **Streamable HTTP MCP Server**（僅接受 `127.0.0.1` 連線）。在 Antigravity、Claude Code、Codex 或其他 MCP 客戶端加入：

```json
{
  "mcpServers": {
    "mv-studio": {
      "url": "http://127.0.0.1:47920/mcp"
    }
  }
}
```

### 已開放的 24 個原子 MCP 工具
| 類別 | 工具名稱 |
| :--- | :--- |
| **檢視與視覺 QA** | `get_project` · `list_media` · `get_beats` · `look_at_media`（4 欄接觸表 JPEG）· `get_frame`（單幀 JPEG）· `list_looks` |
| **時間軸剪輯** | `add_clip` · `update_clip` · `split_clip` · `delete_clips` · `set_grade` · `cut_to_beats` |
| **字幕與標記** | `list_subtitles` · `upsert_subtitle` · `delete_subtitle` · `set_marker` · `delete_marker` |
| **控制、歷史與算圖** | `set_aspect` · `set_in_out` · `seek` · `undo` · `redo` · `export_video`（MP4 / FCPXML）· `export_status` |

連線後可直接對你的 AI 代理下達指令，例如：
> 「先呼叫 `get_beats` 與 `look_at_media` 看完所有鏡頭，把 0:30–1:00 副歌依每 4 拍重剪、套用 `epic_gold` 色票並在每個重拍加 2 格金閃，最後檢查不能有任何相鄰重複鏡頭。」

---

## 🧠 給 AI 用的 Skill（團隊版）

`skills/mv-studio/` 是給 Claude Code、Codex 等 AI 的使用手冊，裝好後對 AI 說「用 MV Studio 剪這支片」即可：

```bash
cp -r skills/mv-studio ~/.claude/skills/   # Claude Code
cp -r skills/mv-studio ~/.codex/skills/    # Codex
```

- `SKILL.md`：兩種用法（音樂 MV 對拍＋雙畫幅；長錄影精華版）、已知限制、交付前檢查
- `scripts/mvctl.mjs`：零依賴控制 CLI（啟動、建案、MCP 工具、算圖）
- `recipes/lecture_cut.py`：上課／講座／會議錄影挑段落剪精華（先串原聲，再讓每個鏡頭對回原錄影同一秒）

### Flow 生片台帳（`skills/flow-shots/`）

剪輯之前、在 Google Flow 批次生片階段用的零依賴 CLI：提示詞檢查、點數預算、首支試打閘門、防重複扣點、下載入庫驗收（SHA-256／片長／畫幅／黑邊／音軌）、接觸表與導演裁決。它不登入 Google、不呼叫 Flow、不代按扣點。用法見 `skills/flow-shots/SKILL.md`。

## ⌨️ 快捷鍵一覽

| 快捷鍵 | 功能 |
| :--- | :--- |
| `Space` | 播放 / 暫停 |
| `←` / `→` | 前進 / 後退 1 影格（按住 `Shift` 為 ±1 秒） |
| `S` | 於播放頭切分鏡頭（自動吸附拍點） |
| `I` / `O` | 設定時間軸入點（In）/ 出點（Out） |
| `Delete` / `Backspace` | 刪除目前選取鏡頭 |
| `Ctrl+Z` / `Ctrl+Y` | 還原 / 重做（最多 100 步） |
| 點擊媒體庫素材 | 一鍵替換目前選中鏡頭（保留時間軸長度與調色） |
| 雙擊媒體庫素材 | 於播放頭插入新鏡頭 |
| 拖曳鏡頭邊緣 | 即時微調鏡頭起點／時長（自動吸附 BPM 拍點） |

---

## 🏗️ 系統架構

```mermaid
flowchart LR
    UI["瀏覽器 NLE 介面\nVanilla JS + WebGL2 + Canvas"] <-->|"REST + SSE + Range 串流"| Server["Node 24 原生 TS 引擎\n(零 npm 依賴 · :47920)"]
    Agent["AI Agent\n(Antigravity / Claude Code / Codex)"] <-->|"Streamable HTTP /mcp"| Server
    Server --> Beats["FFT 節拍與波形引擎"]
    Server --> LUT["17³ .cube 3D LUT 生成器"]
    Server --> FFmpeg["本機 FFmpeg 8.x\nMP4 / ASS / Contact Sheet / FCPXML"]
```

---

## 📄 授權條款

採用 [MIT License](LICENSE) 開源釋出。歡迎 Fork、改造成你的專屬音樂影像與短影音工作流！
