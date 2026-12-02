// 1:1 移植 Editroom MediaAnalyzer.swift 的節拍/小節/能量偵測演算法 + 波形峰値擷取器
// 純 TypeScript Radix-2 FFT + FFmpeg PCM 串流，零 npm 依賴，4 分鐘歌曲 < 1 秒完成分析！

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { MusicAnalysis } from './schema.ts';

const execFileAsync = promisify(execFile);

/** 就地 Radix-2 Cooley-Tukey FFT（n 必為 2 的次方） */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
}

function detrend(a: Float32Array, fps: number): Float32Array {
  const n = a.length;
  const r = Math.max(1, Math.floor(fps * 0.25));
  const prefix = new Float64Array(n + 1);
  let run = 0;
  for (let i = 0; i < n; i++) {
    run += a[i];
    prefix[i + 1] = run;
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - r);
    const hi = Math.min(n, i + r + 1);
    const mean = (prefix[hi] - prefix[lo]) / (hi - lo);
    const d = a[i] - mean;
    out[i] = d > 0 ? d : 0;
  }
  return out;
}

async function decodeMonoFloat32(audioPath: string, sampleRate: number): Promise<Float32Array> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-v', 'error',
      '-i', audioPath,
      '-vn',
      '-ac', '1',
      '-ar', String(sampleRate),
      '-f', 'f32le',
      'pipe:1',
    ],
    // f32 單聲道每秒 sampleRate*4 bytes（22050Hz ≈ 86 KB/s）：舊上限 64MB 只撐約 12 分鐘，
    // 上課錄影、講座這類長音軌會 "stdout maxBuffer length exceeded"。1GB ≈ 3.4 小時。
    { encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024 }
  );
  const buf = stdout as unknown as Buffer;
  const count = Math.floor(buf.byteLength / 4);
  return new Float32Array(buf.buffer, buf.byteOffset, count);
}

/** 偵測 BPM、完整拍點陣列、小節第一拍相位、單拍能量與時間軸波形峰値 */
export async function analyzeAudioBeats(audioPath: string, cacheDir: string): Promise<MusicAnalysis> {
  const absPath = path.resolve(audioPath);
  const stat = fs.statSync(absPath);
  const key = crypto
    .createHash('sha1')
    .update(`${absPath}|${stat.size}|${Math.floor(stat.mtimeMs)}|v1`)
    .digest('hex')
    .slice(0, 16);

  const beatCacheDir = path.join(cacheDir, 'beats');
  fs.mkdirSync(beatCacheDir, { recursive: true });
  const cacheFile = path.join(beatCacheDir, `${key}.json`);
  if (fs.existsSync(cacheFile)) {
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as MusicAnalysis;
  }

  const rate = 22050;
  const samples = await decodeMonoFloat32(absPath, rate);
  const duration = samples.length / rate;

  // 1. 高解析時間軸波形峰値（20 peaks/sec = 每 0.05s 一根）
  const peaksPerSec = 20;
  const samplesPerPeak = Math.max(1, Math.floor(rate / peaksPerSec));
  const peakCount = Math.ceil(samples.length / samplesPerPeak);
  const peaks: number[] = new Array(peakCount);
  let maxPeak = 1e-6;
  for (let p = 0; p < peakCount; p++) {
    const s0 = p * samplesPerPeak;
    const s1 = Math.min(samples.length, s0 + samplesPerPeak);
    let mx = 0;
    for (let i = s0; i < s1; i++) {
      const v = Math.abs(samples[i]);
      if (v > mx) mx = v;
    }
    peaks[p] = mx;
    if (mx > maxPeak) maxPeak = mx;
  }
  for (let p = 0; p < peakCount; p++) {
    peaks[p] = Number((peaks[p] / maxPeak).toFixed(3));
  }

  // 2. Editroom 節拍演算法（1024 Hann FFT · hop 512）
  const n = 1024;
  const hop = 512;
  const half = n >> 1;
  const frames = Math.max(0, Math.floor((samples.length - n) / hop));
  if (frames < 32 || duration < 6) {
    const minimal: MusicAnalysis = {
      audioPath: absPath,
      duration,
      bpm: 120,
      barPhase: 0,
      beats: [],
      energy: [],
      peaks,
      peaksPerSec,
    };
    fs.writeFileSync(cacheFile, JSON.stringify(minimal), 'utf8');
    return minimal;
  }

  const win = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  }

  const lowBins = Math.max(2, Math.floor(150 / (rate / n)));
  const prev = new Float32Array(half);
  const flux = new Float32Array(frames);
  const low = new Float32Array(frames);
  const rms = new Float32Array(frames);
  const re = new Float64Array(n);
  const im = new Float64Array(n);

  for (let f = 0; f < frames; f++) {
    const base = f * hop;
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const v = samples[base + i] * win[i];
      re[i] = v;
      im[i] = 0;
      sq += v * v;
    }
    rms[f] = Math.sqrt(sq / n);
    fftRadix2(re, im);

    let total = 0;
    let bass = 0;
    for (let k = 1; k < half; k++) {
      const mag = Math.hypot(re[k], im[k]);
      const v = Math.log1p(100 * mag);
      const d = v - prev[k];
      if (d > 0) {
        total += d;
        if (k < lowBins) bass += d;
      }
      prev[k] = v;
    }
    flux[f] = total;
    low[f] = bass;
  }

  const fps = rate / hop;
  const env = detrend(flux, fps);
  const bassEnv = detrend(low, fps);

  // 3. 自相關估算主速度（70..180 BPM，以 120 BPM 高斯加權）
  let bestBpm = 120.0;
  let bestScore = -Infinity;
  for (let bpm10 = 700; bpm10 <= 1800; bpm10 += 2) {
    const bpm = bpm10 / 10;
    const lag = (60 / bpm) * fps;
    const l0 = Math.floor(lag);
    const frac = lag - l0;
    let s = 0;
    const lim = env.length - l0 - 1;
    if (lim <= 0) continue;
    for (let i = 0; i < lim; i++) {
      const v = env[i + l0] * (1 - frac) + env[i + l0 + 1] * frac;
      s += env[i] * v;
    }
    const octave = Math.log2(bpm / 120);
    const weighted = (s / lim) * Math.exp((-0.5 * octave * octave) / (0.9 * 0.9));
    if (weighted > bestScore) {
      bestScore = weighted;
      bestBpm = bpm;
    }
  }

  const period = (60 / bestBpm) * fps;

  // 4. 全頻譜 + 低頻鼓點合併脈衝，找最佳相位並逐拍微調吸附
  let envTop = 1e-6;
  let bassTop = 1e-6;
  for (let i = 0; i < frames; i++) {
    if (env[i] > envTop) envTop = env[i];
    if (bassEnv[i] > bassTop) bassTop = bassEnv[i];
  }
  const pulse = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    pulse[i] = env[i] / envTop + bassEnv[i] / bassTop;
  }

  let phase = 0;
  let phaseScore = -1;
  for (let p = 0; p < period; p += 0.5) {
    let s = 0;
    for (let t = p; Math.floor(t) < frames; t += period) {
      s += pulse[Math.floor(t)];
    }
    if (s > phaseScore) {
      phaseScore = s;
      phase = p;
    }
  }

  let beatFrames: number[] = [phase];
  let curT = phase;
  while (true) {
    const predicted = curT + period;
    if (Math.floor(predicted) >= frames - 1) break;
    const lo = Math.max(0, Math.floor(predicted - period * 0.08));
    const hi = Math.min(frames - 1, Math.floor(predicted + period * 0.08));
    let at = predicted;
    let top = 0;
    for (let i = lo; i <= hi; i++) {
      if (pulse[i] > top) {
        top = pulse[i];
        at = i;
      }
    }
    curT = top > 0 ? predicted + (at - predicted) * 0.5 : predicted;
    beatFrames.push(curT);
  }

  // 5. 線性回歸檢測是否為定速曲（殘差 < 0.03s 則鎖定直線網格）
  if (beatFrames.length > 8) {
    const k = beatFrames.length;
    const meanI = (k - 1) / 2;
    const meanT = beatFrames.reduce((a, b) => a + b, 0) / k;
    let num = 0;
    let den = 0;
    for (let i = 0; i < k; i++) {
      num += (i - meanI) * (beatFrames[i] - meanT);
      den += (i - meanI) * (i - meanI);
    }
    const slope = num / den;
    const intercept = meanT - slope * meanI;
    const fitted = beatFrames.map((_, i) => intercept + slope * i);
    let sqErr = 0;
    for (let i = 0; i < k; i++) {
      const d = beatFrames[i] - fitted[i];
      sqErr += d * d;
    }
    const residual = Math.sqrt(sqErr / k) / fps;
    if (residual < 0.03) {
      beatFrames = fitted.filter((v) => v >= 0);
    } else {
      beatFrames = beatFrames.map((_, i) => {
        const lo = Math.max(0, i - 1);
        const hi = Math.min(beatFrames.length - 1, i + 1);
        let sum = 0;
        for (let j = lo; j <= hi; j++) sum += beatFrames[j];
        return sum / (hi - lo + 1);
      });
    }
  }

  const finalBpm =
    beatFrames.length > 1
      ? 60 / ((beatFrames[beatFrames.length - 1] - beatFrames[0]) / (beatFrames.length - 1) / fps)
      : bestBpm;

  // 6. 偵測小節第一拍（低頻重拍最強）
  let barPhase = 0;
  let barScore = -1;
  for (let m = 0; m < 4; m++) {
    let s = 0;
    for (let i = m; i < beatFrames.length; i += 4) {
      const idx = Math.max(0, Math.min(frames - 1, Math.round(beatFrames[i])));
      s += bassEnv[idx] + 0.25 * env[idx];
    }
    if (s > barScore) {
      barScore = s;
      barPhase = m;
    }
  }

  // 7. 計算每拍能量
  const energy: number[] = [];
  let maxEnergy = 1e-6;
  for (let i = 0; i < beatFrames.length; i++) {
    const lo = Math.max(0, Math.floor(beatFrames[i]));
    const hi = Math.min(
      frames,
      Math.floor(i + 1 < beatFrames.length ? beatFrames[i + 1] : beatFrames[i] + period)
    );
    if (hi <= lo) {
      energy.push(0);
      continue;
    }
    let sum = 0;
    for (let j = lo; j < hi; j++) sum += rms[j];
    const avg = sum / (hi - lo);
    energy.push(avg);
    if (avg > maxEnergy) maxEnergy = avg;
  }

  const offset = (n / 2) / rate;
  const result: MusicAnalysis = {
    audioPath: absPath,
    duration: Number(duration.toFixed(3)),
    bpm: Number(finalBpm.toFixed(2)),
    barPhase,
    beats: beatFrames.map((b) => Number((b / fps + offset).toFixed(3))),
    energy: energy.map((e) => Number((e / maxEnergy).toFixed(3))),
    peaks,
    peaksPerSec,
  };

  fs.writeFileSync(cacheFile, JSON.stringify(result), 'utf8');
  return result;
}
