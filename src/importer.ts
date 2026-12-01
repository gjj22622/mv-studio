// MV 專案建案與素材匯入引擎（100% 跨平台通用 · 零外部 npm 依賴）
// 支援：
//   1) 瀏覽器選檔 / 拖拉上傳建案（直接存入本機 uploads/<projectId>/）
//   2) 指定本機資料夾零複製建案（適合數 GB 大素材）
//   3) 內建 120 BPM 雙畫幅示範 MV 一鍵生成（純 FFmpeg 3 秒產生，開箱即玩）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AspectMode,
  MediaAsset,
  Project,
  SubtitleCue,
  TimelineMarker,
  VideoClip,
} from './schema.ts';
import { defaultGrade } from './schema.ts';
import { analyzeAudioBeats } from './audio_beats.ts';

const execFileAsync = promisify(execFile);

const MEDIA_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.png', '.jpg', '.jpeg', '.webp']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

export async function probeVideoMeta(
  filePath: string
): Promise<{ duration: number; width?: number; height?: number; fps?: number }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,r_frame_rate:format=duration',
      '-of', 'json',
      filePath,
    ]);
    const data = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{ width?: number; height?: number; r_frame_rate?: string }>;
    };
    const dur = Number(data.format?.duration ?? 4.0) || 4.0;
    const st = data.streams?.[0];
    let fps = 25;
    if (st?.r_frame_rate && st.r_frame_rate.includes('/')) {
      const [n, d] = st.r_frame_rate.split('/').map(Number);
      if (d > 0) fps = Number((n / d).toFixed(2));
    }
    return { duration: Number(dur.toFixed(3)), width: st?.width, height: st?.height, fps };
  } catch {
    return { duration: 4.0 };
  }
}

export async function buildAssetFromFile(
  filePath9: string,
  filePath16?: string,
  customId?: string,
  tags: string[] = []
): Promise<MediaAsset> {
  const abs9 = path.resolve(filePath9);
  const abs16 = filePath16 && fs.existsSync(filePath16) ? path.resolve(filePath16) : abs9;
  const ext = path.extname(abs9).toLowerCase();
  const isImg = IMAGE_EXTS.has(ext);
  const rawBase = path.basename(abs9, ext);
  const id = (customId || rawBase).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '_');
  const meta = isImg ? { duration: 6.0 } : await probeVideoMeta(abs9);

  return {
    id,
    name: rawBase,
    kind: isImg ? 'image' : 'video',
    path9x16: abs9,
    path16x9: abs16,
    still9x16: isImg ? abs9 : undefined,
    still16x9: isImg ? abs16 : undefined,
    forceStill: isImg,
    duration: meta.duration,
    width: meta.width,
    height: meta.height,
    fps: meta.fps,
    tags: tags.length > 0 ? tags : [isImg ? 'image' : 'video'],
    note: '',
  };
}

/** 依音檔路徑 + 素材清單自動分析節拍並排鏡建案 */
export async function assembleMvProject(opts: {
  id?: string;
  name: string;
  audioPath: string;
  assets: MediaAsset[];
  aspect?: AspectMode;
  beatsPerCut?: number;
  cacheDir: string;
}): Promise<Project> {
  const absAudio = opts.audioPath ? path.resolve(opts.audioPath) : '';
  const hasAudio = Boolean(absAudio && fs.existsSync(absAudio));
  const analysis = hasAudio ? await analyzeAudioBeats(absAudio, opts.cacheDir) : undefined;
  const duration = analysis?.duration ?? Math.max(16, opts.assets.length * 4);

  const clips: VideoClip[] = [];
  const beatsPerCut = Math.max(1, Math.min(16, opts.beatsPerCut ?? 4));

  if (opts.assets.length > 0) {
    if (analysis && analysis.beats.length >= 2) {
      const grid: number[] = [];
      for (let i = analysis.barPhase; i < analysis.beats.length; i += beatsPerCut) {
        grid.push(analysis.beats[i]);
      }
      if (grid.length === 0 || grid[0] > 0.2) grid.unshift(0);
      if (grid[grid.length - 1] < duration - 0.2) grid.push(duration);

      for (let i = 0; i < grid.length - 1; i++) {
        const s = grid[i];
        const e = grid[i + 1];
        if (e - s < 0.25) continue;
        const asset = opts.assets[i % opts.assets.length];
        clips.push({
          id: `clip_${crypto.randomBytes(4).toString('hex')}`,
          assetId: asset.id,
          trackId: 'V1',
          start: Number(s.toFixed(3)),
          duration: Number((e - s).toFixed(3)),
          sourceStart: 0,
          speed: 1.0,
          zoom: 0.04,
          flash: i > 0 && i % 4 === 0 ? 'gold' : 'none',
          fadeIn: i === 0 ? 0.6 : 0,
          fadeOut: i === grid.length - 2 ? 0.6 : 0,
          transitionIn: 'none',
          transitionDuration: 0.3,
          grade: defaultGrade('none'),
          label: asset.name,
        });
      }
    } else {
      let cur = 0;
      for (let i = 0; i < opts.assets.length; i++) {
        const asset = opts.assets[i];
        const dur = Math.min(4.0, Math.max(1.5, asset.duration || 4.0));
        clips.push({
          id: `clip_${crypto.randomBytes(4).toString('hex')}`,
          assetId: asset.id,
          trackId: 'V1',
          start: Number(cur.toFixed(3)),
          duration: Number(dur.toFixed(3)),
          sourceStart: 0,
          speed: 1.0,
          zoom: 0.04,
          flash: 'none',
          fadeIn: i === 0 ? 0.5 : 0,
          fadeOut: i === opts.assets.length - 1 ? 0.5 : 0,
          transitionIn: 'none',
          transitionDuration: 0.3,
          grade: defaultGrade('none'),
          label: asset.name,
        });
        cur += dur;
      }
    }
  }

  const slug =
    opts.name
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '_')
      .replace(/^_|_$/g, '') || `mv_${Date.now()}`;

  return {
    id: opts.id || `${slug}_${crypto.randomBytes(2).toString('hex')}`,
    name: opts.name,
    version: 1,
    aspect: opts.aspect ?? '9:16',
    fps: 25,
    duration: Number(duration.toFixed(3)),
    audioPath: absAudio,
    focusTag: 'hero',
    focusTagLabel: '主鏡佔比',
    forbiddenSubWords: [],
    goldHighlights: ['MV Studio', 'Editroom', 'AI'],
    inPoint: null,
    outPoint: null,
    assets: opts.assets,
    clips,
    subtitles: [],
    markers: [{ id: 'mk_start', time: 0, label: '起點', color: '#38bdf8', kind: 'section' }],
    musicAnalysis: analysis,
    updatedAt: new Date().toISOString(),
  };
}

/** 從本機資料夾路徑建立新 MV 專案（零複製模式） */
export async function createNewMvProject(opts: {
  name: string;
  audioPath: string;
  mediaDir9x16: string;
  mediaDir16x9?: string;
  aspect?: AspectMode;
  beatsPerCut?: number;
  cacheDir: string;
}): Promise<Project> {
  const absAudio = path.resolve(opts.audioPath);
  if (!fs.existsSync(absAudio)) throw new Error(`找不到音檔：${absAudio}`);

  const dir9 = path.resolve(opts.mediaDir9x16);
  const dir16 = opts.mediaDir16x9 ? path.resolve(opts.mediaDir16x9) : undefined;
  const assets: MediaAsset[] = [];

  if (fs.existsSync(dir9)) {
    const files = fs
      .readdirSync(dir9)
      .filter((f) => MEDIA_EXTS.has(path.extname(f).toLowerCase()))
      .sort();

    for (const f of files) {
      const full9 = path.join(dir9, f);
      let full16: string | undefined;
      if (dir16 && fs.existsSync(dir16)) {
        const cand = path.join(dir16, f);
        if (fs.existsSync(cand)) full16 = cand;
      }
      assets.push(await buildAssetFromFile(full9, full16));
    }
  }

  return assembleMvProject({
    name: opts.name,
    audioPath: absAudio,
    assets,
    aspect: opts.aspect,
    beatsPerCut: opts.beatsPerCut,
    cacheDir: opts.cacheDir,
  });
}

/**
 * 3 秒純 FFmpeg 生成內建 120 BPM 雙畫幅示範 MV（9:16 + 16:9 成對合成素材）
 * 讓任何剛 clone 專案的新使用者免備素材就能立即體驗 WebGL2 調色、對拍快剪、雙層字幕、MCP 與 MP4 輸出！
 */
export async function createBuiltinDemoProject(uploadsDir: string, cacheDir: string): Promise<Project> {
  const demoDir = path.join(uploadsDir, 'demo_mv_120bpm');
  const dir9 = path.join(demoDir, '9x16');
  const dir16 = path.join(demoDir, '16x9');
  fs.mkdirSync(dir9, { recursive: true });
  fs.mkdirSync(dir16, { recursive: true });

  const demoAudio = path.join(demoDir, 'demo_beat_120bpm.wav');
  if (!fs.existsSync(demoAudio)) {
    // 120 BPM（每 0.5 秒一拍）合成電子大鼓 + 溫暖和弦 16 秒音軌
    const expr =
      '0.55*sin(2*PI*58*t*exp(-14*mod(t,0.5)))*exp(-12*mod(t,0.5))' +
      '+0.18*sin(2*PI*220*t)*exp(-2.5*mod(t,2))' +
      '+0.14*sin(2*PI*277.18*t)*exp(-2.5*mod(t,2))' +
      '+0.12*sin(2*PI*329.63*t)*exp(-2.5*mod(t,2))';
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `aevalsrc='${expr}':s=44100:d=16`,
      '-ac', '2',
      demoAudio,
    ]);
  }

  const specs = [
    {
      id: 'DEMO_01',
      name: '霓虹流光序幕',
      note: '開場冷藍動態光暈',
      look: 'cold',
      tags: ['hero', 'demo'],
      gen: (w: number, h: number) =>
        `gradients=s=${w}x${h}:r=25:d=4.2:n=3:c0=#09152b:c1=#1d4ed8:c2=#38bdf8:speed=0.06:type=linear`,
    },
    {
      id: 'DEMO_02',
      name: '晨光金浪推鏡',
      note: '副歌暖金能量光束',
      look: 'epic_gold',
      tags: ['hero', 'demo'],
      gen: (w: number, h: number) =>
        `gradients=s=${w}x${h}:r=25:d=4.2:n=3:c0=#241105:c1=#b45309:c2=#fbbf24:speed=0.07:type=radial`,
    },
    {
      id: 'DEMO_03',
      name: '熾紅節拍脈衝',
      note: '高潮重擊紅金波紋',
      look: 'bright_red',
      tags: ['demo'],
      gen: (w: number, h: number) =>
        `gradients=s=${w}x${h}:r=25:d=4.2:n=3:c0=#2a070c:c1=#b91c1c:c2=#fb923c:speed=0.08:type=spiral`,
    },
    {
      id: 'DEMO_04',
      name: '星夜收束遠景',
      note: '尾奏青橙電影漸層',
      look: 'teal_orange',
      tags: ['hero', 'demo'],
      gen: (w: number, h: number) =>
        `gradients=s=${w}x${h}:r=25:d=4.2:n=3:c0=#071e26:c1=#0f766e:c2=#f59e0b:speed=0.05:type=circular`,
    },
  ];

  await Promise.all(
    specs.map(async (sp) => {
      const f9 = path.join(dir9, `${sp.id}.mp4`);
      const f16 = path.join(dir16, `${sp.id}.mp4`);
      const tasks: Array<Promise<unknown>> = [];
      if (!fs.existsSync(f9)) {
        tasks.push(
          execFileAsync('ffmpeg', [
            '-v', 'error', '-y',
            '-f', 'lavfi', '-i', sp.gen(360, 640),
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
            f9,
          ])
        );
      }
      if (!fs.existsSync(f16)) {
        tasks.push(
          execFileAsync('ffmpeg', [
            '-v', 'error', '-y',
            '-f', 'lavfi', '-i', sp.gen(640, 360),
            '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
            f16,
          ])
        );
      }
      await Promise.all(tasks);
    })
  );

  const assets: MediaAsset[] = specs.map((sp) => ({
    id: sp.id,
    name: sp.name,
    kind: 'video',
    path9x16: path.join(dir9, `${sp.id}.mp4`),
    path16x9: path.join(dir16, `${sp.id}.mp4`),
    duration: 4.2,
    width: 360,
    height: 640,
    fps: 25,
    tags: sp.tags,
    note: sp.note,
  }));

  const analysis = await analyzeAudioBeats(demoAudio, cacheDir);

  const clips: VideoClip[] = [
    {
      id: 'demo_c1',
      assetId: 'DEMO_01',
      trackId: 'V1',
      start: 0.0,
      duration: 4.0,
      sourceStart: 0,
      speed: 1.0,
      zoom: 0.04,
      flash: 'none',
      fadeIn: 0.5,
      fadeOut: 0,
      transitionIn: 'none',
      transitionDuration: 0.3,
      grade: defaultGrade('cold'),
      label: '開場・冷藍流光',
    },
    {
      id: 'demo_c2',
      assetId: 'DEMO_02',
      trackId: 'V1',
      start: 4.0,
      duration: 4.0,
      sourceStart: 0,
      speed: 1.0,
      zoom: 0.06,
      flash: 'white',
      fadeIn: 0,
      fadeOut: 0,
      transitionIn: 'none',
      transitionDuration: 0.3,
      grade: defaultGrade('epic_gold'),
      label: '重拍爆發・史詩金輝',
    },
    {
      id: 'demo_c3',
      assetId: 'DEMO_03',
      trackId: 'V1',
      start: 8.0,
      duration: 4.0,
      sourceStart: 0,
      speed: 1.0,
      zoom: 0.06,
      flash: 'gold',
      fadeIn: 0,
      fadeOut: 0,
      transitionIn: 'none',
      transitionDuration: 0.3,
      grade: defaultGrade('bright_red'),
      label: '高潮對拍・慶典紅金',
    },
    {
      id: 'demo_c4',
      assetId: 'DEMO_04',
      trackId: 'V1',
      start: 12.0,
      duration: 4.0,
      sourceStart: 0,
      speed: 1.0,
      zoom: 0.04,
      flash: 'none',
      fadeIn: 0,
      fadeOut: 0.6,
      transitionIn: 'none',
      transitionDuration: 0.3,
      grade: defaultGrade('teal_orange'),
      label: '尾奏收束・青橙電影',
    },
  ];

  const subtitles: SubtitleCue[] = [
    {
      id: 'dsub_1',
      start: 0.5,
      end: 3.8,
      kind: 'zh',
      main: '歡迎使用 MV Studio 剪輯工作台',
      sub: '',
      tailo: '',
    },
    {
      id: 'dsub_2',
      start: 4.0,
      end: 7.8,
      kind: 'tw',
      main: '雙畫幅即時切換  對拍零延遲',
      sub: '9:16 直式與 16:9 寬銀幕同步預覽',
      tailo: 'WebGL2 3D LUT · FFT Beat Grid',
    },
    {
      id: 'dsub_3',
      start: 8.0,
      end: 11.8,
      kind: 'classical',
      main: '原生 AI Agent MCP 協作剪輯',
      sub: '',
      tailo: '',
    },
    {
      id: 'dsub_4',
      start: 12.0,
      end: 15.5,
      kind: 'zh',
      main: '點擊「＋新 MV」立刻載入你的歌曲與鏡頭',
      sub: '',
      tailo: '',
    },
  ];

  const markers: TimelineMarker[] = [
    { id: 'dmk_1', time: 0.0, label: '前奏起點', color: '#38bdf8', kind: 'section' },
    { id: 'dmk_2', time: 4.0, label: '核心對點 #1 (白閃)', color: '#ff4d4f', kind: 'core_hit' },
    { id: 'dmk_3', time: 8.0, label: '核心對點 #2 (金閃)', color: '#fbbf24', kind: 'core_hit' },
    { id: 'dmk_4', time: 12.0, label: '尾奏收束', color: '#34d399', kind: 'section' },
  ];

  return {
    id: 'demo_mv_120bpm',
    name: 'MV Studio 內建示範專案 (120 BPM · 雙畫幅)',
    version: 1,
    aspect: '9:16',
    fps: 25,
    duration: analysis.duration,
    audioPath: demoAudio,
    focusTag: 'hero',
    focusTagLabel: '主鏡佔比',
    forbiddenSubWords: [],
    goldHighlights: ['MV Studio', '雙畫幅即時切換', 'AI Agent MCP'],
    inPoint: null,
    outPoint: null,
    assets,
    clips,
    subtitles,
    markers,
    musicAnalysis: analysis,
    updatedAt: new Date().toISOString(),
  };
}
