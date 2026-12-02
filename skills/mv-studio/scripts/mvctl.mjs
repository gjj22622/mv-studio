#!/usr/bin/env node
// mvctl.mjs — MV Studio 跨專案・跨 AI 零依賴控制 CLI（Node 24+）
// 讓 Antigravity / Claude Code / OpenAI Codex / Cursor 等任何 AI 在任意專案資料夾直接操控本機 MV Studio。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  'MVStudio',
  '.mvstudio_qa',
  'cache',
]);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function getPort(flags) {
  return Number(flags.port || process.env.MV_STUDIO_PORT || 47920);
}

function getBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

async function isServerAlive(port) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(`${getBaseUrl(port)}/api/state`, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok;
  } catch {
    return false;
  }
}

function findStudioRoot() {
  const home = os.homedir();
  const candidates = [
    process.env.MV_STUDIO_HOME,
    path.join(home, 'tools', 'mv-studio'),
    path.join(home, 'mv-studio'),
    path.join(home, 'MVStudio'),
    // 本檔放在 repo 內 skills/mv-studio/scripts/ 時，往上三層就是 MV Studio 本體
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'src', 'server.ts'))) {
      return path.resolve(dir);
    }
  }
  return null;
}

function autoCloneStudio() {
  const target = path.join(os.homedir(), 'tools', 'mv-studio');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  execFileSync('git', ['clone', 'https://github.com/gjj22622/mv-studio.git', target], {
    stdio: 'inherit',
  });
  return target;
}

async function ensureServer(port, allowClone = false) {
  if (await isServerAlive(port)) {
    return {
      ok: true,
      url: getBaseUrl(port),
      mcpUrl: `${getBaseUrl(port)}/mcp`,
      studioRoot: findStudioRoot(),
      startedNow: false,
    };
  }

  let studioRoot = findStudioRoot();
  if (!studioRoot) {
    if (!allowClone) {
      throw new Error(
        '找不到本機 MVStudio，請設定環境變數 MV_STUDIO_HOME，或執行 ensure --clone 自動從 GitHub 下載。'
      );
    }
    studioRoot = autoCloneStudio();
  }

  const serverTs = path.join(studioRoot, 'src', 'server.ts');
  const child = spawn(process.execPath, [serverTs], {
    cwd: studioRoot,
    env: { ...process.env, PORT: String(port) },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isServerAlive(port)) {
      return {
        ok: true,
        url: getBaseUrl(port),
        mcpUrl: `${getBaseUrl(port)}/mcp`,
        studioRoot,
        startedNow: true,
        pid: child.pid,
      };
    }
  }
  throw new Error(`MV Studio 啟動逾時（${getBaseUrl(port)}），請檢查 Node 24 與 FFmpeg 是否正常安裝。`);
}

function classifyDirHint(dirPath) {
  const lower = dirPath.toLowerCase();
  if (/(9x16|9_16|9-16|vertical|shorts|reels|直式|直屏|直版)/.test(lower)) return '9x16';
  if (/(16x9|16_9|16-9|horizontal|landscape|wide|橫式|橫屏|橫版)/.test(lower)) return '16x9';
  return 'mixed';
}

function scanProjectDir(rootDir, maxDepth = 4) {
  const absRoot = path.resolve(rootDir || process.cwd());
  const audioFiles = [];
  const mediaDirMap = new Map();

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    let videos = 0;
    let images = 0;
    const samples = [];

    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
          walk(full, depth + 1);
        }
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (AUDIO_EXTS.has(ext)) {
          const stat = fs.statSync(full);
          audioFiles.push({
            path: full,
            rel: path.relative(absRoot, full),
            sizeMB: Number((stat.size / 1024 / 1024).toFixed(2)),
          });
        } else if (VIDEO_EXTS.has(ext)) {
          videos++;
          if (samples.length < 5) samples.push(ent.name);
        } else if (IMAGE_EXTS.has(ext)) {
          images++;
          if (samples.length < 5) samples.push(ent.name);
        }
      }
    }

    if (videos + images > 0) {
      mediaDirMap.set(dir, {
        path: dir,
        rel: path.relative(absRoot, dir) || '.',
        hint: classifyDirHint(path.relative(absRoot, dir) || path.basename(dir)),
        videos,
        images,
        total: videos + images,
        samples,
      });
    }
  }

  walk(absRoot, 0);

  const isNoisePath = (rel) => /(可刪除|trash|tmp|temp|backup|bak|archive|06_work|qa_|segs|cache)/i.test(rel);
  const mediaDirs = [...mediaDirMap.values()].sort((a, b) => {
    const na = isNoisePath(a.rel) ? 1 : 0;
    const nb = isNoisePath(b.rel) ? 1 : 0;
    return na - nb || b.videos - a.videos || b.total - a.total;
  });
  audioFiles.sort((a, b) => {
    const na = isNoisePath(a.rel) ? 1 : 0;
    const nb = isNoisePath(b.rel) ? 1 : 0;
    const da = /(定稿|final|master)/i.test(a.rel) ? 0 : 1;
    const db = /(定稿|final|master)/i.test(b.rel) ? 0 : 1;
    return na - nb || da - db || b.sizeMB - a.sizeMB;
  });

  const cleanMediaDirs = mediaDirs.filter((d) => !isNoisePath(d.rel));
  const pool = cleanMediaDirs.length > 0 ? cleanMediaDirs : mediaDirs;
  const suggested9 =
    pool.find((d) => d.hint === '9x16' && d.videos > 0) ||
    pool.find((d) => d.hint === '9x16') ||
    pool.find((d) => d.videos > 0) ||
    pool[0] ||
    null;
  const suggested16 =
    pool.find((d) => d.hint === '16x9' && d.videos > 0 && d.path !== suggested9?.path) ||
    pool.find((d) => d.hint === '16x9' && d.path !== suggested9?.path) ||
    null;

  return {
    projectRoot: absRoot,
    suggestedName: path.basename(absRoot),
    audioFiles,
    mediaDirs,
    suggestion: {
      audioPath: audioFiles[0]?.path || null,
      mediaDir9x16: suggested9?.path || null,
      mediaDir16x9: suggested16?.path || null,
    },
  };
}

async function apiJson(port, method, endpoint, body) {
  const res = await fetch(`${getBaseUrl(port)}${endpoint}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${endpoint}: ${data.error || text}`);
  }
  return data;
}

async function callMcpTool(port, toolName, argsObj, agentName = 'AI-Agent', saveImagePath = null) {
  const mcpUrl = `${getBaseUrl(port)}/mcp`;

  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: agentName, version: '1.0.0' },
      },
    }),
  });
  const sid = initRes.headers.get('mcp-session-id') || '';

  const callRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(sid ? { 'Mcp-Session-Id': sid } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: argsObj || {} },
    }),
  });
  const payload = await callRes.json();
  if (payload.error) {
    throw new Error(`MCP error (${payload.error.code}): ${payload.error.message}`);
  }

  const content = payload.result?.content || [];
  const texts = [];
  const savedImages = [];

  let imgIndex = 0;
  for (let idx = 0; idx < content.length; idx++) {
    const item = content[idx];
    if (item.type === 'text') {
      texts.push(item.text);
    } else if (item.type === 'image' && item.data) {
      const ext = (item.mimeType || '').includes('png') ? '.png' : '.jpg';
      let outPath = saveImagePath;
      if (!outPath) {
        const qaDir = path.join(os.tmpdir(), 'mvstudio_qa');
        fs.mkdirSync(qaDir, { recursive: true });
        outPath = path.join(qaDir, `${toolName}_${Date.now()}_${imgIndex}${ext}`);
      } else if (imgIndex > 0) {
        const parsed = path.parse(outPath);
        outPath = path.join(parsed.dir, `${parsed.name}_${imgIndex}${parsed.ext || ext}`);
      }
      imgIndex++;
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(item.data, 'base64'));
      savedImages.push(path.resolve(outPath));
    }
  }

  return { texts, savedImages, isError: Boolean(payload.result?.isError) };
}

async function runExportAndCopy(port, flags) {
  const aspect = flags.aspect === '16:9' ? '16:9' : '9:16';
  const rangeMode = flags.range === 'in_out' ? 'in_out' : 'full';
  const includeSubtitles = flags['no-subs'] ? false : true;
  const normalizeLoudness = Boolean(flags.lufs);
  const filename = typeof flags.filename === 'string' ? flags.filename : undefined;

  const start = await apiJson(port, 'POST', '/api/export/video', {
    aspect,
    rangeMode,
    includeSubtitles,
    normalizeLoudness,
    filename,
  });
  const jobId = start.jobId;
  if (!jobId) throw new Error('未取得算圖 jobId');

  let job;
  while (true) {
    await new Promise((r) => setTimeout(r, 1200));
    job = await apiJson(port, 'GET', `/api/export/job/${encodeURIComponent(jobId)}`);
    if (job.status === 'done' || job.status === 'error') break;
  }
  if (job.status === 'error') {
    throw new Error(`算圖失敗：${job.error || job.message}`);
  }

  let copiedTo = null;
  if (typeof flags.out === 'string' && job.outputPath && fs.existsSync(job.outputPath)) {
    let dest = path.resolve(flags.out);
    if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) {
      dest = path.join(dest, path.basename(job.outputPath));
    } else if (!path.extname(dest)) {
      fs.mkdirSync(dest, { recursive: true });
      dest = path.join(dest, path.basename(job.outputPath));
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
    }
    fs.copyFileSync(job.outputPath, dest);
    copiedTo = dest;
  }

  const finalPath = copiedTo || job.outputPath;
  const sizeMB = finalPath && fs.existsSync(finalPath)
    ? Number((fs.statSync(finalPath).size / 1024 / 1024).toFixed(2))
    : null;

  return {
    ok: true,
    jobId,
    aspect,
    rangeMode,
    studioOutputPath: job.outputPath,
    projectOutputPath: copiedTo,
    sizeMB,
  };
}

function printUsage() {
  console.log(`mvctl.mjs — MV Studio 跨專案控制 CLI（Node 24+ 零依賴）

用法：
  node mvctl.mjs ensure [--port 47920] [--clone]
  node mvctl.mjs scan [專案資料夾，預設 .]
  node mvctl.mjs init --name "專案名" --audio <音檔> --dir9 <素材夾> [--dir16 <橫式夾>] [--beats 4]
  node mvctl.mjs projects
  node mvctl.mjs load <projectId>
  node mvctl.mjs add-media --file <檔案絕對路徑> [--aspect 9:16|16:9]
  node mvctl.mjs mcp <toolName> ['{"key":"val"}'] [--save-image <out.jpg>] [--agent "Claude"]
  node mvctl.mjs export --aspect <9:16|16:9> [--range full|in_out] [--no-subs] [--lufs] [--filename <名>] [--out <目標路徑>]
  node mvctl.mjs fcpxml --aspect <9:16|16:9> [--out <目標路徑>]
`);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const port = getPort(flags);

  if (!cmd || cmd === 'help' || flags.help) {
    printUsage();
    return;
  }

  if (cmd === 'ensure') {
    const res = await ensureServer(port, Boolean(flags.clone));
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'scan') {
    const res = scanProjectDir(pos[1] || process.cwd(), Number(flags.depth || 4));
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'init') {
    await ensureServer(port, Boolean(flags.clone));
    if (!flags.audio || !flags.dir9) {
      throw new Error('init 需要 --audio <音檔路徑> 與 --dir9 <素材資料夾路徑>');
    }
    const state = await apiJson(port, 'POST', '/api/project/new', {
      name: String(flags.name || path.basename(process.cwd())),
      audioPath: path.resolve(String(flags.audio)),
      mediaDir9x16: path.resolve(String(flags.dir9)),
      mediaDir16x9: flags.dir16 ? path.resolve(String(flags.dir16)) : undefined,
      beatsPerCut: Number(flags.beats || 4),
    });
    const proj = state.project || {};
    console.log(
      JSON.stringify(
        {
          ok: true,
          uiUrl: getBaseUrl(port),
          projectId: proj.id,
          name: proj.name,
          bpm: proj.musicAnalysis?.bpm ?? null,
          duration: proj.duration,
          assetCount: proj.assets?.length ?? 0,
          clipCount: proj.clips?.length ?? 0,
          assetIds: (proj.assets || []).map((a) => a.id),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'projects') {
    await ensureServer(port, false);
    const state = await apiJson(port, 'GET', '/api/state');
    console.log(
      JSON.stringify(
        {
          currentId: state.project?.id,
          currentName: state.project?.name,
          projects: state.projects || [],
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'load') {
    await ensureServer(port, false);
    const id = pos[1] || String(flags.id || '');
    if (!id) throw new Error('請指定 projectId');
    const state = await apiJson(port, 'POST', '/api/project/load', { id });
    console.log(
      JSON.stringify(
        {
          ok: true,
          projectId: state.project?.id,
          name: state.project?.name,
          duration: state.project?.duration,
          clipCount: state.project?.clips?.length ?? 0,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === 'add-media') {
    await ensureServer(port, false);
    const file = flags.file || pos[1];
    if (!file) throw new Error('請提供 --file <絕對路徑>');
    const res = await apiJson(port, 'POST', '/api/media/add-uploaded', {
      filePath: path.resolve(String(file)),
      aspect: flags.aspect === '16:9' ? '16:9' : '9:16',
    });
    console.log(JSON.stringify({ ok: true, asset: res.asset }, null, 2));
    return;
  }

  if (cmd === 'mcp') {
    await ensureServer(port, false);
    const toolName = pos[1];
    if (!toolName) throw new Error('請指定 MCP 工具名稱，例如：mcp get_project');
    let argsObj = {};
    if (typeof flags['args-file'] === 'string') {
      argsObj = JSON.parse(fs.readFileSync(path.resolve(flags['args-file']), 'utf8'));
    } else if (flags.stdin) {
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw) argsObj = JSON.parse(raw);
    } else if (pos[2]) {
      argsObj = JSON.parse(pos[2]);
    } else if (typeof flags.args === 'string') {
      argsObj = JSON.parse(flags.args);
    }
    const out = await callMcpTool(
      port,
      toolName,
      argsObj,
      typeof flags.agent === 'string' ? flags.agent : 'AI-Agent',
      typeof flags['save-image'] === 'string' ? flags['save-image'] : null
    );
    for (const t of out.texts) console.log(t);
    for (const img of out.savedImages) console.log(`SAVED_IMAGE=${img}`);
    if (out.isError) process.exitCode = 1;
    return;
  }

  if (cmd === 'export') {
    await ensureServer(port, false);
    const out = await runExportAndCopy(port, flags);
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'fcpxml') {
    await ensureServer(port, false);
    const aspect = flags.aspect === '16:9' ? '16:9' : '9:16';
    const res = await apiJson(port, 'POST', '/api/export/fcpxml', { aspect });
    let copiedTo = null;
    if (typeof flags.out === 'string' && res.outputPath && fs.existsSync(res.outputPath)) {
      let dest = path.resolve(flags.out);
      if (fs.existsSync(dest) && fs.statSync(dest).isDirectory()) {
        dest = path.join(dest, path.basename(res.outputPath));
      } else {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
      }
      fs.copyFileSync(res.outputPath, dest);
      copiedTo = dest;
    }
    console.log(JSON.stringify({ ok: true, studioOutputPath: res.outputPath, projectOutputPath: copiedTo }, null, 2));
    return;
  }

  throw new Error(`未知指令：${cmd}`);
}

main().catch((err) => {
  console.error('[mvctl 錯誤]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
