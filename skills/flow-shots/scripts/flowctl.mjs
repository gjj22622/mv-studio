#!/usr/bin/env node
// flowctl.mjs — Google Flow 生片「台帳＋閘門＋驗收」零依賴 CLI（Node 22+，需要 ffmpeg／ffprobe）
//
// 它做什麼：管鏡頭清單、提示詞檢查、點數預算、送出前閘門、下載入庫驗收、接觸表、導演裁決。
// 它不做什麼：不登入 Google、不碰 Cookie、不呼叫 Flow 的任何網路介面、不代按扣點。
// 在 Flow 網頁上送出與扣點確認，一律由操作者本人（或操作者看著的瀏覽器助手）完成。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SHOTS_FILE = 'flow-shots.json';
const STATE_FILE = 'flow-state.json';
const EVENTS_FILE = 'flow-events.jsonl';
const IN_FLIGHT = new Set(['submitted', 'unknown', 'downloaded', 'failed-check']);
const HOLDS_CREDITS = new Set(['submitted', 'unknown', 'downloaded', 'failed-check', 'passed', 'rejected']);

const TEMPLATE = {
  project: '專案名稱',
  budget: { maxCredits: 300, minIntervalSec: 20 },
  defaults: {
    mode: '影格（只設開始影格）',
    model: 'Veo 3.1 - Lite',
    aspect: '16:9',
    resolution: '720p',
    durationSec: 8,
    credits: 10,
    silent: true,
  },
  lint: {
    mustInclude: ['NO black letterbox bars', 'NO text', 'NO subtitles', 'NO watermarks'],
    mustNotInclude: ['margins for subtitles', 'proposal document'],
  },
  dirs: { clips: 'flow_clips', sheets: 'sheets' },
  shots: [
    {
      id: 'S01',
      startFrame: 'keyframes/S01.png',
      prompt: '（英文提示詞）… NO black letterbox bars, NO text, NO subtitles, NO watermarks',
    },
  ],
};

class Stop extends Error {}
const stop = (msg) => { throw new Stop(msg); };

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[key] = true;
      else { flags[key] = next; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function loadProject(dir) {
  const file = path.join(dir, SHOTS_FILE);
  if (!fs.existsSync(file)) stop(`找不到 ${file}。先執行：flowctl init --dir ${dir}`);
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { stop(`${SHOTS_FILE} 不是合法 JSON：${e.message}`); }
  if (!Array.isArray(cfg.shots) || cfg.shots.length === 0) stop(`${SHOTS_FILE} 沒有任何鏡頭（shots）。`);
  const seen = new Set();
  for (const s of cfg.shots) {
    if (!s.id || !/^[A-Za-z0-9_-]+$/.test(s.id)) stop(`鏡頭編號不合法：${JSON.stringify(s.id)}（只能用英數、底線、連字號）`);
    if (seen.has(s.id)) stop(`鏡頭編號重複：${s.id}`);
    seen.add(s.id);
  }
  const statePath = path.join(dir, STATE_FILE);
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { shots: {}, lastSubmitAt: null };
  return { dir, cfg, state };
}

function saveState(p, event) {
  writeAtomic(path.join(p.dir, STATE_FILE), JSON.stringify(p.state, null, 2) + '\n');
  fs.appendFileSync(path.join(p.dir, EVENTS_FILE), JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n');
}

const spec = (p, shot) => ({ ...p.cfg.defaults, ...shot });
const rec = (p, id) => (p.state.shots[id] ??= { status: 'planned', attempts: 0 });
const statusOf = (p, id) => p.state.shots[id]?.status ?? 'planned';
function findShot(p, id) {
  if (!id) stop('請指定鏡頭編號。');
  const shot = p.cfg.shots.find((s) => s.id === id);
  if (!shot) stop(`鏡頭清單裡沒有 ${id}。`);
  return shot;
}

function lintShot(p, shot) {
  const s = spec(p, shot);
  const problems = [];
  const prompt = String(s.prompt ?? '');
  const low = prompt.toLowerCase();
  if (!prompt.trim()) problems.push('沒有提示詞');
  for (const t of p.cfg.lint?.mustInclude ?? []) if (!low.includes(t.toLowerCase())) problems.push(`提示詞缺少必加字句「${t}」`);
  for (const t of p.cfg.lint?.mustNotInclude ?? []) if (low.includes(t.toLowerCase())) problems.push(`提示詞含有禁用字句「${t}」`);
  if (s.startFrame && !fs.existsSync(path.resolve(p.dir, s.startFrame))) problems.push(`開始影格檔不存在：${s.startFrame}`);
  if (!/^\d+:\d+$/.test(String(s.aspect ?? ''))) problems.push(`畫幅要寫成 16:9 這種格式，目前是 ${s.aspect}`);
  if (!(Number(s.durationSec) > 0)) problems.push('片長（durationSec）要大於 0');
  if (!(Number(s.credits) >= 0)) problems.push('沒有填每支報價點數（credits）');
  return problems;
}

function committedCredits(p) {
  let total = 0;
  for (const shot of p.cfg.shots) {
    const r = p.state.shots[shot.id];
    if (r && HOLDS_CREDITS.has(r.status)) total += r.creditsHeld ?? 0;
  }
  return total;
}

function card(p, shot) {
  const s = spec(p, shot);
  return [
    `── ${shot.id} 操作卡（請在 Flow 網頁照這張設定）──`,
    `模式：${s.mode}　模型：${s.model}`,
    `畫幅：${s.aspect}　解析度：${s.resolution}　片長：${s.durationSec} 秒　${s.silent ? '傳回無聲影片：開' : '有聲'}`,
    `開始影格：${s.startFrame ?? '（無，純文字生片）'}`,
    `本支報價：${s.credits} 點（以 Flow 畫面顯示為準，不一致就先停）`,
    `提示詞：\n${s.prompt}`,
  ].join('\n');
}

// ── 指令 ──────────────────────────────────────────────

function cmdInit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SHOTS_FILE);
  if (fs.existsSync(file)) stop(`${file} 已存在，不覆蓋。`);
  fs.writeFileSync(file, JSON.stringify(TEMPLATE, null, 2) + '\n');
  console.log(`已建立 ${file}。填好鏡頭後執行 flowctl lint。`);
}

function cmdLint(p, flags) {
  const result = p.cfg.shots.map((shot) => ({ id: shot.id, problems: lintShot(p, shot) }));
  const bad = result.filter((r) => r.problems.length);
  if (flags.json) console.log(JSON.stringify({ ok: bad.length === 0, result }, null, 2));
  else if (!bad.length) console.log(`✅ ${result.length} 支鏡頭全部通過檢查。`);
  else for (const r of bad) console.log(`❌ ${r.id}\n   - ${r.problems.join('\n   - ')}`);
  if (bad.length) process.exitCode = 1;
}

function submitGates(p, shot, flags) {
  const s = spec(p, shot);
  const r = p.state.shots[shot.id] ?? { status: 'planned', attempts: 0 };
  const blocks = [];
  const problems = lintShot(p, shot);
  if (problems.length) blocks.push(`檢查未過：${problems.join('；')}`);
  if (r.status === 'unknown') blocks.push('這支上次送出結果不明。先到 Flow 圖庫與點數紀錄查清楚，再用 resolve 記錄，不要直接重送。');
  else if (r.status === 'rejected' || r.status === 'failed-check') { if (!flags.retry) blocks.push(`這支目前是 ${r.status}。確定要重生就加 --retry（會再扣一次點）。`); }
  else if (r.status !== 'planned') blocks.push(`這支已經是 ${r.status}，重送會重複扣點。`);
  const anyPassed = p.cfg.shots.some((x) => statusOf(p, x.id) === 'passed');
  const others = p.cfg.shots.filter((x) => x.id !== shot.id && IN_FLIGHT.has(statusOf(p, x.id)));
  if (!anyPassed && others.length) blocks.push(`首支試打還沒驗收通過（進行中：${others.map((x) => x.id).join('、')}）。先把它 ingest、review pass，再批次推進。`);
  const max = p.cfg.budget?.maxCredits;
  const held = committedCredits(p);
  if (max != null && held + Number(s.credits) > max) blocks.push(`超過點數預算：已用 ${held} ＋ 本支 ${s.credits} ＞ 上限 ${max}。`);
  const gap = Number(p.cfg.budget?.minIntervalSec ?? 0);
  if (gap && p.state.lastSubmitAt) {
    const waited = (Date.now() - Date.parse(p.state.lastSubmitAt)) / 1000;
    if (waited < gap) blocks.push(`距離上一支送出才 ${waited.toFixed(0)} 秒，至少間隔 ${gap} 秒，再等 ${Math.ceil(gap - waited)} 秒。`);
  }
  return { blocks, held, max };
}

function cmdSubmit(p, id, flags) {
  const shot = findShot(p, id);
  const { blocks, held, max } = submitGates(p, shot, flags);
  console.log(card(p, shot));
  console.log(`點數預算：已用 ${held}${max != null ? ` / 上限 ${max}` : ''}`);
  if (blocks.length) stop(`⛔ ${id} 不可送出：\n - ${blocks.join('\n - ')}`);
  if (flags['dry-run']) { console.log('（預演，未記錄。確認無誤後拿掉 --dry-run）'); return; }
  const r = rec(p, id);
  const s = spec(p, shot);
  r.attempts += 1;
  r.status = 'submitted';
  r.submittedAt = new Date().toISOString();
  r.lastQuote = Number(s.credits);
  r.creditsHeld = (r.creditsHeld ?? 0) + r.lastQuote; // 重生時，前幾次扣的點留在帳上
  r.balanceBefore = flags.balance !== undefined ? Number(flags.balance) : null;
  r.balanceAfter = null;
  p.state.lastSubmitAt = r.submittedAt;
  saveState(p, { type: 'submit', id, attempt: r.attempts, quote: r.lastQuote, balanceBefore: r.balanceBefore });
  console.log(`已記錄 ${id} 第 ${r.attempts} 次送出。請由操作者本人在 Flow 按下生成與扣點確認。`);
}

function cmdResolve(p, id, outcome, flags) {
  findShot(p, id);
  const r = rec(p, id);
  if (outcome === 'unknown') {
    if (r.status !== 'submitted') stop(`${id} 目前是 ${r.status}，只有已送出的鏡頭能標成結果不明。`);
    r.status = 'unknown';
  } else if (outcome === 'not-sent') {
    if (!['submitted', 'unknown'].includes(r.status)) stop(`${id} 目前是 ${r.status}，無法改成未送出。`);
    r.attempts -= 1;
    r.creditsHeld = (r.creditsHeld ?? 0) - (r.lastQuote ?? 0);
    r.status = r.attempts > 0 ? 'rejected' : 'planned';
  } else if (outcome === 'sent') {
    if (r.status !== 'unknown') stop(`${id} 目前是 ${r.status}，不需要 resolve。`);
    r.status = 'submitted';
  } else stop('resolve 的結果只能是 unknown、sent、not-sent。');
  r.note = flags.note ?? r.note;
  saveState(p, { type: 'resolve', id, outcome, note: flags.note });
  console.log(`${id} → ${r.status}`);
}

function sha256(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}

function probe(file) {
  let out;
  try {
    out = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' });
  } catch (e) { stop(`ffprobe 讀不了這個檔（損毀或不是影片）：${file}`); }
  const j = JSON.parse(out);
  const v = j.streams.find((x) => x.codec_type === 'video');
  if (!v) stop(`這個檔沒有視訊軌：${file}`);
  const [a, b] = String(v.avg_frame_rate || '0/1').split('/').map(Number);
  const duration = Number(j.format.duration ?? v.duration ?? 0);
  const info = { width: v.width, height: v.height, fps: b ? +(a / b).toFixed(3) : 0, duration: +duration.toFixed(3), hasAudio: j.streams.some((x) => x.codec_type === 'audio') };
  // 黑邊偵測：取片中 8 格跑 cropdetect
  const r = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(Math.max(0, duration / 2 - 0.2)), '-i', file, '-frames:v', '8', '-vf', 'cropdetect=24:2:0', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = [...String(r.stderr).matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].pop();
  info.crop = m ? { w: +m[1], h: +m[2], x: +m[3], y: +m[4] } : null;
  return info;
}

function techCheck(s, info) {
  const fails = [];
  const want = Number(s.durationSec);
  if (Math.abs(info.duration - want) > 0.6) fails.push(`片長 ${info.duration} 秒，預期 ${want} 秒`);
  const [aw, ah] = String(s.aspect).split(':').map(Number);
  if (Math.abs(info.width / info.height - aw / ah) > 0.02) fails.push(`畫幅 ${info.width}×${info.height}，預期 ${s.aspect}`);
  const wantShort = parseInt(s.resolution, 10);
  if (wantShort && Math.min(info.width, info.height) !== wantShort) fails.push(`解析度短邊 ${Math.min(info.width, info.height)}，預期 ${s.resolution}`);
  if (s.silent && info.hasAudio) fails.push('預期無聲，但檔案帶有音軌');
  // 黑邊＝相對兩側同時有黑條。只有單側偏暗（例如留給圖卡的暗部）不算。
  if (info.crop) {
    const c = info.crop;
    const both = (a, b, full) => a >= full * 0.02 && b >= full * 0.02;
    if (both(c.y, info.height - c.y - c.h, info.height) || both(c.x, info.width - c.x - c.w, info.width)) fails.push(`疑似黑邊：有效畫面只有 ${c.w}×${c.h}`);
  }
  return fails;
}

function cmdIngest(p, id, file, flags) {
  const shot = findShot(p, id);
  const r = rec(p, id);
  if (!['submitted', 'unknown'].includes(r.status)) stop(`${id} 目前是 ${r.status}，沒有等待入庫的送出紀錄。`);
  if (!file || !fs.existsSync(file)) stop(`找不到下載檔：${file}`);
  const hash = sha256(file);
  for (const other of p.cfg.shots) {
    const o = p.state.shots[other.id];
    if (other.id !== id && o?.sha256 === hash) stop(`這個檔和 ${other.id} 的成品一模一樣，很可能拿錯下載檔。未入庫。`);
  }
  if (r.sha256 === hash) stop('這個檔和這支鏡頭上一版一模一樣，不是新生成的結果。未入庫。');
  const info = probe(file);
  const fails = techCheck(spec(p, shot), info);
  const clips = path.resolve(p.dir, p.cfg.dirs?.clips ?? 'flow_clips');
  fs.mkdirSync(clips, { recursive: true });
  const ext = path.extname(file) || '.mp4';
  let dest = path.join(clips, `${id}${ext}`);
  for (let v = 2; fs.existsSync(dest); v++) dest = path.join(clips, `${id}_v${v}${ext}`); // 不覆蓋舊版
  if (flags.keep) fs.copyFileSync(file, dest);
  else { try { fs.renameSync(file, dest); } catch { fs.copyFileSync(file, dest); fs.unlinkSync(file); } }
  r.file = path.relative(p.dir, dest);
  r.sha256 = hash;
  r.probe = info;
  r.techFails = fails;
  r.status = fails.length ? 'failed-check' : 'downloaded';
  if (flags.balance !== undefined) r.balanceAfter = Number(flags.balance);
  saveState(p, { type: 'ingest', id, file: r.file, sha256: hash, fails });
  console.log(`${id} 已入庫：${r.file}\nSHA-256 ${hash}\n${info.width}×${info.height}　${info.duration} 秒　${info.fps} fps　${info.hasAudio ? '有音軌' : '無聲'}`);
  if (r.balanceBefore != null && r.balanceAfter != null) {
    const actual = r.balanceBefore - r.balanceAfter;
    console.log(actual === r.lastQuote ? `點數核對：實扣 ${actual} 點，與報價一致。` : `⚠️ 點數核對：實扣 ${actual} 點，報價 ${r.lastQuote} 點，不一致。批次先停，查清楚再繼續。`);
  }
  if (fails.length) { console.log(`❌ 技術驗收未過：\n - ${fails.join('\n - ')}`); process.exitCode = 1; }
  else console.log('✅ 技術驗收通過。下一步：flowctl sheet 出接觸表，導演目檢後 review。');
}

function cmdSheet(p, flags) {
  const ready = p.cfg.shots.filter((s) => p.state.shots[s.id]?.file && fs.existsSync(path.resolve(p.dir, p.state.shots[s.id].file)));
  if (!ready.length) stop('還沒有任何入庫的鏡頭。');
  const outDir = path.resolve(p.dir, p.cfg.dirs?.sheets ?? 'sheets');
  const tmp = path.join(outDir, `.frames-${process.pid}`);
  fs.mkdirSync(tmp, { recursive: true });
  const cols = Math.max(1, Number(flags.cols ?? 4));
  ready.forEach((s, i) => {
    const r = p.state.shots[s.id];
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(r.probe.duration / 2), '-i', path.resolve(p.dir, r.file), '-frames:v', '1',
      '-vf', 'scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2:color=0x202020', path.join(tmp, `${String(i).padStart(4, '0')}.jpg`)]);
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = path.join(outDir, `sheet-${stamp}.jpg`);
  const rows = Math.ceil(ready.length / cols);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-framerate', '1', '-i', path.join(tmp, '%04d.jpg'), '-frames:v', '1', '-vf', `tile=${cols}x${rows}:padding=6:margin=6`, out]);
  fs.rmSync(tmp, { recursive: true, force: true });
  const order = ready.map((s, i) => ({ row: Math.floor(i / cols) + 1, col: (i % cols) + 1, id: s.id, status: statusOf(p, s.id) }));
  fs.writeFileSync(out.replace(/\.jpg$/, '.json'), JSON.stringify(order, null, 2) + '\n');
  console.log(`接觸表：${out}（每格取片中一格，由左到右、由上到下）`);
  for (const o of order) console.log(`  第 ${o.row} 列第 ${o.col} 格 = ${o.id}（${o.status}）`);
  console.log('目檢三件事：① 畫風與定妝一致　② 臉沒中途換人或出現分身　③ 無亂字、無上下黑邊');
}

function cmdReview(p, id, verdict, flags) {
  findShot(p, id);
  const r = rec(p, id);
  if (!['downloaded', 'failed-check', 'passed', 'rejected'].includes(r.status)) stop(`${id} 目前是 ${r.status}，還沒有可裁決的入庫成品。`);
  if (verdict === 'pass') {
    if (r.status === 'failed-check' && !flags.force) stop(`${id} 技術驗收未過（${r.techFails.join('；')}）。確定要放行就加 --force 並附 --note 說明。`);
    r.status = 'passed';
  } else if (verdict === 'reject') r.status = 'rejected';
  else stop('裁決只能是 pass 或 reject。');
  r.review = { verdict, note: flags.note ?? null, at: new Date().toISOString() };
  saveState(p, { type: 'review', id, verdict, note: flags.note });
  console.log(`${id} → ${r.status}${flags.note ? `（${flags.note}）` : ''}`);
}

function cmdStatus(p, flags) {
  const rows = p.cfg.shots.map((s) => {
    const r = p.state.shots[s.id] ?? {};
    return { id: s.id, status: r.status ?? 'planned', attempts: r.attempts ?? 0, credits: HOLDS_CREDITS.has(r.status) ? r.creditsHeld ?? 0 : 0, file: r.file ?? null, note: r.review?.note ?? r.note ?? null };
  });
  const count = (st) => rows.filter((r) => r.status === st).length;
  const summary = { project: p.cfg.project, total: rows.length, passed: count('passed'), creditsUsed: committedCredits(p), maxCredits: p.cfg.budget?.maxCredits ?? null, unknown: rows.filter((r) => r.status === 'unknown').map((r) => r.id) };
  if (flags.json) { console.log(JSON.stringify({ summary, rows }, null, 2)); return; }
  console.log(`${summary.project}　通過 ${summary.passed}/${summary.total}　點數 ${summary.creditsUsed}${summary.maxCredits != null ? `/${summary.maxCredits}` : ''}`);
  for (const r of rows) console.log(`  ${r.id.padEnd(10)} ${r.status.padEnd(13)} 送出 ${r.attempts} 次　${r.credits} 點${r.file ? `　${r.file}` : ''}${r.note ? `　｜${r.note}` : ''}`);
  if (summary.unknown.length) console.log(`⚠️ 結果不明：${summary.unknown.join('、')}。先查 Flow 圖庫與點數紀錄，不要重送。`);
  const next = rows.find((r) => r.status === 'planned');
  if (next) console.log(`下一支：flowctl submit ${next.id} --dry-run`);
}

const HELP = `flowctl — Google Flow 生片台帳（不登入、不呼叫 Flow、不代按扣點）

  flowctl init    [--dir D]                         建立 ${SHOTS_FILE} 範本
  flowctl lint    [--json]                          檢查全部鏡頭的提示詞與參數
  flowctl submit  <編號> [--dry-run] [--balance N] [--retry]
                                                    過閘門、印操作卡、記錄送出（--balance＝送出前餘額）
  flowctl resolve <編號> unknown|sent|not-sent [--note 說明]
                                                    送出結果不明時先標記，查清楚後再改
  flowctl ingest  <編號> <下載檔> [--balance N] [--keep]
                                                    搬入成品夾、算 SHA-256、技術驗收（--balance＝下載後餘額）
  flowctl sheet   [--cols 4]                        出片中接觸表給導演目檢
  flowctl review  <編號> pass|reject [--note 說明] [--force]
  flowctl status  [--json]

  所有指令可加 --dir D 指定專案資料夾（預設目前資料夾）。`;

export function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const [cmd, a, b] = pos;
  const dir = path.resolve(flags.dir ?? '.');
  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return; }
  if (cmd === 'init') return cmdInit(dir);
  const p = loadProject(dir);
  if (cmd === 'lint') return cmdLint(p, flags);
  if (cmd === 'submit') return cmdSubmit(p, a, flags);
  if (cmd === 'resolve') return cmdResolve(p, a, b, flags);
  if (cmd === 'ingest') return cmdIngest(p, a, b && path.resolve(b), flags);
  if (cmd === 'sheet') return cmdSheet(p, flags);
  if (cmd === 'review') return cmdReview(p, a, b, flags);
  if (cmd === 'status') return cmdStatus(p, flags);
  stop(`不認得的指令：${cmd}\n\n${HELP}`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(e.message);
    process.exitCode = 2;
  }
}
