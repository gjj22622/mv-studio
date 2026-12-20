---
name: flow-shots
description: 用 Google Flow 批次生片時的「台帳＋閘門＋驗收」助手。管鏡頭清單、提示詞檢查、點數預算、首支試打閘門、防重複扣點、下載入庫驗收（SHA-256、片長、畫幅、黑邊、音軌）、接觸表與導演裁決。不登入 Google、不呼叫 Flow、不代按扣點。觸發：「/flow-shots」「Flow 生片」「批次生片」「生片台帳」「這支送過了嗎」「點數用多少了」「入庫驗收」「出接觸表」。
trigger: /flow-shots
---

# /flow-shots — Flow 生片台帳

一集影片常有二、三十支鏡頭要在 Google Flow 生成。最貴的錯有三種：**重複送出多扣點**、**下載檔拿錯鏡頭**、**黑邊或片長不對到合成才發現**。這個 skill 用一支零依賴 CLI（`scripts/flowctl.mjs`）把這三件事擋在前面。

## 分工（先講清楚）

| 誰 | 做什麼 |
|---|---|
| `flowctl` | 檢查提示詞與參數、算預算、決定「這支現在能不能送」、驗收下載檔、出接觸表、記帳 |
| 操作者本人 | 登入 Flow、在網頁上設定參數、**按生成與扣點確認**、回報餘額、目檢接觸表 |
| AI 助手 | 跑 `flowctl`、把操作卡念給操作者或照卡在操作者看著的瀏覽器裡填參數；遇到扣點確認、使用權聲明、人機驗證一律停下交給本人 |

`flowctl` 不碰帳號、Cookie、Flow 的網路介面。它只讀寫專案資料夾裡的三個檔：`flow-shots.json`（鏡頭清單，人寫）、`flow-state.json`（現況，工具寫）、`flow-events.jsonl`（流水帳，只增不改）。

## 需求

Node.js 22 以上、`ffmpeg` 與 `ffprobe` 在 PATH 上。不需要 `npm install`。

```bash
alias flowctl='node ~/tools/mv-studio/skills/flow-shots/scripts/flowctl.mjs'
```

## 流程

```bash
cd <這一集的專案資料夾>
flowctl init                       # 建立 flow-shots.json 範本，填入鏡頭
flowctl lint                       # 提示詞必加字句、禁用字句、開始影格檔是否存在

# ── 首支試打 ──
flowctl submit S01 --dry-run       # 印操作卡與閘門結果，不記錄
flowctl submit S01 --balance 1200  # 記錄送出（1200＝送出前 Flow 顯示的餘額）
#   → 操作者在 Flow 照操作卡設定並按生成
flowctl ingest S01 ~/Downloads/xxx.mp4 --balance 1190   # 搬入 flow_clips/S01.mp4 並驗收
flowctl sheet                      # 出接觸表
flowctl review S01 pass            # 導演目檢通過 → 才開放其他鏡頭

# ── 批次推進（每支重複 submit → ingest）──
flowctl status                     # 隨時看進度、點數、下一支
```

## 它會擋下什麼

| 時機 | 擋下的情況 |
|---|---|
| `submit` | 提示詞缺必加字句或含禁用字句；開始影格檔不存在；**這支已送過**（重送會重複扣點）；**首支還沒驗收通過**就想送第二支；累計點數超過 `budget.maxCredits`；距離上一支送出不到 `budget.minIntervalSec` 秒 |
| `ingest` | 檔案和別支鏡頭（或這支的上一版）SHA-256 相同（拿錯下載檔）；片長、畫幅、解析度不符；該無聲卻有音軌；片中偵測到黑邊；送出前後餘額差與報價不一致 |
| `review pass` | 技術驗收未過的鏡頭（要放行須 `--force --note 原因`） |

## 三個容易出事的情境

**送出後不確定有沒有成功**（網頁卡住、斷線）：不要重送。

```bash
flowctl resolve S07 unknown --note "按下後頁面轉圈 2 分鐘"
# 到 Flow 圖庫與點數紀錄查清楚，再擇一：
flowctl resolve S07 sent        # 其實有送出 → 等成品後 ingest
flowctl resolve S07 not-sent    # 確定沒送出、沒扣點 → 退回待送
```

**導演退件要重生**：`flowctl review S07 reject --note "臉中途換人"` → `flowctl submit S07 --retry`。新成品存成 `S07_v2.mp4`，舊版保留；點數累計兩次。

**報價和 Flow 畫面不一樣**：先停。改 `flow-shots.json` 裡該支的 `credits`（或 `defaults.credits`）成畫面上的數字，重跑 `submit --dry-run` 確認預算還夠，再送。

## `flow-shots.json` 欄位

`defaults` 是每支鏡頭的共用設定，單支可覆寫任何一項。

| 欄位 | 說明 |
|---|---|
| `budget.maxCredits` | 這一集的點數上限 |
| `budget.minIntervalSec` | 兩次送出的最短間隔（秒），避免送太密 |
| `defaults.mode`／`model`／`aspect`／`resolution`／`durationSec`／`silent` | 操作卡上要在 Flow 設定的參數，也是入庫驗收的標準 |
| `defaults.credits` | 每支報價點數（以 Flow 畫面為準） |
| `lint.mustInclude`／`mustNotInclude` | 提示詞必加／禁用字句（不分大小寫） |
| `dirs.clips`／`dirs.sheets` | 成品夾、接觸表夾（預設 `flow_clips`、`sheets`） |
| `shots[].id`／`prompt`／`startFrame` | 鏡頭編號、提示詞、開始影格圖檔（相對專案資料夾） |

## 已知限制

- 黑邊偵測只取片中 8 格，且要「上下」或「左右」兩側同時有黑條才算；單側留暗（留給圖卡的空間）不算。四周都很暗的鏡頭仍可能誤判，以接觸表目檢為準。
- 接觸表沒有在圖上印編號，對照表印在終端機並存成同名 `.json`。
- 畫風一致、臉有沒有換人、有沒有亂字，工具看不出來，一定要人目檢。
- 餘額是操作者回報的數字；同時有別的裝置在用同一帳號時，差額會不準。

## 測試

```bash
node --test skills/flow-shots/test/flowctl.test.mjs
```

## 設計參考

「先預演再送出、設點數上限、結果不明先查不重送、成品算雜湊核對」這幾個做法參考自 Toolsai/Google-Flow-CLI 的公開文件。本工具為獨立撰寫，未使用其程式碼，也不採用它直接向 Flow 網站送出生成請求的做法。
