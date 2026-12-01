// MV Studio 主伺服器（Node 24 原生 TypeScript · 零 npm 依賴 · 127.0.0.1:47920）
// 整合：SSR 工作台 UI · Range 零延遲影片串流 · 串流上傳 · REST API · SSE 即時推送 · Streamable HTTP MCP Server

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AspectMode, FlashType, MediaAsset, Project, SubtitleKind } from './schema.ts';
import { BUILTIN_LOOKS } from './color.ts';
import { ProjectStore } from './store.ts';
import {
  assembleMvProject,
  buildAssetFromFile,
  createBuiltinDemoProject,
  createNewMvProject,
} from './importer.ts';
import { ensureThumbnail, exportFcpxml, resolveAssetFile, runBroadcastExport } from './exporter.ts';
import { McpHandler } from './mcp.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STUDIO_ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.join(STUDIO_ROOT, 'projects');
const CACHE_DIR = path.join(STUDIO_ROOT, 'cache');
const EXPORTS_DIR = path.join(STUDIO_ROOT, 'exports');
const UPLOADS_DIR = path.join(STUDIO_ROOT, 'uploads');
const PUBLIC_DIR = path.join(STUDIO_ROOT, 'public');

const PORT = Number(process.env.PORT || 47920);
const LAN_MODE = process.argv.includes('--lan');
const HOST = process.env.HOST || (LAN_MODE ? '0.0.0.0' : '127.0.0.1');

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(EXPORTS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function checkFfmpeg(): void {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  } catch {
    console.error('[MV Studio] 錯誤：找不到 ffmpeg，請先安裝後重試：');
    console.error('  Windows: winget install Gyan.FFmpeg  （或執行 install-windows.ps1）');
    console.error('  macOS:   brew install ffmpeg');
    console.error('  Ubuntu:  sudo apt install ffmpeg');
    process.exit(1);
  }
}

function mimeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case '.mp4': return 'video/mp4';
    case '.mov': return 'video/quicktime';
    case '.webm': return 'video/webm';
    case '.mkv': return 'video/x-matroska';
    case '.mp3': return 'audio/mpeg';
    case '.wav': return 'audio/wav';
    case '.m4a': return 'audio/mp4';
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.css': return 'text/css; charset=utf-8';
    case '.js': return 'application/javascript; charset=utf-8';
    case '.json': return 'application/json; charset=utf-8';
    case '.fcpxml': return 'application/xml; charset=utf-8';
    default: return 'application/octet-stream';
  }
}

/** 支援 HTTP 206 Range 串流，讓瀏覽器影片與音軌零延遲任意秒數拖拉 */
function streamFileWithRange(req: http.IncomingMessage, res: http.ServerResponse, filePath: string): void {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('File not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const contentType = mimeFor(filePath);
  const range = req.headers.range;

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? Math.min(total - 1, parseInt(m[2], 10)) : total - 1;
    if (start >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': String(total),
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'public, max-age=3600',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function streamReqToFile(req: http.IncomingMessage, destPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const ws = fs.createWriteStream(destPath);
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    req.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', () => resolve(bytes));
    req.pipe(ws);
  });
}

function sanitizeSegment(name: string): string {
  return path.basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function loadMostRecentProject(): Project | null {
  const files = fs.readdirSync(PROJECTS_DIR).filter((f) => f.endsWith('.mvproj.json'));
  if (files.length === 0) return null;
  const loaded: Project[] = [];
  for (const f of files) {
    try {
      loaded.push(JSON.parse(fs.readFileSync(path.join(PROJECTS_DIR, f), 'utf8')) as Project);
    } catch {
      // skip invalid file
    }
  }
  if (loaded.length === 0) return null;
  loaded.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return loaded[0];
}

function renderSsrHtml(initialEnvelope: Record<string, unknown>): string {
  const looksJson = JSON.stringify(BUILTIN_LOOKS);
  const initJson = JSON.stringify(initialEnvelope).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>MV Studio — AI MV 剪輯工作台</title>
  <link rel="stylesheet" href="/public/style.css" />
</head>
<body>
  <div id="app">
    <!-- 頂部工具列 -->
    <header class="topbar">
      <div class="brand">
        <span class="brand-dot"></span>
        <strong>MV Studio</strong>
        <span class="badge-sub">WebGL2 · FFT Beat · MCP</span>
      </div>

      <div class="project-bar">
        <select id="projectSelect" title="切換專案"></select>
        <button id="btnLoadDemo" class="btn btn-ghost" title="載入 / 重建 120 BPM 雙畫幅示範 MV">🎬 示範 MV</button>
        <button id="btnNewProject" class="btn btn-ghost" title="選取本機檔案或資料夾建立新 MV">＋新 MV</button>
      </div>

      <div class="aspect-toggle" title="即時切換 9:16 直式與 16:9 寬銀幕成對素材">
        <button id="btnAspect916" class="seg-btn active">9:16 直式</button>
        <button id="btnAspect169" class="seg-btn">16:9 寬銀幕</button>
      </div>

      <div class="telemetry-hud" id="telemetryHud">
        <span class="hud-pill" id="hudShots">0 鏡</span>
        <span class="hud-pill hud-ok" id="hudDup">零重複 ✓</span>
        <span class="hud-pill hud-gold" id="hudFocus">主鏡 0%</span>
        <span class="hud-pill" id="hudBpm">BPM --</span>
      </div>

      <div class="topbar-actions">
        <button id="btnUndo" class="btn btn-icon" title="還原 (Ctrl+Z)">↶</button>
        <button id="btnRedo" class="btn btn-icon" title="重做 (Ctrl+Y)">↷</button>
        <button id="btnMcpInfo" class="btn btn-mcp" title="檢視 AI Agent MCP 連線設定">✦ MCP 就緒</button>
        <button id="btnExportModal" class="btn btn-primary">匯出成片</button>
      </div>
    </header>

    <!-- 中央三欄工作區：媒體庫 · 即時 GPU 預覽器 · 檢查器 -->
    <main class="workspace">
      <!-- 左側：成對雙畫幅媒體庫（支援拖拉新增素材） -->
      <aside class="panel media-panel" id="mediaPanel">
        <div class="panel-head">
          <div class="panel-head-row">
            <span>媒體庫 <small id="mediaCount"></small></span>
            <button id="btnAddMediaFiles" class="btn btn-ghost-xs" title="選取影片或圖片加入媒體庫">＋匯入</button>
            <input id="quickMediaInput" type="file" multiple accept="video/*,image/*" class="hidden" />
          </div>
          <div class="filter-pills" id="filterPills">
            <button class="chip active" data-tag="">全部</button>
          </div>
        </div>
        <div class="search-box">
          <input id="mediaSearch" type="search" placeholder="搜尋鏡頭 ID、名稱或備註..." />
        </div>
        <div class="media-grid" id="mediaGrid"></div>
        <div class="media-hint">點一下：換鏡 · 雙擊：插入 · 拖拉檔案至此入庫</div>
      </aside>

      <!-- 中央：即時 WebGL2 調色預覽器 -->
      <section class="stage-panel">
        <div class="stage-viewport" id="stageViewport">
          <div class="preview-frame ratio-916" id="previewFrame">
            <canvas id="glCanvas"></canvas>
            <img id="overlayImg" class="stage-overlay-img hidden" alt="" />
            <div id="subLayer" class="sub-layer"></div>
            <div id="flashLayer" class="flash-layer"></div>
            <div id="clipBadge" class="clip-badge"></div>
          </div>
          <video id="videoA" class="hidden-media" muted playsinline preload="auto" crossorigin="anonymous"></video>
          <img id="stillA" class="hidden-media" crossorigin="anonymous" alt="" />
          <audio id="masterAudio" preload="auto"></audio>
        </div>

        <div class="transport-bar">
          <div class="transport-left">
            <span id="timecode" class="timecode">00:00.00</span>
            <span class="time-sep">/</span>
            <span id="totalTimecode" class="timecode muted">00:00.00</span>
          </div>
          <div class="transport-center">
            <button id="btnPrevMarker" class="t-btn" title="上一個核心對點">⏮</button>
            <button id="btnStepBack" class="t-btn" title="上一格 (←)">◂</button>
            <button id="btnPlay" class="t-btn t-play" title="播放 / 暫停 (Space)">▶</button>
            <button id="btnStepFwd" class="t-btn" title="下一格 (→)">▸</button>
            <button id="btnNextMarker" class="t-btn" title="下一個核心對點">⏭</button>
          </div>
          <div class="transport-right">
            <button id="btnSetIn" class="t-mini" title="設入點 (I)">I</button>
            <button id="btnSetOut" class="t-mini" title="設出點 (O)">O</button>
            <button id="btnClearIO" class="t-mini" title="清除出入點">×IO</button>
            <button id="btnToggleSubs" class="t-mini active" title="開關預覽字幕">字幕</button>
            <button id="btnCutBeatModal" class="t-mini accent" title="依 BPM 自動對拍快剪">⚡對拍快剪</button>
          </div>
        </div>
      </section>

      <!-- 右側：鏡頭調色 / 雙層字幕 / 對點標記檢查器 -->
      <aside class="panel inspector-panel">
        <div class="inspector-tabs">
          <button class="tab-btn active" data-tab="clip">鏡頭與調色</button>
          <button class="tab-btn" data-tab="sub">雙層字幕</button>
          <button class="tab-btn" data-tab="markers">對點標記</button>
        </div>

        <div class="tab-pane active" id="tabClip">
          <div id="noClipSelected" class="empty-note">請在下方時間軸點選一個鏡頭開始調整</div>
          <div id="clipEditor" class="hidden">
            <div class="insp-section">
              <div class="insp-title">
                <span id="inspClipTitle">CLIP</span>
                <button id="btnDeleteClip" class="btn-danger-xs">刪除鏡頭</button>
              </div>
              <div class="form-row-2">
                <label>起點 (s)<input id="fStart" type="number" step="0.04" /></label>
                <label>時長 (s)<input id="fDuration" type="number" step="0.04" min="0.04" /></label>
              </div>
              <div class="form-row-2">
                <label>素材入點 (s)<input id="fSourceStart" type="number" step="0.05" min="0" /></label>
                <label>倍率 (Speed)<input id="fSpeed" type="number" step="0.05" min="0.25" max="4" /></label>
              </div>
              <div class="form-row-2">
                <label>淡入 (s)<input id="fFadeIn" type="number" step="0.05" min="0" max="4" /></label>
                <label>淡出 (s)<input id="fFadeOut" type="number" step="0.05" min="0" max="4" /></label>
              </div>
              <div class="form-row-2">
                <label>重擊 2 格瞬閃
                  <select id="fFlash">
                    <option value="none">無</option>
                    <option value="white">白閃 (White Impact)</option>
                    <option value="gold">金閃 (Gold Impact)</option>
                  </select>
                </label>
                <label>鏡頭緩推 (Zoom)
                  <input id="fZoom" type="number" step="0.01" min="0" max="0.15" />
                </label>
              </div>
            </div>

            <div class="insp-section">
              <div class="insp-title">
                <span>電影調色（WebGL2 × 3D LUT 同步）</span>
                <label class="inline-chk"><input id="fGradeOff" type="checkbox" /> 停用</label>
              </div>
              <label class="full-label">內建色票 Look
                <select id="fLook"></select>
              </label>
              <label class="slider-row"><span>色票強度</span><input id="fLookInt" type="range" min="0" max="1" step="0.05" /><em id="vLookInt">1.00</em></label>
              <label class="slider-row"><span>曝光 Exposure</span><input id="fExp" type="range" min="-1.5" max="1.5" step="0.05" /><em id="vExp">0.00</em></label>
              <label class="slider-row"><span>對比 Contrast</span><input id="fCon" type="range" min="-50" max="50" step="1" /><em id="vCon">0</em></label>
              <label class="slider-row"><span>飽和 Saturation</span><input id="fSat" type="range" min="-100" max="100" step="1" /><em id="vSat">0</em></label>
              <label class="slider-row"><span>色溫 Temp</span><input id="fTemp" type="range" min="-50" max="50" step="1" /><em id="vTemp">0</em></label>
              <label class="slider-row"><span>色調 Tint</span><input id="fTint" type="range" min="-50" max="50" step="1" /><em id="vTint">0</em></label>
              <div class="insp-actions">
                <button id="btnResetGrade" class="btn btn-ghost-xs">重設微調</button>
                <button id="btnApplyGradeAll" class="btn btn-ghost-xs">套用 Look 至選取</button>
              </div>
            </div>
          </div>
        </div>

        <div class="tab-pane" id="tabSub">
          <div class="insp-section">
            <div class="insp-title">
              <span>目前 / 新增字幕</span>
              <button id="btnNewSub" class="btn btn-ghost-xs">＋於播放頭新增</button>
            </div>
            <div class="form-row-2">
              <label>起點 (s)<input id="sStart" type="number" step="0.05" /></label>
              <label>終點 (s)<input id="sEnd" type="number" step="0.05" /></label>
            </div>
            <label class="full-label">樣式
              <select id="sKind">
                <option value="zh">標準單層 (Standard)</option>
                <option value="tw">雙層字幕＋拼音引導 (Dual + Phonetic)</option>
                <option value="classical">金色標題合唱 (Gold Accent)</option>
                <option value="echo1">回聲放大 1 (Echo 1)</option>
                <option value="echo2">回聲放大 2 (Echo 2)</option>
              </select>
            </label>
            <label class="full-label">主歌詞<input id="sMain" type="text" /></label>
            <label class="full-label">副層翻譯／對照（選填）<input id="sSub" type="text" /></label>
            <label class="full-label">上方拼音／註記（選填）<input id="sTailo" type="text" /></label>
            <div class="insp-actions">
              <button id="btnSaveSub" class="btn btn-primary-xs">儲存字幕</button>
              <button id="btnDelSub" class="btn-danger-xs">刪除</button>
            </div>
          </div>
          <div class="sub-list" id="subList"></div>
        </div>

        <div class="tab-pane" id="tabMarkers">
          <div class="insp-section">
            <div class="insp-title"><span>新增對點標記</span></div>
            <div class="form-row-2">
              <label>時間 (s)<input id="mTime" type="number" step="0.05" /></label>
              <label>類型
                <select id="mKind">
                  <option value="core_hit">核心對點 (紅)</option>
                  <option value="section">段落分界 (藍)</option>
                  <option value="note">備註 (金)</option>
                </select>
              </label>
            </div>
            <label class="full-label">說明<input id="mLabel" type="text" placeholder="例如：副歌大鼓重擊切鏡" /></label>
            <button id="btnAddMarker" class="btn btn-primary-xs">＋加入標記</button>
          </div>
          <div class="marker-list" id="markerList"></div>
        </div>
      </aside>
    </main>

    <!-- 底部多軌時間軸 -->
    <section class="timeline-dock">
      <div class="timeline-toolbar">
        <div class="tl-left">
          <button id="btnSplit" class="tl-btn" title="在播放頭切開鏡頭 (S)">✂ 切分 (S)</button>
          <button id="btnInsertBlack" class="tl-btn" title="在播放頭插入 0.5s 純黑屏息">■ 插入黑幕</button>
          <button id="btnSnapBeat" class="tl-btn active" title="拖拉與切分自動吸附 BPM 拍點">🧲 拍點吸附</button>
          <button id="btnShowBeats" class="tl-btn active" title="顯示 BPM 小節線與鼓點">♪ 節拍網格</button>
        </div>
        <div class="tl-mid" id="agentBanner"></div>
        <div class="tl-right">
          <span class="zoom-label">縮放</span>
          <input id="tlZoom" type="range" min="12" max="140" value="36" />
          <button id="btnFitTimeline" class="tl-btn">全覽</button>
        </div>
      </div>

      <div class="timeline-scroll" id="timelineScroll">
        <div class="timeline-canvas-wrap" id="timelineWrap">
          <canvas id="timelineCanvas"></canvas>
          <div id="agentCursor" class="agent-cursor hidden">
            <div class="agent-cursor-line"></div>
            <div class="agent-cursor-tag"><span class="spark">✦</span> <span id="agentCursorText">AI</span></div>
          </div>
        </div>
      </div>
    </section>
  </div>

  <!-- 匯出彈窗 -->
  <div id="exportModal" class="modal hidden">
    <div class="modal-card">
      <h3>匯出廣播級成片 / 剪輯交換檔</h3>
      <label class="full-label">畫幅規格
        <select id="expAspect">
          <option value="9:16">9:16 直式 (1080×1920 · Shorts/Reels/TikTok)</option>
          <option value="16:9">16:9 寬銀幕 (1920×1080 · YouTube/大銀幕)</option>
        </select>
      </label>
      <label class="full-label">匯出範圍
        <select id="expRange">
          <option value="full">完整時間軸</option>
          <option value="in_out">僅 In / Out 區間（30s/60s 短版裁切）</option>
        </select>
      </label>
      <label class="full-label">檔名（留空自動命名）<input id="expFilename" type="text" placeholder="例如：my_mv_final_9x16" /></label>
      <label class="inline-chk"><input id="expSubs" type="checkbox" checked /> 燒錄動態雙層字幕</label>
      <label class="inline-chk"><input id="expLufs" type="checkbox" /> 響度標準化至 -14 LUFS（YouTube/串流標準）</label>
      <div id="expProgressBox" class="exp-progress hidden">
        <div class="exp-bar"><div id="expBarFill" style="width:0%"></div></div>
        <div id="expStatusText" class="exp-status">準備中...</div>
      </div>
      <div class="modal-actions">
        <button id="btnExportFcpxml" class="btn btn-ghost">匯出 FCPXML 1.10</button>
        <div style="flex:1"></div>
        <button id="btnCloseExport" class="btn btn-ghost">關閉</button>
        <button id="btnRunExport" class="btn btn-primary">開始 FFmpeg 算圖</button>
      </div>
    </div>
  </div>

  <!-- 對拍快剪彈窗 -->
  <div id="beatModal" class="modal hidden">
    <div class="modal-card">
      <h3>⚡ 依 BPM 自動對拍快剪 (Cut to the Beat)</h3>
      <p class="modal-desc">自動對齊歌曲小節第一拍，依所選拍數重新鋪設不重複鏡頭（可一鍵 Ctrl+Z 還原）。</p>
      <div class="form-row-2">
        <label>起始秒數<input id="cbStart" type="number" step="0.5" value="0" /></label>
        <label>結束秒數<input id="cbEnd" type="number" step="0.5" value="16" /></label>
      </div>
      <label class="full-label">節奏密度
        <select id="cbBeats">
          <option value="2">極速快剪（每 2 拍一刀）</option>
          <option value="4" selected>標準副歌（每 4 拍 / 1 小節一刀）</option>
          <option value="8">抒情主歌（每 8 拍 / 2 小節一刀）</option>
        </select>
      </label>
      <label class="full-label">鏡頭池標籤（留空使用全部素材）
        <select id="cbPool"><option value="">全部素材</option></select>
      </label>
      <label class="inline-chk"><input id="cbFlash" type="checkbox" checked /> 每 4 刀第一拍加 2 格金閃</label>
      <div class="modal-actions">
        <button id="btnCloseBeat" class="btn btn-ghost">取消</button>
        <button id="btnRunBeatCut" class="btn btn-primary">套用對拍快剪</button>
      </div>
    </div>
  </div>

  <!-- 新增 MV 專案彈窗（支援「瀏覽器直接選檔」與「本機路徑零複製」雙模式） -->
  <div id="newProjModal" class="modal hidden">
    <div class="modal-card">
      <h3>＋建立全新 MV 專案</h3>
      <div class="modal-tabs">
        <button class="mtab-btn active" data-mtab="upload">選取本機檔案（推薦）</button>
        <button class="mtab-btn" data-mtab="folder">指定資料夾路徑（零複製）</button>
      </div>

      <label class="full-label">專案名稱<input id="npName" type="text" placeholder="例如：我的新歌 MV" /></label>

      <!-- 模式 1：直接選檔上傳 -->
      <div id="mtabUpload" class="mtab-pane active">
        <label class="full-label">歌曲音檔 (.mp3 / .wav / .m4a)
          <input id="upAudio" type="file" accept="audio/*" />
        </label>
        <label class="full-label">9:16 主素材（可一次多選影片與圖片）
          <input id="upClips9" type="file" multiple accept="video/*,image/*" />
        </label>
        <label class="full-label">16:9 成對素材（選填 · 同檔名將自動配對雙畫幅）
          <input id="upClips16" type="file" multiple accept="video/*,image/*" />
        </label>
        <div id="upStatus" class="exp-status"></div>
      </div>

      <!-- 模式 2：本機資料夾路徑 -->
      <div id="mtabFolder" class="mtab-pane">
        <label class="full-label">歌曲音檔絕對路徑 (.mp3 / .wav)
          <input id="npAudio" type="text" placeholder="例如：C:\\Music\\song.mp3 或 /Users/you/song.mp3" />
        </label>
        <label class="full-label">9:16 鏡頭資料夾路徑
          <input id="npDir9" type="text" placeholder="例如：C:\\Clips\\9x16" />
        </label>
        <label class="full-label">16:9 鏡頭資料夾路徑（選填）
          <input id="npDir16" type="text" placeholder="例如：C:\\Clips\\16x9" />
        </label>
      </div>

      <label class="full-label">初始自動對拍節奏
        <select id="npBeats">
          <option value="4" selected>每 4 拍（1 小節）自動排鏡</option>
          <option value="8">每 8 拍（2 小節）自動排鏡</option>
          <option value="2">每 2 拍快節奏排鏡</option>
        </select>
      </label>

      <div class="modal-actions">
        <button id="btnCloseNewProj" class="btn btn-ghost">取消</button>
        <button id="btnCreateNewProj" class="btn btn-primary">自動偵測節拍並建案</button>
      </div>
    </div>
  </div>

  <!-- MCP 連線說明彈窗 -->
  <div id="mcpModal" class="modal hidden">
    <div class="modal-card">
      <h3>✦ 原生 AI Agent MCP 端點（Editroom 風格）</h3>
      <p class="modal-desc">任何支援 Streamable HTTP MCP 的 AI 代理（Antigravity / Claude Code / Codex）皆可直接操作本剪輯台，包含看接觸表選鏡、對拍重剪、調色、改字幕、抽幀驗收與一鍵算圖，且即時顯示浮動 AI 游標並支援 Ctrl+Z 復原。</p>
      <pre class="code-box">{
  "mcpServers": {
    "mv-studio": {
      "url": "http://127.0.0.1:${PORT}/mcp"
    }
  }
}</pre>
      <p class="modal-desc">已啟用 24 個原子工具：<code>get_project</code> · <code>list_media</code> · <code>get_beats</code> · <code>look_at_media</code> · <code>get_frame</code> · <code>add_clip</code> · <code>update_clip</code> · <code>split_clip</code> · <code>delete_clips</code> · <code>set_grade</code> · <code>cut_to_beats</code> · <code>upsert_subtitle</code> · <code>set_aspect</code> · <code>export_video</code> 等。</p>
      <div class="modal-actions">
        <button id="btnCloseMcp" class="btn btn-primary">了解</button>
      </div>
    </div>
  </div>

  <script>window.__MV_LOOKS__ = ${looksJson}; window.__INITIAL_STATE__ = ${initJson};</script>
  <script src="/public/gl_preview.js"></script>
  <script src="/public/app.js"></script>
</body>
</html>`;
}

async function boot(): Promise<void> {
  checkFfmpeg();

  const forceDemo = process.argv.includes('--demo');
  let initialProject: Project | null = forceDemo ? null : loadMostRecentProject();

  if (!initialProject) {
    console.log('[MV Studio] 偵測到全新環境（或 --demo 模式），正在用 FFmpeg 產製 120 BPM 雙畫幅示範 MV...');
    initialProject = await createBuiltinDemoProject(UPLOADS_DIR, CACHE_DIR);
    fs.writeFileSync(
      path.join(PROJECTS_DIR, `${initialProject.id}.mvproj.json`),
      JSON.stringify(initialProject, null, 2),
      'utf8'
    );
    console.log(`[MV Studio] 示範專案已就緒：${initialProject.assets.length} 素材 · BPM ${initialProject.musicAnalysis?.bpm ?? 120}`);
  }

  const store = new ProjectStore(PROJECTS_DIR, initialProject);
  const mcp = new McpHandler(store, CACHE_DIR, EXPORTS_DIR);

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
      const pathname = urlObj.pathname;

      // 1. Streamable HTTP MCP Endpoint
      if (pathname === '/mcp') {
        const body = req.method === 'POST' ? await readBody(req) : '';
        await mcp.handleHttp(req, res, body);
        return;
      }

      // 2. SSR 首頁與靜態資產
      if (pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderSsrHtml(store.getStateEnvelope()));
        return;
      }

      if (pathname.startsWith('/public/') && req.method === 'GET') {
        const rel = pathname.slice('/public/'.length).replace(/\.\./g, '');
        const full = path.join(PUBLIC_DIR, rel);
        if (!fs.existsSync(full)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': mimeFor(full) });
        fs.createReadStream(full).pipe(res);
        return;
      }

      // 3. SSE 即時事件流
      if (pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, mcpUrl: `http://127.0.0.1:${PORT}/mcp` })}\n\n`);
        store.addSseClient(res);
        return;
      }

      // 4. 串流檔案上傳（零 npm 依賴 · 支援大影片零記憶體暴漲）
      if (pathname === '/api/upload/file' && req.method === 'POST') {
        const projId = sanitizeSegment(urlObj.searchParams.get('projectId') || store.getProject().id);
        const bucketRaw = urlObj.searchParams.get('bucket') || '9x16';
        const bucket = ['audio', '9x16', '16x9'].includes(bucketRaw) ? bucketRaw : '9x16';
        const filename = sanitizeSegment(urlObj.searchParams.get('filename') || `file_${Date.now()}.bin`);
        const destPath = path.join(UPLOADS_DIR, projId, bucket, filename);
        const bytes = await streamReqToFile(req, destPath);
        sendJson(res, { ok: true, path: destPath, filename, bytes });
        return;
      }

      // 5. 媒體串流
      if (pathname === '/api/audio' && req.method === 'GET') {
        streamFileWithRange(req, res, store.getProject().audioPath);
        return;
      }

      if (pathname.startsWith('/api/media/') && req.method === 'GET') {
        const assetId = decodeURIComponent(pathname.slice('/api/media/'.length));
        const aspect = (urlObj.searchParams.get('aspect') === '16:9' ? '16:9' : '9:16') as AspectMode;
        const asset = store.getProject().assets.find((a) => a.id === assetId);
        if (!asset) {
          res.writeHead(404);
          res.end('Asset not found');
          return;
        }
        const resolved = resolveAssetFile(asset, aspect);
        if (!resolved) {
          res.writeHead(404);
          res.end('Media file missing');
          return;
        }
        streamFileWithRange(req, res, resolved.file);
        return;
      }

      if (pathname.startsWith('/api/thumb/') && req.method === 'GET') {
        const assetId = decodeURIComponent(pathname.slice('/api/thumb/'.length));
        const aspect = (urlObj.searchParams.get('aspect') === '16:9' ? '16:9' : '9:16') as AspectMode;
        const asset = store.getProject().assets.find((a) => a.id === assetId);
        if (!asset) {
          res.writeHead(404);
          res.end();
          return;
        }
        const thumb = await ensureThumbnail(asset, aspect, CACHE_DIR);
        if (!thumb) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        fs.createReadStream(thumb).pipe(res);
        return;
      }

      if (pathname.startsWith('/api/overlay/') && req.method === 'GET') {
        const clipId = decodeURIComponent(pathname.slice('/api/overlay/'.length));
        const aspect = (urlObj.searchParams.get('aspect') === '16:9' ? '16:9' : '9:16') as AspectMode;
        const clip = store.getProject().clips.find((c) => c.id === clipId);
        const file = aspect === '16:9' ? clip?.overlay?.file16x9 : clip?.overlay?.file9x16;
        if (!file || !fs.existsSync(file)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': mimeFor(file) });
        fs.createReadStream(file).pipe(res);
        return;
      }

      if (pathname.startsWith('/api/exports/') && req.method === 'GET') {
        const fname = path.basename(decodeURIComponent(pathname.slice('/api/exports/'.length)));
        const full = path.join(EXPORTS_DIR, fname);
        streamFileWithRange(req, res, full);
        return;
      }

      // 6. REST API
      if (pathname === '/api/state' && req.method === 'GET') {
        sendJson(res, store.getStateEnvelope());
        return;
      }

      if (req.method === 'POST') {
        const raw = await readBody(req);
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (pathname === '/api/aspect') {
          store.setAspect(body.aspect === '16:9' ? '16:9' : '9:16');
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/in-out') {
          store.setInOut(
            typeof body.inPoint === 'number' ? body.inPoint : null,
            typeof body.outPoint === 'number' ? body.outPoint : null
          );
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/clip/add') {
          const clip = store.addClip({
            assetId: String(body.assetId),
            start: Number(body.start ?? 0),
            duration: Number(body.duration ?? 3.0),
            sourceStart: Number(body.sourceStart ?? 0),
            look: typeof body.look === 'string' ? body.look : 'none',
            flash: (body.flash === 'white' || body.flash === 'gold' ? body.flash : 'none') as FlashType,
            isBlack: Boolean(body.isBlack),
          });
          sendJson(res, { clip, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/clip/update') {
          const clip = store.updateClip(String(body.clipId), body.patch as Record<string, unknown>, String(body.label || '編輯鏡頭'));
          sendJson(res, { clip, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/clip/split') {
          const out = store.splitClipAt(Number(body.time), typeof body.clipId === 'string' ? body.clipId : undefined);
          sendJson(res, { ...out, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/clip/delete') {
          const ids = Array.isArray(body.clipIds) ? body.clipIds.map(String) : [];
          store.deleteClips(ids, Boolean(body.ripple));
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/cut-to-beats') {
          const out = store.cutToBeats({
            start: typeof body.start === 'number' ? body.start : undefined,
            end: typeof body.end === 'number' ? body.end : undefined,
            beatsPerCut: typeof body.beatsPerCut === 'number' ? body.beatsPerCut : 4,
            assetIds: Array.isArray(body.assetIds) ? body.assetIds.map(String) : undefined,
            flashOnDownbeat: Boolean(body.flashOnDownbeat),
          });
          sendJson(res, { ...out, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/subtitle/upsert') {
          const cue = store.upsertSubtitle({
            id: typeof body.id === 'string' ? body.id : undefined,
            start: Number(body.start),
            end: Number(body.end),
            kind: String(body.kind || 'zh') as SubtitleKind,
            main: String(body.main || ''),
            sub: String(body.sub || ''),
            tailo: String(body.tailo || ''),
          });
          sendJson(res, { cue, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/subtitle/delete') {
          store.deleteSubtitle(String(body.id));
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/marker/set') {
          const mk = store.setMarker({
            id: typeof body.id === 'string' ? body.id : undefined,
            time: Number(body.time),
            label: String(body.label || '標記'),
            color: String(body.color || '#f5b942'),
            kind: (body.kind === 'core_hit' || body.kind === 'section' ? body.kind : 'note'),
          });
          sendJson(res, { marker: mk, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/marker/delete') {
          store.deleteMarker(String(body.id));
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/undo') {
          store.undo();
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/redo') {
          store.redo();
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/demo') {
          const demo = await createBuiltinDemoProject(UPLOADS_DIR, CACHE_DIR);
          store.setProject(demo, true);
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/project/load') {
          store.loadProjectById(String(body.id));
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/project/new') {
          const proj = await createNewMvProject({
            name: String(body.name || '新 MV 專案'),
            audioPath: String(body.audioPath || ''),
            mediaDir9x16: String(body.mediaDir9x16 || ''),
            mediaDir16x9: typeof body.mediaDir16x9 === 'string' && body.mediaDir16x9 ? body.mediaDir16x9 : undefined,
            beatsPerCut: typeof body.beatsPerCut === 'number' ? body.beatsPerCut : 4,
            cacheDir: CACHE_DIR,
          });
          store.setProject(proj, true);
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/project/create-from-uploads') {
          const projectId = sanitizeSegment(String(body.projectId || `mv_${Date.now()}`));
          const files9 = Array.isArray(body.files9) ? body.files9.map(String) : [];
          const files16 = Array.isArray(body.files16) ? body.files16.map(String) : [];
          const map16 = new Map<string, string>();
          for (const p16 of files16) {
            map16.set(path.basename(p16, path.extname(p16)).toLowerCase(), p16);
          }
          const assets: MediaAsset[] = [];
          for (const p9 of files9) {
            const base = path.basename(p9, path.extname(p9)).toLowerCase();
            assets.push(await buildAssetFromFile(p9, map16.get(base)));
          }
          const proj = await assembleMvProject({
            id: projectId,
            name: String(body.name || '新 MV 專案'),
            audioPath: typeof body.audioPath === 'string' ? body.audioPath : '',
            assets,
            beatsPerCut: typeof body.beatsPerCut === 'number' ? body.beatsPerCut : 4,
            cacheDir: CACHE_DIR,
          });
          store.setProject(proj, true);
          sendJson(res, store.getStateEnvelope());
          return;
        }
        if (pathname === '/api/media/add-uploaded') {
          const filePath = String(body.filePath || '');
          const aspect = body.aspect === '16:9' ? '16:9' : '9:16';
          if (!filePath || !fs.existsSync(filePath)) throw new Error('上傳的檔案不存在');
          const asset = await buildAssetFromFile(filePath, aspect === '16:9' ? filePath : undefined);
          store.addAsset(asset);
          sendJson(res, { asset, state: store.getStateEnvelope() });
          return;
        }
        if (pathname === '/api/export/fcpxml') {
          const aspect = (body.aspect === '16:9' ? '16:9' : '9:16') as AspectMode;
          const proj = store.getProject();
          const fname = `${proj.id}_${aspect.replace(':', 'x')}.fcpxml`;
          const out = exportFcpxml(proj, aspect, path.join(EXPORTS_DIR, fname));
          sendJson(res, { ok: true, outputPath: out, downloadUrl: `/api/exports/${encodeURIComponent(fname)}` });
          return;
        }
        if (pathname === '/api/export/video') {
          const proj = store.getProject();
          const jobId = `exp_${crypto.randomBytes(4).toString('hex')}`;
          store.registerExportJob({
            id: jobId,
            status: 'running',
            progress: 1,
            message: '啟動 FFmpeg 算圖管線...',
            startedAt: new Date().toISOString(),
          });
          void runBroadcastExport(
            proj,
            {
              aspect: (body.aspect === '16:9' ? '16:9' : '9:16') as AspectMode,
              rangeMode: body.rangeMode === 'in_out' ? 'in_out' : 'full',
              includeSubtitles: body.includeSubtitles !== false,
              normalizeLoudness: Boolean(body.normalizeLoudness),
              filename: typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : undefined,
            },
            CACHE_DIR,
            EXPORTS_DIR,
            (patch) => store.updateExportJob(jobId, patch)
          )
            .then((outPath) => {
              store.updateExportJob(jobId, {
                status: 'done',
                progress: 100,
                message: `完成：${path.basename(outPath)}`,
                outputPath: outPath,
                outputUrl: `/api/exports/${encodeURIComponent(path.basename(outPath))}`,
                finishedAt: new Date().toISOString(),
              });
            })
            .catch((err) => {
              store.updateExportJob(jobId, {
                status: 'error',
                message: err instanceof Error ? err.message : String(err),
                error: err instanceof Error ? err.message : String(err),
                finishedAt: new Date().toISOString(),
              });
            });
          sendJson(res, { ok: true, jobId });
          return;
        }
      }

      if (pathname.startsWith('/api/export/job/') && req.method === 'GET') {
        const jobId = pathname.slice('/api/export/job/'.length);
        sendJson(res, store.getExportJob(jobId) ?? { error: 'Not found' });
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, { error: msg }, 500);
    }
  });

  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('╔══════════════════════════════════════════════════════════════╗');
    console.log(`║  MV Studio 已啟動：http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}                    ║`);
    console.log(`║  AI Agent MCP 端點：http://127.0.0.1:${PORT}/mcp               ║`);
    if (LAN_MODE) {
      console.log(`║  區網分享模式已開啟 (0.0.0.0:${PORT} · MCP 仍限本機安全迴路)  ║`);
    }
    console.log('╚══════════════════════════════════════════════════════════════╝');
    console.log('');
  });
}

boot().catch((err) => {
  console.error('[MV Studio] 啟動失敗：', err);
  process.exit(1);
});
