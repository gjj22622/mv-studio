// 影像擷取（縮圖 / Contact Sheet / 單幀 QA）、ASS 雙層字幕、廣播級 FFmpeg 算圖與 FCPXML 1.10 輸出

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AspectMode, MediaAsset, Project, VideoClip } from './schema.ts';
import { ensureCubeLutFile } from './color.ts';
import type { ExportJob } from './store.ts';

const execFileAsync = promisify(execFile);

function ffFilterPath(p: string): string {
  // FFmpeg Windows filter path escaping: forward slashes + escape colon and single quote
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

export function resolveAssetFile(asset: MediaAsset, aspect: AspectMode): { file: string; isImage: boolean } | null {
  const isImageExt = (p?: string) => !!p && /\.(png|jpe?g|webp|bmp)$/i.test(p);
  if (asset.forceStill) {
    const f = aspect === '16:9' ? asset.still16x9 || asset.path16x9 || asset.still9x16 : asset.still9x16 || asset.path9x16;
    return f && fs.existsSync(f) ? { file: f, isImage: true } : null;
  }
  const preferred = aspect === '16:9' ? asset.path16x9 || asset.path9x16 : asset.path9x16 || asset.path16x9;
  if (preferred && fs.existsSync(preferred)) {
    return { file: preferred, isImage: isImageExt(preferred) };
  }
  const fallback = aspect === '16:9' ? asset.still16x9 || asset.still9x16 : asset.still9x16 || asset.still16x9;
  if (fallback && fs.existsSync(fallback)) {
    return { file: fallback, isImage: true };
  }
  return null;
}

/** 產製媒體庫縮圖（JPEG 快取，240px 寬） */
export async function ensureThumbnail(
  asset: MediaAsset,
  aspect: AspectMode,
  cacheDir: string
): Promise<string | null> {
  const resolved = resolveAssetFile(asset, aspect);
  if (!resolved) return null;

  const stat = fs.statSync(resolved.file);
  const key = crypto
    .createHash('sha1')
    .update(`${resolved.file}|${stat.size}|${Math.floor(stat.mtimeMs)}|${aspect}`)
    .digest('hex')
    .slice(0, 14);
  const thumbDir = path.join(cacheDir, 'thumbs');
  fs.mkdirSync(thumbDir, { recursive: true });
  const out = path.join(thumbDir, `${asset.id}_${aspect.replace(':', 'x')}_${key}.jpg`);
  if (fs.existsSync(out)) return out;

  const args = resolved.isImage
    ? ['-v', 'error', '-y', '-i', resolved.file, '-vf', 'scale=280:-2', '-q:v', '4', out]
    : ['-v', 'error', '-y', '-ss', '0.5', '-i', resolved.file, '-frames:v', '1', '-vf', 'scale=280:-2', '-q:v', '4', out];
  try {
    await execFileAsync('ffmpeg', args);
    return fs.existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

/** 單幀抽圖（供 AI Agent 透過 MCP `get_frame` 視覺驗收） */
export async function extractFrameJpeg(
  filePath: string,
  timeSec: number,
  isImage: boolean,
  maxEdge = 640
): Promise<Buffer> {
  const vf = `scale='if(gte(iw,ih),min(${maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxEdge},ih))'`;
  const args = isImage
    ? ['-v', 'error', '-i', filePath, '-frames:v', '1', '-vf', vf, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '4', 'pipe:1']
    : [
        '-v', 'error',
        '-ss', Math.max(0, timeSec).toFixed(3),
        '-i', filePath,
        '-frames:v', '1',
        '-vf', vf,
        '-f', 'image2pipe',
        '-vcodec', 'mjpeg',
        '-q:v', '4',
        'pipe:1',
      ];
  const { stdout } = await execFileAsync('ffmpeg', args, { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
  return stdout as unknown as Buffer;
}

/**
 * 仿 Editroom `ContactSheet.swift`：一次輸出 4 欄時間戳接觸表 JPEG，
 * 讓 AI Agent 單次 tool call 就看完一整支鏡頭！
 */
export async function buildContactSheetJpeg(
  asset: MediaAsset,
  aspect: AspectMode,
  frames = 8
): Promise<{ jpeg: Buffer; times: number[] }> {
  const resolved = resolveAssetFile(asset, aspect);
  if (!resolved) throw new Error(`素材找不到檔案：${asset.id}`);
  if (resolved.isImage) {
    return { jpeg: await extractFrameJpeg(resolved.file, 0, true, 768), times: [0] };
  }

  const n = Math.max(2, Math.min(12, Math.round(frames)));
  const cols = n <= 4 ? n : n <= 6 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  const dur = Math.max(0.5, asset.duration || 4.0);
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    times.push(Number((((i + 0.5) * dur) / n).toFixed(2)));
  }

  const fpsSample = n / dur;
  const vf = [
    `fps=${fpsSample.toFixed(4)}`,
    'scale=280:-2',
    "drawtext=text='%{pts\\:hms}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4",
    `tile=${cols}x${rows}:padding=4:color=#18181b`,
  ].join(',');

  const { stdout } = await execFileAsync(
    'ffmpeg',
    ['-v', 'error', '-i', resolved.file, '-frames:v', '1', '-vf', vf, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '4', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024 }
  );
  return { jpeg: stdout as unknown as Buffer, times };
}

// ===== ASS 雙層＋拼音動態字幕生成器（含禁用錯字攔截閘門）=====

function assTime(t: number): string {
  const sec = Math.max(0, t);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

function highlightKeywords(text: string, keywords: string[], isTw: boolean): string {
  let out = text;
  const sorted = [...keywords].sort((a, b) => b.length - a.length);
  const col = isTw ? '&H005CC8FF&' : '&H006AC4F4&';
  for (const kw of sorted) {
    if (kw && out.includes(kw)) {
      out = out.split(kw).join(`{\\c${col}}${kw}{\\c&H00FFFFFF&}`);
    }
  }
  return out;
}

export function generateAssSubtitles(
  project: Project,
  aspect: AspectMode,
  offsetSec = 0,
  maxDurSec?: number
): string {
  const is16x9 = aspect === '16:9';
  const W = is16x9 ? 1920 : 1080;
  const H = is16x9 ? 1080 : 1920;
  const font =
    process.platform === 'darwin'
      ? 'PingFang TC'
      : process.platform === 'linux'
        ? 'Noto Sans CJK TC'
        : 'Microsoft JhengHei';

  const styles = is16x9
    ? [
        `Style: ZH,${font},50,&H00FFFFFF,&H000000FF,&H00120B08,&H90000000,-1,0,0,0,100,100,2,0,1,4.0,2.5,2,90,90,92,1`,
        `Style: TWMain,${font},56,&H00FFFFFF,&H000000FF,&H00120B08,&H95000000,-1,0,0,0,100,100,2,0,1,4.4,2.8,2,80,80,108,1`,
        `Style: TWSub,${font},31,&H00C8E6FF,&H000000FF,&H00120B08,&H85000000,-1,0,0,0,100,100,1.5,0,1,2.8,1.8,2,90,90,62,1`,
        `Style: Tailo,${font},23,&H008CD0FA,&H000000FF,&H00120B08,&H80000000,0,0,0,0,100,100,0.8,0,1,2.2,1.4,2,90,90,168,1`,
        `Style: Classical,${font},60,&H0070CEFF,&H000000FF,&H00120806,&H99000000,-1,0,0,0,100,100,4,0,1,5.0,3.2,2,80,80,104,1`,
        `Style: Echo,${font},112,&H0064C8FF,&H000000FF,&H00150A06,&H90000000,-1,0,0,0,100,100,4,0,1,6.0,3.8,5,60,60,0,1`,
      ]
    : [
        `Style: ZH,${font},56,&H00FFFFFF,&H000000FF,&H00120B08,&H90000000,-1,0,0,0,100,100,2,0,1,4.6,2.8,2,70,70,380,1`,
        `Style: TWMain,${font},64,&H00FFFFFF,&H000000FF,&H00120B08,&H95000000,-1,0,0,0,100,100,2,0,1,5.0,3.0,2,60,60,398,1`,
        `Style: TWSub,${font},35,&H00C8E6FF,&H000000FF,&H00120B08,&H85000000,-1,0,0,0,100,100,1.5,0,1,3.2,2.0,2,70,70,348,1`,
        `Style: Tailo,${font},26,&H008CD0FA,&H000000FF,&H00120B08,&H80000000,0,0,0,0,100,100,0.8,0,1,2.6,1.6,2,70,70,468,1`,
        `Style: Classical,${font},66,&H0070CEFF,&H000000FF,&H00120806,&H99000000,-1,0,0,0,100,100,4,0,1,5.5,3.5,2,60,60,390,1`,
        `Style: Echo,${font},118,&H0064C8FF,&H000000FF,&H00150A06,&H90000000,-1,0,0,0,100,100,4,0,1,6.5,4.0,5,60,60,0,1`,
      ];

  const events: string[] = [];
  const animStd = '{\\fad(55,55)\\fscx95\\fscy95\\t(0,95,\\fscx100\\fscy100)}';
  const echoPos1 = is16x9 ? '\\pos(960,540)' : '\\pos(540,1180)';
  const echoPos2 = is16x9 ? '\\pos(960,515)' : '\\pos(540,1140)';

  for (const cue of project.subtitles) {
    // 禁用記音字閘門
    const checkText = `${cue.main} ${cue.sub}`;
    for (const bad of project.forbiddenSubWords) {
      if (bad && checkText.includes(bad)) {
        throw new Error(`字幕攔截失敗：偵測到禁用字「${bad}」於「${cue.main}」`);
      }
    }

    let ns = cue.start - offsetSec;
    let ne = cue.end - offsetSec;
    if (ne <= 0.05) continue;
    if (maxDurSec !== undefined && ns >= maxDurSec - 0.05) continue;
    ns = Math.max(0, ns);
    if (maxDurSec !== undefined) ne = Math.min(maxDurSec, ne);
    if (ne - ns < 0.12) continue;

    if (cue.kind === 'zh') {
      events.push(`Dialogue: 2,${assTime(ns)},${assTime(ne)},ZH,,0,0,0,,${animStd}${highlightKeywords(cue.main, project.goldHighlights, false)}`);
    } else if (cue.kind === 'classical') {
      const animCl = '{\\fad(80,80)\\fscx92\\fscy92\\t(0,140,\\fscx103\\fscy103)\\t(140,260,\\fscx100\\fscy100)}';
      events.push(`Dialogue: 3,${assTime(ns)},${assTime(ne)},Classical,,0,0,0,,${animCl}${cue.main}`);
    } else if (cue.kind === 'tw') {
      events.push(`Dialogue: 3,${assTime(ns)},${assTime(ne)},TWMain,,0,0,0,,${animStd}${highlightKeywords(cue.main, project.goldHighlights, true)}`);
      if (cue.sub) {
        events.push(`Dialogue: 2,${assTime(ns)},${assTime(ne)},TWSub,,0,0,0,,{\\fad(55,55)}${cue.sub}`);
      }
      if (cue.tailo) {
        events.push(`Dialogue: 1,${assTime(ns)},${assTime(ne)},Tailo,,0,0,0,,{\\fad(55,55)}${cue.tailo}`);
      }
    } else if (cue.kind === 'echo1') {
      events.push(
        `Dialogue: 4,${assTime(ns)},${assTime(ne)},Echo,,0,0,0,,{\\an5${echoPos1}\\fad(30,90)\\fscx85\\fscy85\\t(0,220,\\fscx128\\fscy128)}${cue.main}`
      );
    } else if (cue.kind === 'echo2') {
      events.push(
        `Dialogue: 4,${assTime(ns)},${assTime(ne)},Echo,,0,0,0,,{\\an5${echoPos2}\\fad(30,110)\\fscx110\\fscy110\\t(0,240,\\fscx165\\fscy165)}${cue.main}`
      );
    }
  }

  return `[Script Info]
Title: ${project.name}
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
${styles.join('\n')}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

// ===== FCPXML 1.10 輸出（相容 DaVinci Resolve / Final Cut Pro）=====

function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fileUri(p: string): string {
  return 'file:///' + path.resolve(p).replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/').replace(/%3A/, ':');
}

export function exportFcpxml(project: Project, aspect: AspectMode, outPath: string): string {
  const fps = Math.round(project.fps || 25);
  const W = aspect === '16:9' ? 1920 : 1080;
  const H = aspect === '16:9' ? 1080 : 1920;
  const toRat = (sec: number) => `${Math.max(0, Math.round(sec * fps))}/${fps}s`;

  const assetMap = new Map<string, MediaAsset>(project.assets.map((a) => [a.id, a]));
  const resIds = new Map<string, string>();
  const resources: string[] = [
    `    <format id="r1" name="FFVideoFormat${W}x${H}p${fps}" frameDuration="1/${fps}s" width="${W}" height="${H}"/>`,
  ];

  let rIdx = 2;
  const audioRid = `r${rIdx++}`;
  if (project.audioPath && fs.existsSync(project.audioPath)) {
    resources.push(
      `    <asset id="${audioRid}" name="${xmlEsc(path.basename(project.audioPath))}" hasAudio="1" duration="${toRat(project.duration)}">`,
      `      <media-rep kind="original-media" src="${xmlEsc(fileUri(project.audioPath))}"/>`,
      '    </asset>'
    );
  }

  for (const asset of project.assets) {
    const resolved = resolveAssetFile(asset, aspect);
    if (!resolved) continue;
    const rid = `r${rIdx++}`;
    resIds.set(asset.id, rid);
    resources.push(
      `    <asset id="${rid}" name="${xmlEsc(asset.name)}" hasVideo="1" duration="${toRat(asset.duration || 4)}">`,
      `      <media-rep kind="original-media" src="${xmlEsc(fileUri(resolved.file))}"/>`,
      '    </asset>'
    );
  }

  const spine: string[] = [];
  const sorted = [...project.clips].sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const clip of sorted) {
    if (clip.start > cursor + 0.02) {
      spine.push(`            <gap name="Gap" offset="${toRat(cursor)}" duration="${toRat(clip.start - cursor)}"/>`);
    }
    const rid = resIds.get(clip.assetId);
    if (clip.isBlack || !rid) {
      spine.push(`            <gap name="Black" offset="${toRat(clip.start)}" duration="${toRat(clip.duration)}"/>`);
    } else {
      spine.push(
        `            <asset-clip ref="${rid}" name="${xmlEsc(clip.label || clip.assetId)}" offset="${toRat(clip.start)}" start="${toRat(clip.sourceStart)}" duration="${toRat(clip.duration)}"/>`
      );
    }
    cursor = Math.max(cursor, clip.start + clip.duration);
  }

  if (project.audioPath && fs.existsSync(project.audioPath)) {
    spine.push(
      `            <asset-clip ref="${audioRid}" lane="-1" name="${xmlEsc(path.basename(project.audioPath))}" offset="0/${fps}s" duration="${toRat(project.duration)}"/>`
    );
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
${resources.join('\n')}
  </resources>
  <library>
    <event name="${xmlEsc(project.name)}">
      <project name="${xmlEsc(project.name)} (${aspect})">
        <sequence format="r1" duration="${toRat(project.duration)}" tcStart="0s" tcFormat="NDF">
          <spine>
${spine.join('\n')}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, xml, 'utf8');
  return outPath;
}

// ===== 廣播級 FFmpeg 算圖引擎（25fps 整數影格鎖定 + 3D LUT + 2 格閃光 + 雙層 ASS 字幕）=====

export interface ExportOptions {
  aspect: AspectMode;
  filename?: string;
  rangeMode: 'full' | 'in_out';
  includeSubtitles: boolean;
  normalizeLoudness: boolean;
  crf?: number;
}

async function renderClipSegment(
  clip: VideoClip,
  clipFrames: number,
  asset: MediaAsset | undefined,
  aspect: AspectMode,
  fps: number,
  W: number,
  H: number,
  outMp4: string,
  cacheDir: string
): Promise<void> {
  const dur = clipFrames / fps;
  if (clip.isBlack || clip.assetId === 'BLACK' || !asset) {
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${fps}:d=${dur.toFixed(4)}`,
      '-frames:v', String(clipFrames),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p',
      outMp4,
    ]);
    return;
  }

  const resolved = resolveAssetFile(asset, aspect);
  if (!resolved) throw new Error(`算圖失敗：找不到素材檔案 ${asset.id}`);

  const inArgs: string[] = [];
  const filters: string[] = [];

  if (resolved.isImage) {
    inArgs.push('-loop', '1', '-t', (dur + 0.35).toFixed(3), '-i', resolved.file);
    const zAmt = clip.zoom || 0.04;
    const zStep = Math.max(0.0001, zAmt / Math.max(1, clipFrames));
    filters.push(
      `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`,
      `zoompan=z='min(zoom+${zStep.toFixed(6)},${(1 + zAmt).toFixed(4)})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${fps}`,
      `trim=end_frame=${clipFrames},setpts=PTS-STARTPTS`
    );
  } else {
    let ss = clip.sourceStart || 0;
    const cdur = Math.max(0.5, asset.duration || 4.0);
    let avail = Math.max(0.5, cdur - ss);
    let ptsMult = 1 / Math.max(0.25, clip.speed || 1.0);
    if (dur > avail * ptsMult - 0.08) {
      if (dur <= cdur * ptsMult - 0.08) {
        ss = 0;
        avail = cdur;
      } else {
        ss = 0;
        ptsMult = Math.min(1.85, (dur + 0.12) / Math.max(0.5, cdur));
      }
    }
    inArgs.push('-ss', ss.toFixed(3), '-i', resolved.file);
    filters.push(
      `setpts=${ptsMult.toFixed(4)}*PTS,fps=${fps}`,
      `scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}`,
      `unsharp=5:5:0.45:3:3:0.0,tpad=stop_mode=clone:stop_duration=0.8,trim=end_frame=${clipFrames},setpts=PTS-STARTPTS`
    );
  }

  // 3D LUT（與 WebGL2 前端 100% 一致）
  const lutFile = ensureCubeLutFile(clip.grade, cacheDir);
  if (lutFile) {
    filters.push(`lut3d=file='${ffFilterPath(lutFile)}'`);
  }

  // 2 格重擊白閃 / 金閃
  if (clip.flash === 'white') {
    filters.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@0.42:t=fill:enable='lt(n,2)'`);
  } else if (clip.flash === 'gold') {
    filters.push(`drawbox=x=0:y=0:w=iw:h=ih:color=#FFD27A@0.32:t=fill:enable='lt(n,2)'`);
  }

  if (clip.fadeIn > 0.02) {
    filters.push(`fade=t=in:st=0:d=${Math.min(clip.fadeIn, dur * 0.6).toFixed(3)}`);
  }
  if (clip.fadeOut > 0.02) {
    const fo = Math.min(clip.fadeOut, dur * 0.6);
    filters.push(`fade=t=out:st=${Math.max(0, dur - fo).toFixed(3)}:d=${fo.toFixed(3)}`);
  }

  const ovFile = aspect === '16:9' ? clip.overlay?.file16x9 : clip.overlay?.file9x16;
  if (ovFile && fs.existsSync(ovFile)) {
    const ovIn = clip.overlay!.inOffset;
    const ovOut = Math.min(dur - 0.1, clip.overlay!.outOffset);
    const fc =
      `[0:v]${filters.join(',')}[bg];` +
      `[1:v]scale=${W}:${H},format=rgba,fade=t=in:st=${ovIn.toFixed(2)}:d=0.6:alpha=1,fade=t=out:st=${Math.max(ovIn + 0.3, ovOut - 0.6).toFixed(2)}:d=0.6:alpha=1[ov];` +
      `[bg][ov]overlay=0:0:shortest=1,trim=end_frame=${clipFrames},setpts=PTS-STARTPTS[v]`;
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      ...inArgs,
      '-loop', '1', '-t', (dur + 0.3).toFixed(3), '-i', ovFile,
      '-filter_complex', fc,
      '-map', '[v]',
      '-frames:v', String(clipFrames),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p',
      outMp4,
    ]);
  } else {
    await execFileAsync('ffmpeg', [
      '-v', 'error', '-y',
      ...inArgs,
      '-vf', filters.join(','),
      '-frames:v', String(clipFrames),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '16', '-pix_fmt', 'yuv420p',
      outMp4,
    ]);
  }
}

export async function runBroadcastExport(
  project: Project,
  opts: ExportOptions,
  cacheDir: string,
  exportsDir: string,
  onProgress: (patch: Partial<ExportJob>) => void
): Promise<string> {
  const fps = Math.round(project.fps || 25);
  const W = opts.aspect === '16:9' ? 1920 : 1080;
  const H = opts.aspect === '16:9' ? 1080 : 1920;

  const startSec = opts.rangeMode === 'in_out' && project.inPoint !== null ? project.inPoint : 0;
  const endSec =
    opts.rangeMode === 'in_out' && project.outPoint !== null && project.outPoint > startSec + 0.2
      ? project.outPoint
      : project.duration;
  const rangeDur = Math.max(0.5, endSec - startSec);

  const jobDir = path.join(cacheDir, 'export_work', `job_${Date.now()}`);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });

  const assetMap = new Map<string, MediaAsset>(project.assets.map((a) => [a.id, a]));
  const sorted = [...project.clips]
    .sort((a, b) => a.start - b.start)
    .filter((c) => c.start + c.duration > startSec + 0.02 && c.start < endSec - 0.02);

  if (sorted.length === 0) throw new Error('匯出區間內沒有任何鏡頭');

  const segFiles: string[] = [];
  let prevEndFrame = Math.round(startSec * fps);
  const finalTargetFrame = Math.round(endSec * fps);

  for (let i = 0; i < sorted.length; i++) {
    const rawClip = sorted[i];
    const clipStart = Math.max(startSec, rawClip.start);
    const clipEnd = Math.min(endSec, rawClip.start + rawClip.duration);
    const sf = Math.max(prevEndFrame, Math.round(clipStart * fps));
    const ef = i === sorted.length - 1 ? Math.max(sf + 1, Math.min(finalTargetFrame, Math.round(clipEnd * fps))) : Math.max(sf + 1, Math.round(clipEnd * fps));

    // 填補鏡頭間的空隙為黑畫面，確保 100% 影格精準對齊音軌
    if (sf > prevEndFrame) {
      const gapFrames = sf - prevEndFrame;
      const gapPath = path.join(jobDir, `gap_${String(i).padStart(3, '0')}.mp4`);
      await renderClipSegment(
        { ...rawClip, assetId: 'BLACK', isBlack: true },
        gapFrames,
        undefined,
        opts.aspect,
        fps,
        W,
        H,
        gapPath,
        cacheDir
      );
      segFiles.push(gapPath);
    }

    const trimmedClip: VideoClip = {
      ...rawClip,
      sourceStart: rawClip.sourceStart + Math.max(0, clipStart - rawClip.start) * (rawClip.speed || 1),
    };
    const nf = Math.max(1, ef - sf);
    const segPath = path.join(jobDir, `seg_${String(i).padStart(3, '0')}_${rawClip.assetId}.mp4`);
    onProgress({
      progress: Math.round(((i + 0.5) / sorted.length) * 75),
      message: `算圖鏡頭 ${i + 1}/${sorted.length}：${rawClip.assetId}`,
    });
    await renderClipSegment(trimmedClip, nf, assetMap.get(rawClip.assetId), opts.aspect, fps, W, H, segPath, cacheDir);
    segFiles.push(segPath);
    prevEndFrame = ef;
  }

  // 合併所有段落
  onProgress({ progress: 80, message: '無損拼接影格與套用雙層字幕...' });
  const concatTxt = path.join(jobDir, 'concat.txt');
  fs.writeFileSync(
    concatTxt,
    segFiles.map((f) => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n',
    'utf8'
  );

  const stamp = new Date().toISOString().replace(/[:T-]/g, '').slice(0, 14);
  const safeBase = (opts.filename || `${project.id}_${opts.aspect.replace(':', 'x')}_${stamp}`).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '_');
  const outMp4 = path.join(exportsDir, safeBase.endsWith('.mp4') ? safeBase : `${safeBase}.mp4`);

  const vfParts: string[] = [];
  if (opts.includeSubtitles && project.subtitles.length > 0) {
    const assPath = path.join(jobDir, 'subs.ass');
    const assText = generateAssSubtitles(project, opts.aspect, startSec, rangeDur);
    fs.writeFileSync(assPath, '\uFEFF' + assText, 'utf8');
    vfParts.push(`ass='${ffFilterPath(assPath)}'`);
  }

  const ffArgs = [
    '-v', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', concatTxt,
  ];

  const hasAudio = !!project.audioPath && fs.existsSync(project.audioPath);
  if (hasAudio) {
    ffArgs.push('-ss', startSec.toFixed(3), '-t', rangeDur.toFixed(3), '-i', project.audioPath);
  }

  if (vfParts.length > 0) {
    ffArgs.push('-vf', vfParts.join(','));
  }

  ffArgs.push(
    '-map', '0:v:0',
    ...(hasAudio ? ['-map', '1:a:0'] : []),
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', String(opts.crf ?? 18),
    '-pix_fmt', 'yuv420p',
    '-r', String(fps),
    ...(hasAudio
      ? [
          ...(opts.normalizeLoudness ? ['-af', 'loudnorm=I=-14:TP=-1.5:LRA=11'] : []),
          '-c:a', 'aac',
          '-b:a', '256k',
          '-shortest',
        ]
      : []),
    '-movflags', '+faststart',
    outMp4
  );

  onProgress({ progress: 90, message: '最終封裝 H.264 MP4...' });
  await execFileAsync('ffmpeg', ffArgs, { maxBuffer: 16 * 1024 * 1024 });

  // 清理暫存
  try {
    fs.rmSync(jobDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }

  return outMp4;
}
