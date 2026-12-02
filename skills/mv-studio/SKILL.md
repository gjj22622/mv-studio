---
name: mv-studio
description: 用 MV Studio（Jacky 自製、Node 24 零依賴的 AI 剪輯工作台）讓 AI 幫你剪片。兩種用法：①音樂 MV／短影音：音樂＋多支素材，自動抓節拍排鏡、調色、雙層字幕，同時出 9:16 與 16:9；②長錄影精華版：上課錄影、講座、會議、螢幕錄影挑段落接成精華，保留原聲並加章節字幕。AI 透過 API／MCP 排鏡、抽幀看畫面、算圖，人可開網頁預覽接手。觸發：「/mv-studio」「用 MV Studio」「剪 MV」「對拍快剪」「剪 9:16 與 16:9」「剪上課錄影精華」「把錄影剪成精華版」「幫我剪這支片」。
trigger: /mv-studio
---

# /mv-studio — 團隊版使用手冊

MV Studio 是一個在**你自己電腦上跑**的剪輯工作台（網頁介面 `http://127.0.0.1:47920`）。它的特色是 **AI 可以直接操作時間軸**：排鏡、換鏡、調色、上字幕、抽一格畫面來看、算圖，全部用指令完成；每一步都能復原，人隨時能打開網頁看、自己拖拉微調。

原始碼：https://github.com/gjj22622/mv-studio（公開）

---

## 0. 先判斷該不該用

| 適合 | 不適合（建議用你原本的剪輯軟體） |
|---|---|
| 想讓 AI 幫你挑鏡、排鏡、批次重剪 | 需要逐格手調、複雜轉場、多軌混音、配音壓低背景樂 |
| 音樂 MV、對拍快剪、要同時出直式＋橫式 | 片段要各自保留原聲又要疊配樂（目前只有一條音軌） |
| 長錄影挑段落做精華（上課、講座、會議） | 字幕要逐句精準對嘴（它的字幕適合章節標題、歌詞） |
| 想在沒有剪輯軟體授權的電腦上剪 | 要 GPU 加速快速算圖（它用 CPU 重新編碼，21 分鐘片約 25 分鐘） |

---

## 1. 安裝（每台電腦一次）

需要：**Node.js 24+**、**FFmpeg**（`ffmpeg`、`ffprobe` 要在 PATH 上）、git。剪錄影精華還要 Python 3。

```bash
git clone https://github.com/gjj22622/mv-studio.git ~/tools/mv-studio
# Windows 沒裝 Node／FFmpeg：powershell -ExecutionPolicy Bypass -File ~/tools/mv-studio/install-windows.ps1
```

把本 skill 裝給你的 AI（擇一或全裝）：

```bash
# Claude Code
cp -r ~/tools/mv-studio/skills/mv-studio ~/.claude/skills/
# Codex
cp -r ~/tools/mv-studio/skills/mv-studio ~/.codex/skills/
# 其他支援 skills 的 AI
cp -r ~/tools/mv-studio/skills/mv-studio ~/.agents/skills/
```

以下 `<MVCTL>` 代表本 skill 資料夾裡的 `scripts/mvctl.mjs`，`<RECIPE>` 代表 `recipes/lecture_cut.py`。

啟動（已在跑會直接回 READY）：

```bash
node <MVCTL> ensure
```

---

## 2. 用法 A：音樂 MV／短影音

1. **建案**（只讀素材路徑，不複製大檔；會自動抓節拍並排好初剪）
   ```bash
   node <MVCTL> scan .                     # 找出音檔和素材資料夾
   node <MVCTL> init --name "專案名" --audio <音檔> --dir9 <直式素材夾> [--dir16 <同檔名的橫式素材夾>] --beats 4
   ```
   只有一種畫幅就省略 `--dir16`。
2. **先看畫面再剪，不要盲剪**
   ```bash
   node <MVCTL> mcp get_beats                                   # BPM、重拍時間
   echo '{"assetId":"S01","frames":8,"aspect":"9:16"}' | node <MVCTL> mcp look_at_media --stdin --save-image qa/cs_S01.jpg
   ```
   用你的讀圖能力打開接觸表，挑乾淨的入點 `sourceStart`。
3. **排鏡、調色、字幕**（`node <MVCTL> mcp <工具> --stdin`）
   - `cut_to_beats`：每 2／4／8 拍自動換鏡
   - `add_clip`／`update_clip`／`split_clip`／`delete_clips`：精調入點、速度、縮放、淡入淡出、`flash`（white／gold 兩格閃）
   - `set_grade`：10 種調色 `none` `cold` `warm` `epic_gold` `bright_red` `desat` `warm_film` `teal_orange` `cool_night` `mono`
   - `upsert_subtitle`：`zh` 單層、`tw` 雙層＋拼音、`classical` 金色、`echo1`／`echo2` 大字迴響
   - 改錯了：`undo`／`redo`
4. **驗收**：`get_project` 看 `telemetry`（相鄰重複鏡頭、主鏡佔比）；`get_frame` 抽查開頭、重拍、結尾，直式橫式各看。
5. **算圖並存回你的專案**
   ```bash
   node <MVCTL> export --aspect 9:16 --range full --lufs --out ./output/成片_9x16.mp4
   node <MVCTL> export --aspect 16:9 --range full --lufs --out ./output/成片_16x9.mp4
   node <MVCTL> fcpxml --aspect 16:9 --out ./output/成片.fcpxml   # 要丟 DaVinci／Final Cut 精修時
   ```

---

## 3. 用法 B：長錄影精華版（上課、講座、會議、螢幕錄影）

> **一定要懂的一件事**：MV Studio 整片只有**一條獨立音軌**，鏡頭本身不帶聲音（因為它是為「音樂配畫面」設計的）。所以剪講話的影片，要先把每段原聲串成一條音軌，再讓每個鏡頭對回原錄影同一秒。`<RECIPE>` 會幫你做完這件事。

1. **找段落**（最花時間的一步，照這個順序最快）
   - **先找現成的時間線索**：有沒有互動系統的作答紀錄、聊天室、投影片翻頁紀錄、已經做好的逐字稿（`.srt`）？把它們的時間換算成錄影時間，就知道每個重點在第幾分鐘。**動手前先把專案資料夾翻完整**，常常逐字稿早就有了。
   - 做縮圖總表確認畫面：
     ```bash
     ffmpeg -i 錄影.mp4 -vf "fps=1/20,scale=384:-1,drawtext=text='%{pts\:hms}':x=4:y=4:fontsize=18:fontcolor=yellow:box=1:boxcolor=black,tile=6x5" -vsync vfr sheet_%02d.jpg
     ```
   - 用逐字稿把每段起訖對到**一句話的開頭和結尾**，不要切在句子中間。沒有逐字稿而要自己轉錄時，CPU 轉 2 小時音檔很慢，只轉候選段落就好。
2. **寫 `segments.json`**（秒數＝原錄影秒數，`title` 有寫才出章節字幕）
   ```json
   [
     {"s": 1040, "e": 1122.4, "title": "第 0 關｜試玩"},
     {"s": 2038, "e": 2140,   "title": "第 1 關結果"},
     {"s": 2876, "e": 3002}
   ]
   ```
3. **建案排鏡**
   ```bash
   node <MVCTL> ensure
   python <RECIPE> segments.json 錄影.mp4 --name "課程精華版"
   ```
4. **驗收，再算圖**
   ```bash
   node <MVCTL> export --aspect 16:9 --range full --lufs --out ./output/精華版.mp4
   ffmpeg -i ./output/精華版.mp4 -vf "fps=1/20,scale=384:-1,tile=8x8" -frames:v 1 成片總表.jpg
   ```
   **一定要看成片本身**，不要只看流程跑完沒。逐項檢查：每段開頭有沒有剪掉關鍵瞬間（例如揭曉前一秒就切掉）、結尾有沒有跳到別的畫面、字幕有沒有蓋到畫面上的數字、挑兩段聽聲音和畫面對不對得上。

---

## 4. 已知限制與踩雷（2026-12 實戰整理）

| 狀況 | 原因 | 怎麼辦 |
|---|---|---|
| 建案回 HTTP 500「stdout maxBuffer length exceeded」 | 舊版只能分析約 12 分鐘音軌 | `git pull` 更新到 2026-12-02 之後的版本（已放寬到約 3.4 小時） |
| 錄影精華版沒有聲音或聲音錯位 | 鏡頭不帶聲音，只吃專案音軌 | 用 `<RECIPE>`，它會先串好原聲 |
| 章節字幕蓋到投影片底部的數字 | 預設字幕位置在下方偏上 | `<RECIPE>` 已把章節字幕移到左下角最底一條；自己下字幕可在文字前加 `{\an1\pos(36,1068)\fs38}` |
| 自己測字幕時第一格看不到字 | 字幕有 55 毫秒淡入，第 0 格是透明的 | 抽第 1 秒以後的畫面來看 |
| Windows 上測字幕完全沒出現 | 部分 FFmpeg 版本缺字型設定（Fontconfig error） | 用正式算圖結果判斷，或換有字型設定的 FFmpeg |
| 建案時自動初剪亂排 | 自動初剪照音樂節拍切 | 錄影精華版不需要，`<RECIPE>` 會刪掉 |
| 素材夾裡其他影片也被匯進來 | 建案會掃整個素材資料夾 | 用 `add-media` 單獨加入，或 `<RECIPE>`（它用空資料夾建案） |
| 算圖很久 | 每個鏡頭用 CPU 高畫質重新編碼 | 交給閒置的電腦跑；算完再抽查 |

---

## 5. 交付前檢查

- [ ] 規格對（`ffprobe` 看解析度、片長）
- [ ] 成片總表看過：每段起訖乾淨、沒有跳頁、字幕沒蓋到重點
- [ ] 挑兩段聽：聲音和畫面同步、接點沒有爆音
- [ ] 畫面裡有學員名字、作品或客戶資料時，公開前先問負責人
- [ ] 成片存在專案資料夾，不是只留在 MV Studio 的 `exports/`
